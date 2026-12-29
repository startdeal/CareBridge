// Live notification updates over Server-Sent Events.
//
// Whoever changes notifications (the API or the background worker, in this process or another) calls
// signalNotifications() inside its transaction. That runs Postgres NOTIFY, which is delivered only if the
// transaction commits. Every API process LISTENs on one dedicated connection and pushes the affected
// people's unread count to their open streams. The browser then reloads its notification lists through the
// existing APIs, which stay the source of truth and the fallback when a stream is down.
// The same streams tell Admins that someone punched in or out or asked for leave (signalAttendance), so their attendance screens reload,
// and tell people that their own access has changed (signalAccess), so menus and pages follow without signing in again.
// They also tell whoever may open a ticket that its files changed (signalTicket), so a ticket on screen follows SocialSell,
// and the people in an internal conversation that it has a new message or was read (signalConversation).
import pg from 'pg';
import type { Request, Response } from 'express';
import { config } from '../config.ts';
import { AppError } from '../lib/errors.ts';
import { prisma, type Tx } from '../lib/prisma.ts';

const CHANNEL = 'sscc_live';
const HEARTBEAT_MS = 25_000; // keeps proxies from closing an idle stream; sessions are rechecked at the same time
const RETRY_MS = 5_000; // the browser's reconnect delay after a dropped stream
const COALESCE_MS = 150; // a bulk change sends one update per person, not one per row
const PER_USER = 10; // open tabs per person; the oldest is closed beyond this
const CHUNK = 100; // user IDs per NOTIFY; well under Postgres's 8000-byte payload limit

type Db = Pick<Tx, '$executeRaw'>;
type Message = { n?: string[]; s?: string[]; a?: string[]; p?: string[]; t?: string[]; ticketId?: string; c?: string[]; conversationId?: string };
type About = Pick<Message, 'ticketId' | 'conversationId'>;

async function send(db: Db, kind: Exclude<keyof Message, keyof About>, userIds: string[], also: About = {}) {
  const ids = [...new Set(userIds)];
  for (let i = 0; i < ids.length; i += CHUNK) await db.$executeRaw`SELECT pg_notify(${CHANNEL}, ${JSON.stringify({ [kind]: ids.slice(i, i + CHUNK), ...also })})`;
}
/** These people's notifications or unread counts changed. Inside a transaction it is sent only on commit. */
export const signalNotifications = (db: Db, userIds: string[]) => send(db, 'n', userIds);
/** These people's sessions may have ended (sign-out, deactivation, password change): their streams are rechecked. */
export const signalSessions = (db: Db, userIds: string[]) => send(db, 's', userIds);

/** Attendance these people (Admins) can see has changed. Says only that: the browser reloads it through the API, which checks access. */
export const signalAttendance = (db: Db, userIds: string[]) => send(db, 'a', userIds);

/** The files of a ticket these people may open have changed. Says only which ticket: the browser reloads it through the API, which checks access. */
export const signalTicket = (db: Db, ticketId: string, userIds: string[]) => send(db, 't', userIds, { ticketId });

/** An internal conversation these people are in has changed: a message, someone read it, or its members. Says only which: the browser asks the API, which checks access. */
export const signalConversation = (db: Db, conversationId: string, userIds: string[]) => send(db, 'c', userIds, { conversationId });

/** What these people may do has changed (their role, or its permissions). Says only that: the browser asks the API again. */
export const signalAccess = (db: Db, userIds: string[]) => send(db, 'p', userIds);

// ---------- Streams held by this process ----------

interface Stream { res: Response; userId: string; sessionId: string }
const byUser = new Map<string, Set<Stream>>();
const all = () => [...byUser.values()].flatMap((s) => [...s]);

function drop(s: Stream) {
  const set = byUser.get(s.userId);
  set?.delete(s);
  if (set && !set.size) byUser.delete(s.userId);
}
function end(s: Stream) {
  drop(s);
  if (!s.res.writableEnded) s.res.end();
}
const write = (s: Stream, chunk: string) => { if (!s.res.writableEnded) s.res.write(chunk); };

async function pushCounts(userIds: Iterable<string>) {
  for (const userId of userIds) {
    const streams = byUser.get(userId);
    if (!streams?.size) continue;
    const unread = await prisma.notification.count({ where: { userId, readAt: null } });
    for (const s of byUser.get(userId) ?? []) write(s, `event: notifications\ndata: ${JSON.stringify({ unread })}\n\n`);
  }
}

const pending = new Set<string>();
let flushTimer: NodeJS.Timeout | undefined;
function schedule(userIds: string[]) {
  for (const id of userIds) if (byUser.has(id)) pending.add(id);
  if (!pending.size || flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    const ids = [...pending];
    pending.clear();
    pushCounts(ids).catch((e: unknown) => console.error('live: could not send unread counts', e));
  }, COALESCE_MS);
}

/** Several punches at nearly the same moment (the start of the day) reach each screen as one update. */
const attendancePending = new Set<string>();
let attendanceTimer: NodeJS.Timeout | undefined;
function scheduleAttendance(userIds: string[]) {
  for (const id of userIds) if (byUser.has(id)) attendancePending.add(id);
  if (!attendancePending.size || attendanceTimer) return;
  attendanceTimer = setTimeout(() => {
    attendanceTimer = undefined;
    for (const id of attendancePending) for (const s of byUser.get(id) ?? []) write(s, 'event: attendance\ndata: {}\n\n');
    attendancePending.clear();
  }, COALESCE_MS);
}

/** Several changes to one record at once (files of a ticket, messages of a conversation) reach each screen as one update. */
const recordsPending = new Map<string, { event: 'ticket' | 'message'; id: string; people: Set<string> }>();
let recordsTimer: NodeJS.Timeout | undefined;
function scheduleRecord(event: 'ticket' | 'message', recordId: string, userIds: string[]) {
  const ids = userIds.filter((id) => byUser.has(id)), key = `${event}:${recordId}`;
  if (!ids.length) return;
  recordsPending.set(key, { event, id: recordId, people: new Set([...(recordsPending.get(key)?.people ?? []), ...ids]) });
  recordsTimer ??= setTimeout(() => {
    recordsTimer = undefined;
    for (const r of recordsPending.values()) for (const id of r.people) for (const s of byUser.get(id) ?? []) write(s, `event: ${r.event}\ndata: ${JSON.stringify({ id: r.id })}\n\n`);
    recordsPending.clear();
  }, COALESCE_MS);
}

/** Closes streams whose session has ended, expired, or whose person was deactivated, the same rules as sign-in checks. */
async function recheck(streams: Stream[]) {
  if (!streams.length) return;
  const rows = await prisma.session.findMany({ where: { id: { in: [...new Set(streams.map((s) => s.sessionId))] } }, select: { id: true, expiresAt: true, createdAt: true, user: { select: { isActive: true } } } });
  const now = Date.now();
  const valid = new Set(rows.filter((r) => r.expiresAt.getTime() >= now && r.createdAt.getTime() + config.session.absoluteMs >= now && r.user.isActive).map((r) => r.id));
  for (const s of streams) if (!valid.has(s.sessionId)) end(s);
}

// ---------- The one listening connection per process ----------

let client: pg.Client | null = null;
let connecting: Promise<void> | null = null;
let retryTimer: NodeJS.Timeout | undefined;
let backoff = 1_000;
let stopped = false;
let heartbeat: NodeJS.Timeout | undefined;

function onMessage(m: pg.Notification) {
  if (m.channel !== CHANNEL || !m.payload) return;
  let msg: Message;
  try { msg = JSON.parse(m.payload) as Message; } catch { return; }
  if (msg.n) schedule(msg.n);
  if (msg.a) scheduleAttendance(msg.a);
  if (msg.t && msg.ticketId) scheduleRecord('ticket', msg.ticketId, msg.t);
  if (msg.c && msg.conversationId) scheduleRecord('message', msg.conversationId, msg.c);
  if (msg.p) for (const id of msg.p) for (const s of byUser.get(id) ?? []) write(s, 'event: access\ndata: {}\n\n');
  if (msg.s) recheck(msg.s.flatMap((id) => [...(byUser.get(id) ?? [])])).catch((e: unknown) => console.error('live: session recheck failed', e));
}

function lost(c: pg.Client, e?: Error) {
  if (client !== c) return;
  client = null;
  connecting = null;
  c.removeAllListeners('notification');
  c.end().catch(() => {});
  if (stopped) return;
  if (e) console.error('live: listener connection lost, browsers fall back to polling', e.message);
  // Updates may have been missed: close every stream so browsers poll until it is back, then reconnect.
  for (const s of all()) end(s);
  retryTimer = setTimeout(() => { retryTimer = undefined; void listen().catch(() => {}); }, backoff);
  backoff = Math.min(backoff * 2, 30_000);
}

function listen(): Promise<void> {
  if (client) return Promise.resolve();
  if (connecting) return connecting;
  const c = new pg.Client({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5_000, keepAlive: true });
  connecting = (async () => {
    c.on('error', (e) => lost(c, e));
    c.on('end', () => lost(c));
    c.on('notification', onMessage);
    try {
      await c.connect();
      await c.query(`LISTEN ${CHANNEL}`);
    } catch (e) {
      client = c; // so lost() recognises it
      lost(c, e as Error);
      throw e;
    }
    if (stopped) { await c.end().catch(() => {}); throw new Error('stopped'); }
    client = c;
    connecting = null;
    backoff = 1_000;
    heartbeat ??= setInterval(() => {
      for (const s of all()) write(s, ': ping\n\n');
      recheck(all()).catch((e: unknown) => console.error('live: session recheck failed', e));
    }, HEARTBEAT_MS);
    heartbeat.unref();
  })();
  return connecting;
}

/** GET /api/notifications/stream: the signed-in person's unread count now, and again whenever it changes. */
export async function openStream(req: Request, res: Response) {
  if (stopped) throw new AppError(503, 'LIVE_UNAVAILABLE', 'Live updates are not available right now.');
  try { await listen(); } catch { throw new AppError(503, 'LIVE_UNAVAILABLE', 'Live updates are not available right now.'); }
  const s: Stream = { res, userId: req.auth.userId, sessionId: req.auth.sessionId };
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`retry: ${RETRY_MS}\n\n`);
  const set = byUser.get(s.userId) ?? new Set<Stream>();
  byUser.set(s.userId, set);
  set.add(s);
  while (set.size > PER_USER) end(set.values().next().value!);
  res.on('close', () => drop(s));
  await pushCounts([s.userId]).catch(() => end(s));
}

/** On shutdown: ends every stream, so the server can close, and the listening connection. */
export async function stopLive() {
  stopped = true;
  clearTimeout(retryTimer);
  clearTimeout(flushTimer);
  clearTimeout(attendanceTimer);
  clearTimeout(recordsTimer);
  clearInterval(heartbeat);
  for (const s of all()) end(s);
  const c = client;
  client = null;
  if (c) { c.removeAllListeners(); await c.end().catch(() => {}); }
}

/** For tests: how many streams this process holds. */
export const openStreams = () => all().length;
