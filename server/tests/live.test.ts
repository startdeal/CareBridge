// Live notifications over Server-Sent Events, read from a real HTTP server the way a browser would.
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { sign } from '../src/lib/crypto.ts';
import { openStreams, stopLive } from '../src/services/live.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeRole, makeUser, PASSWORD, prisma, reset, signIn } from './helpers.ts';

let server: Server, base: string;
let admin: Client;
type U = { id: string; email: string };
let ada: U, mia: U, max: U, ann: U;
let customerId: string;
const open: Live[] = [];

const until = async (ok: () => boolean | Promise<boolean>, ms = 3_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (await ok()) return;
  throw new Error('timed out');
};
const settle = () => new Promise((r) => setTimeout(r, 600)); // longer than the 150 ms coalescing window
const unreadOf = (u: U) => prisma.notification.count({ where: { userId: u.id, readAt: null } });

/** Signs in over HTTP and returns the session cookie, as a browser would hold it. */
async function cookieFor(u: U) {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'x-sscc-request': '1', 'content-type': 'application/json' }, body: JSON.stringify({ email: u.email, password: PASSWORD }) });
  expect(r.status).toBe(200);
  return r.headers.get('set-cookie')!.split(';')[0]!;
}
const call = (cookie: string, method: string, url: string, body?: object) =>
  fetch(`${base}/api${url}`, { method, headers: { cookie, 'x-sscc-request': '1', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });

interface Live { status: number; raw: string; counts: number[]; ended: boolean; close: () => void }
async function stream(cookie?: string): Promise<Live> {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/notifications/stream`, { headers: cookie ? { cookie } : {}, signal: ac.signal });
  const s: Live = { status: res.status, raw: '', counts: [], ended: false, close: () => ac.abort() };
  if (res.status !== 200) { s.raw = await res.text(); s.ended = true; return s; }
  open.push(s);
  void (async () => {
    const dec = new TextDecoder();
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        s.raw += dec.decode(chunk, { stream: true });
        s.counts = [...s.raw.matchAll(/event: notifications\ndata: (\{.*\})\n\n/g)].map((m) => (JSON.parse(m[1]!) as { unread: number }).unread);
      }
    } catch { /* aborted */ }
    s.ended = true;
  })();
  await until(() => s.counts.length > 0);
  return s;
}

async function ticket(subject: string) {
  const r = await admin.post('/tickets', { customerId, subject, description: 'Details' });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; number: string };
}

beforeAll(async () => {
  const roles = await reset();
  ada = await makeUser('Ada Admin', roles.admin.id);
  mia = await makeUser('Mia Manager', roles.manager.id);
  max = await makeUser('Max Manager', roles.manager.id);
  // Sees only tickets assigned to them, so is not told about new tickets: a bystander.
  ann = await makeUser('Ann Agent', (await makeRole('Agent', ['tickets.view'])).id);
  admin = await signIn(ada);
  customerId = (await admin.post('/customers', { name: 'Acme Owner', company: 'Acme', email: 'owner@acme.test' })).body.id;
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const s of open) s.close();
  await stopLive();
  await new Promise((r) => server.close(r));
});

describe('notification stream', () => {
  it('needs a signed-in person', async () => {
    const s = await stream();
    expect(s.status).toBe(401);
    expect(JSON.parse(s.raw).error.code).toBe('UNAUTHENTICATED');
  });

  it('sends the unread count on connect, as an event stream that does not cache', async () => {
    const res = await fetch(`${base}/api/notifications/stream`, { headers: { cookie: await cookieFor(mia) } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    const reader = res.body!.getReader();
    let text = '';
    while (!text.includes('event: notifications')) text += new TextDecoder().decode((await reader.read()).value);
    expect(text).toMatch(/^retry: 5000\n\n/);
    expect(text).toContain(`data: {"unread":${await unreadOf(mia)}}`);
    await reader.cancel();
  });

  it('tells only the people concerned, on every session they have open', async () => {
    const [mia1, mia2, annS] = [await stream(await cookieFor(mia)), await stream(await cookieFor(mia)), await stream(await cookieFor(ann))];
    const t = await ticket('Assigned live');
    await settle();
    const before = [mia1.counts.length, mia2.counts.length];
    expect((await admin.put(`/tickets/${t.number}/assignee`, { assigneeId: mia.id })).status).toBe(200);
    const want = await unreadOf(mia);
    await until(() => mia1.counts.at(-1) === want && mia2.counts.at(-1) === want);
    expect(mia1.counts.length).toBeGreaterThan(before[0]!);
    expect(mia2.counts.length).toBeGreaterThan(before[1]!);
    // Ann was not told anything, so her stream only has the count it opened with.
    await settle();
    expect(annS.counts).toEqual([0]);
  });

  it('keeps read and unread in step across a person\'s sessions, and the APIs agree', async () => {
    const cookieA = await cookieFor(mia), b = await stream(await cookieFor(mia));
    const latest = await prisma.notification.findFirstOrThrow({ where: { userId: mia.id, readAt: null }, orderBy: { createdAt: 'desc' } });
    const start = await unreadOf(mia);
    expect((await call(cookieA, 'PATCH', `/notifications/${latest.id}`, { read: true })).status).toBe(200);
    await until(() => b.counts.at(-1) === start - 1);
    expect(((await (await call(cookieA, 'GET', '/notifications/unread-count')).json()) as { count: number }).count).toBe(start - 1);
    expect((await call(cookieA, 'PATCH', `/notifications/${latest.id}`, { read: false })).status).toBe(200);
    await until(() => b.counts.at(-1) === start);
    expect((await call(cookieA, 'POST', '/notifications/read-all')).status).toBe(200);
    await until(() => b.counts.at(-1) === 0);
    // History is kept: everything is still listed, now read.
    const list = (await (await call(cookieA, 'GET', '/notifications?pageSize=100')).json()) as { total: number; items: { readAt: string | null }[] };
    expect(list.total).toBe(await prisma.notification.count({ where: { userId: mia.id } }));
    expect(list.items.every((n) => n.readAt)).toBe(true);
  });

  it('sends one update for a whole bulk assignment', async () => {
    const tickets = [];
    for (let i = 0; i < 6; i++) tickets.push(await ticket(`Bulk live ${i}`));
    const s = await stream(await cookieFor(max));
    await settle();
    const seen = s.counts.length;
    const r = await admin.post('/tickets/bulk-assign', { ticketIds: tickets.map((t) => t.id), userId: max.id });
    expect(r.body.assigned).toBe(6);
    const want = await unreadOf(max);
    await until(() => s.counts.at(-1) === want);
    await settle();
    expect(s.counts.length - seen).toBe(1);
    expect(await prisma.notification.count({ where: { userId: max.id, type: 'TICKETS_BULK_ASSIGNED' } })).toBe(1);
  });

  it('broadcasts through Postgres from any connection, such as a separate worker, and only on commit', async () => {
    const s = await stream(await cookieFor(ann));
    await settle();
    const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    const insert = `INSERT INTO "Notification" (id, "userId", type, title) VALUES (gen_random_uuid(), $1, 'TICKET_ASSIGNED', 'From another process')`;
    await other.query('BEGIN');
    await other.query(insert, [ann.id]);
    await other.query(`SELECT pg_notify('sscc_live', $1)`, [JSON.stringify({ n: [ann.id] })]);
    await other.query('ROLLBACK');
    await settle();
    expect(s.counts).toEqual([0]);
    await other.query('BEGIN');
    await other.query(insert, [ann.id]);
    await other.query(`SELECT pg_notify('sscc_live', $1)`, [JSON.stringify({ n: [ann.id] })]);
    await other.query('COMMIT');
    await until(() => s.counts.at(-1) === 1);
    await other.end();
  });

  it('tells Admins, and nobody else, about each punch in and out, but not about refused ones', async () => {
    const role = await prisma.role.create({ data: { name: 'Sales Executive', type: 'SALES', permissions: { create: [{ permission: 'dashboard.view' }] } } });
    const [sam, sue] = [await makeUser('Sam Sales', role.id), await makeUser('Sue Sales', role.id)];
    const seen = (s: Live) => [...s.raw.matchAll(/event: attendance\ndata: (.*)\n\n/g)].map((m) => m[1]);
    const samCookie = await cookieFor(sam), sueCookie = await cookieFor(sue);
    const admins = [await stream(await cookieFor(ada)), await stream(await cookieFor(ada))];
    const others = [await stream(await cookieFor(mia)), await stream(sueCookie), await stream(samCookie)];
    // A working day that ended at 00:01, so punching out is allowed whenever this runs.
    await prisma.setting.create({ data: { key: 'attendance.hours', value: { start: '00:00', end: '00:01', timeZone: 'UTC' } } });
    /** A camera-like JPEG: the server checks its structure, not its pixels. */
    const photo = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000ffc0001108' + '01e0' + '0280' + '03000000000000000000ffda000c03010002110311003f00', 'hex'), Buffer.alloc(6000, 0x55), Buffer.from('ffd9', 'hex')]);
    const punch = async (cookie: string, kind: 'IN' | 'OUT') => {
      const { token } = (await (await call(cookie, 'POST', '/attendance/capture', { kind })).json()) as { token: string };
      const form = new FormData();
      for (const [k, v] of Object.entries({ token, tz: 'UTC', locationError: 'denied' })) form.set(k, v);
      form.set('photo', new Blob([photo], { type: 'image/jpeg' }), 'punch.jpg');
      return (await fetch(`${base}/api/attendance/${kind === 'IN' ? 'punch-in' : 'punch-out'}`, { method: 'POST', headers: { cookie, 'x-sscc-request': '1' }, body: form })).status;
    };

    expect(await punch(samCookie, 'IN')).toBe(201);
    await until(() => admins.every((s) => seen(s).length === 1));
    expect(await punch(samCookie, 'IN')).toBe(409); // refused: nothing changed, so nothing is sent
    await settle();
    expect(admins.map((s) => seen(s).length)).toEqual([1, 1]);
    expect(await punch(samCookie, 'OUT')).toBe(200);
    await until(() => admins.every((s) => seen(s).length === 2));
    expect(await punch(sueCookie, 'IN')).toBe(201);
    await until(() => admins.every((s) => seen(s).length === 3));
    await settle();
    // Only that something changed is sent: no names, times or places. The list itself comes from the Admin-only API.
    expect(new Set(admins.flatMap(seen))).toEqual(new Set(['{}']));
    expect(others.flatMap(seen)).toEqual([]);
    expect((await call(sueCookie, 'GET', '/attendance?tz=UTC')).status).toBe(403);
  });

  it('tells Admins about a new, changed, withdrawn or decided leave request, and the person who asked about the decision', async () => {
    const role = await prisma.role.findFirstOrThrow({ where: { type: 'SALES' } });
    const [lee, lou] = [await makeUser('Lee Leave', role.id), await makeUser('Lou Later', role.id)];
    const seen = (s: Live) => (s.raw.match(/event: attendance\n/g) ?? []).length;
    const leeCookie = await cookieFor(lee), adaCookie = await cookieFor(ada);
    const boss = await stream(adaCookie), own = await stream(leeCookie), bystander = await stream(await cookieFor(lou));
    const later = Date.now() + 20 * 86_400_000, monday = later + ((8 - new Date(later).getUTCDay()) % 7) * 86_400_000;
    const day = (n: number) => new Date(monday + n * 86_400_000).toISOString().slice(0, 10);
    const ask = async (n: number) => ((await (await call(leeCookie, 'POST', '/leave', { type: 'CASUAL', startDate: day(n), endDate: day(n), reason: 'Family' })).json()) as { id: string }).id;
    const first = await ask(0);
    await until(() => seen(boss) === 1);
    await settle();
    expect(seen(own)).toBe(0); // their own screen already follows what they did
    expect((await call(leeCookie, 'PUT', `/leave/${first}`, { type: 'SICK', startDate: day(1), endDate: day(1), reason: 'Family' })).status).toBe(200);
    await until(() => seen(boss) === 2);
    const second = await ask(3);
    await until(() => seen(boss) === 3);
    expect((await call(leeCookie, 'POST', `/leave/${second}/withdraw`)).status).toBe(200);
    await until(() => seen(boss) === 4);
    expect((await call(adaCookie, 'POST', `/leave/${first}/decision`, { decision: 'REJECTED', comment: 'Busy week' })).status).toBe(200);
    await until(() => seen(boss) === 5 && seen(own) === 1);
    expect(seen(bystander)).toBe(0);
  });

  it('tells people at once that their own access changed, and nobody else', async () => {
    const role = await makeRole('Changing', ['tickets.view']), cy = await makeUser('Cy Changing', role.id);
    const cookie = await cookieFor(cy), mine = await stream(cookie), other = await stream(await cookieFor(max));
    const told = (s: Live) => s.raw.split('event: access').length - 1;
    expect((await call(cookie, 'GET', '/customers')).status).toBe(403);
    expect((await admin.patch(`/roles/${role.id}`, { permissions: ['tickets.view', 'customers.view'] })).status).toBe(200);
    await until(() => told(mine) === 1);
    expect((await call(cookie, 'GET', '/customers')).status).toBe(200);
    // Refused changes say nothing; moving to another role does.
    expect((await admin.patch(`/roles/${role.id}`, { permissions: ['roles.manage'] })).status).toBe(400);
    expect((await admin.patch(`/users/${cy.id}`, { roleId: (await makeRole('Next', ['tickets.view'])).id })).status).toBe(200);
    await until(() => told(mine) === 2);
    expect((await call(cookie, 'GET', '/customers')).status).toBe(403);
    await settle();
    expect([told(mine), told(other)]).toEqual([2, 0]);
  });

  it('tells whoever may open a ticket, and nobody else, that its files changed in SocialSell', async () => {
    const company = (await admin.post('/companies', { name: 'Live Files' })).body.id;
    const c = (await admin.post(`/companies/${company}/installations`, { name: 'Main', ratePerMinute: 6000 })).body as { key: string; signingSecret: string };
    const post = async (path: string, data: object) => {
      const body = JSON.stringify(data), ts = String(Math.floor(Date.now() / 1000));
      const r = await fetch(`${base}/api/webhooks/socialsell${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(c.signingSecret, ts, body) }, body });
      return { status: r.status, body: (await r.json()) as { status: string; attachmentId: string } };
    };
    await post('', { id: 'evt-live-files', type: 'ticket.created', data: { ticketId: 'L-1', requester: { id: 'p-1', name: 'Pat', email: 'pat@shop.test' }, subject: 'Live files', description: 'Help' } });
    while ((await processDue(10)).length);
    const t = await prisma.ticket.findFirstOrThrow({ where: { sourceTicketId: 'L-1' } });
    await prisma.ticket.update({ where: { id: t.id }, data: { assigneeId: ann.id } });
    const files = (s: Live) => [...s.raw.matchAll(/event: ticket\ndata: (.*)\n/g)].map((m) => m[1]);
    const other = await makeUser('Olly Other', (await makeRole('Other agent', ['tickets.view'])).id), blind = await makeUser('Bea Blind', (await makeRole('No tickets', ['customers.view'])).id);
    const [boss, mine, others, none] = [await stream(await cookieFor(ada)), await stream(await cookieFor(ann)), await stream(await cookieFor(other)), await stream(await cookieFor(blind))];
    const attachment = (name: string) => { const b = Buffer.from(`content of ${name}`); return { id: name, fileName: name, contentType: 'text/plain', size: b.length, sha256: createHash('sha256').update(b).digest('hex'), content: b.toString('base64') }; };
    const add = (name: string) => post('/attachments', { ticketId: 'L-1', requesterId: 'p-1', attachment: attachment(name) });

    const a = await add('a.txt');
    expect(a.status).toBe(201);
    await until(() => files(boss).length === 1 && files(mine).length === 1);
    expect(files(boss)).toEqual([JSON.stringify({ id: t.id })]); // which ticket, nothing about the file
    const gone = { ticketId: 'L-1', requesterId: 'p-1', attachment: { id: 'a.txt', careBridgeId: a.body.attachmentId, sha256: attachment('a.txt').sha256 } };
    expect((await post('/attachments/remove', gone)).body.status).toBe('removed');
    await until(() => files(boss).length === 2 && files(mine).length === 2);
    // Nothing changed: a repeated removal, a file already there, a refused one.
    await add('b.txt');
    await until(() => files(boss).length === 3);
    expect((await post('/attachments/remove', gone)).body.status).toBe('already_removed');
    expect((await add('b.txt')).body.status).toBe('duplicate');
    expect((await post('/attachments/remove', { ...gone, requesterId: 'someone-else' })).status).toBe(403);
    await settle();
    expect([boss, mine, others, none].map((s) => files(s).length)).toEqual([3, 3, 0, 0]);
  });

  it('closes a stream as soon as its session is signed out, leaving the person\'s other sessions open', async () => {
    const c1 = await cookieFor(mia), c2 = await cookieFor(mia);
    const s1 = await stream(c1), s2 = await stream(c2);
    expect((await call(c1, 'POST', '/auth/logout')).status).toBe(200);
    await until(() => s1.ended);
    await settle();
    expect(s2.ended).toBe(false);
    expect((await stream(c1)).status).toBe(401);
  });

  it('closes every stream of a person who is deactivated', async () => {
    const s = await stream(await cookieFor(ann));
    expect((await admin.patch(`/users/${ann.id}`, { isActive: false })).status).toBe(200);
    await until(() => s.ended);
    await prisma.user.update({ where: { id: ann.id }, data: { isActive: true } });
  });

  it('closes streams if the listening connection drops, so browsers poll, and recovers', async () => {
    const s = await stream(await cookieFor(max));
    await prisma.$executeRaw`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = 'LISTEN sscc_live' AND datname = current_database()`;
    await until(() => s.ended);
    // The fallback API keeps working throughout.
    expect((await call(await cookieFor(max), 'GET', '/notifications/unread-count')).status).toBe(200);
    let again: Live | undefined;
    await until(async () => { const x = await stream(await cookieFor(max)); if (x.status === 200) again = x; return !!again; }, 10_000);
    const t = await ticket('After reconnect');
    expect((await admin.put(`/tickets/${t.number}/assignee`, { assigneeId: max.id })).status).toBe(200);
    const want = await unreadOf(max);
    await until(() => again!.counts.at(-1) === want);
  });

  it('ends every stream on shutdown and refuses new ones', async () => {
    const s = await stream(await cookieFor(max));
    expect(openStreams()).toBeGreaterThan(0);
    await stopLive();
    await until(() => s.ended);
    expect(openStreams()).toBe(0);
    const late = await stream(await cookieFor(max));
    expect(late.status).toBe(503);
  });
});
