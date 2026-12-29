// Delivers queued webhook events with retries. Safe to run in several processes at once.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import { randomUUID } from 'node:crypto';
import net, { BlockList } from 'node:net';
import { config } from '../config.ts';
import { decrypt, sign } from '../lib/crypto.ts';
import { prisma, type Prisma } from '../lib/prisma.ts';
import { alertDeliveryFailure } from '../services/alerts.ts';
import { confirmationProblem, envelope, needsConfirmation } from '../webhooks/outbound.ts';

const BACKOFF_MIN = [1, 5, 30, 120, 360, 720, 1440];
export const MAX_ATTEMPTS = BACKOFF_MIN.length + 1;
const TIMEOUT_MS = 10_000;

// Addresses that must not be reachable through a webhook URL (loopback, private, link-local, reserved).
const blocked = new BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) blocked.addSubnet(a, p, 'ipv4');
// IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) are checked against the IPv4 rules by BlockList itself. A rule for the whole
// ::ffff:0:0/96 range would also match every IPv4 address, public ones included, so there is none.
for (const [a, p] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) blocked.addSubnet(a, p, 'ipv6');
export const isBlockedAddress = (ip: string) => !config.allowPrivateWebhooks && blocked.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');

/** A URL host that is a blocked IP address. IPv6 hosts come in brackets ("[::1]"), which are taken off first. */
export const isBlockedLiteral = (hostname: string) => {
  const host = hostname.replace(/^\[|\]$/g, '');
  return net.isIP(host) !== 0 && isBlockedAddress(host);
};

/** Checks the address actually being connected to, so DNS tricks cannot get around it. */
const safeLookup: net.LookupFunction = (host, options, cb) => {
  dns.lookup(host, { ...options, all: true }, (err, list) => {
    if (err) return cb(err, '', 4);
    if (list.some((x) => isBlockedAddress(x.address))) return cb(Object.assign(new Error('Address is not allowed'), { code: 'EBLOCKED' }), '', 4);
    if (options.all) return cb(null, list);
    cb(null, list[0]!.address, list[0]!.family);
  });
};

/** Why the receiver refused: `error.message` (or `message`) of a JSON answer, else the start of the text. */
function reasonOf(raw: string) {
  let text = raw;
  try {
    const j = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
    const m = typeof j.error === 'object' ? j.error?.message : j.error ?? j.message;
    if (typeof m === 'string') text = m;
  } catch { /* not JSON */ }
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
}

/** Posts and returns the HTTP status, plus the receiver's reason when it did not answer 2xx, or its answer when asked for. */
function post(url: string, body: string, headers: Record<string, string>, timeoutMs = TIMEOUT_MS, wantAnswer = false) {
  return new Promise<{ status: number; reason: string; answer: string }>((ok, fail) => {
    const u = new URL(url);
    // An IP address in the URL is connected to without a DNS lookup, so it is checked here.
    if (isBlockedLiteral(u.hostname)) return fail(new Error('Address is not allowed'));
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', lookup: safeLookup, timeout: timeoutMs, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'ControlCenter-Webhooks/1', ...headers } }, (res) => {
      // Redirects are not followed. The body is only read to record why a delivery was refused (up to 4 KB), or for a
      // confirmation (up to 64 KB: it repeats the saved service).
      const status = res.statusCode ?? 0;
      const accepted = status >= 200 && status < 300;
      if (accepted && !wantAnswer) { res.resume(); return ok({ status, reason: '', answer: '' }); }
      const max = accepted ? 65_536 : 4096;
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { if (raw.length < max) raw += c; });
      res.on('end', () => ok(accepted ? { status, reason: '', answer: raw } : { status, reason: reasonOf(raw), answer: '' }));
      res.on('error', () => ok({ status, reason: '', answer: '' }));
    });
    req.on('timeout', () => req.destroy(new Error(`No response within ${timeoutMs / 1000} seconds`)));
    req.on('error', fail);
    req.end(body);
  });
}

/**
 * Signs with every key the installation can currently use, newest first, so SocialSell keeps accepting
 * updates while it switches to a regenerated key. Returns null when there is no usable key.
 */
async function installationSignature(installationId: string, ts: string, body: string) {
  const keys = await prisma.installationCredential.findMany({
    where: { installationId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    orderBy: { createdAt: 'desc' }, select: { signingSecretEnc: true },
  });
  return keys.length ? keys.map((k) => sign(decrypt(k.signingSecretEnc), ts, body)).join(', ') : null;
}

/** Sends one delivery and returns the HTTP status (and the answer to a catalogue update), or throws for a network failure or timeout. */
async function send(d: Prisma.WebhookDeliveryGetPayload<{ include: { event: true; endpoint: true; installation: true } }>, timeoutMs: number) {
  const ts = String(Math.floor(Date.now() / 1000));
  if (d.endpoint) {
    const body = JSON.stringify({ id: d.event.id, sequence: String(d.event.seq), type: d.event.type, createdAt: d.event.createdAt, data: d.event.payload });
    return post(d.endpoint.url, body, { 'x-sscc-event': d.event.type, 'x-sscc-delivery': d.id, 'x-sscc-timestamp': ts, 'x-sscc-signature': sign(decrypt(d.endpoint.secretEnc), ts, body) }, timeoutMs);
  }
  const i = d.installation!;
  if (!i.outboundUrl) throw new Error('No update URL is set for this installation');
  const body = envelope(d.event);
  const signature = await installationSignature(i.id, ts, body);
  if (!signature) throw new Error('This installation has no working key. Create a new key');
  return post(i.outboundUrl, body, {
    'user-agent': 'CareBridge-Webhooks/1', 'x-carebridge-event': d.event.type, 'x-carebridge-event-id': d.event.id, 'x-carebridge-delivery': d.id,
    'x-carebridge-attempt': String(d.attempts), 'x-carebridge-timestamp': ts, 'x-carebridge-signature': signature,
  }, timeoutMs, needsConfirmation(d.event.type));
}

/**
 * Delivers what is due. A delivery to an installation waits while an earlier one about the same ticket (or, for a
 * proposal event, the same proposal; for a catalogue update, the same service) is still pending, so SocialSell receives each one's updates in order. A ticket's
 * updates never wait for a proposal's, and the other way round. A catalogue update is delivered only once SocialSell
 * confirms it saved the service; one it refuses as invalid fails at once, since the same values would be refused again.
 */
export async function deliverPending(limit = 10, timeoutMs = TIMEOUT_MS) {
  // Claim a batch. The pushed-back time is a lease: if this process dies, another picks the row up.
  const claimed = await prisma.$queryRaw<{ id: string; attempts: number }[]>`
    UPDATE "WebhookDelivery" SET "attempts" = "attempts" + 1, "nextAttemptAt" = (now() AT TIME ZONE 'UTC') + interval '2 minutes'
    WHERE "id" = ANY(ARRAY(
      SELECT d."id" FROM "WebhookDelivery" d
      LEFT JOIN "WebhookEndpoint" e ON e."id" = d."endpointId"
      LEFT JOIN "Installation" i ON i."id" = d."installationId"
      LEFT JOIN "Company" c ON c."id" = i."companyId"
      WHERE d."status" = 'PENDING' AND d."nextAttemptAt" <= (now() AT TIME ZONE 'UTC')
        AND (e."isActive" OR (i."isActive" AND c."isActive" AND i."outboundUrl" IS NOT NULL))
        AND (d."installationId" IS NULL OR NOT EXISTS (
          SELECT 1 FROM "WebhookDelivery" p
          JOIN "OutboundEvent" pe ON pe."id" = p."eventId"
          JOIN "OutboundEvent" me ON me."id" = d."eventId"
          WHERE p."installationId" = d."installationId" AND p."status" = 'PENDING' AND pe."seq" < me."seq"
            AND (CASE WHEN me."serviceId" IS NOT NULL THEN pe."serviceId" = me."serviceId" WHEN me."proposalId" IS NULL THEN pe."proposalId" IS NULL AND pe."ticketId" = me."ticketId" ELSE pe."proposalId" = me."proposalId" END)))
      ORDER BY d."nextAttemptAt" LIMIT ${limit} FOR UPDATE OF d SKIP LOCKED))
    RETURNING "id", "attempts"`;
  await Promise.all(claimed.map(async ({ id, attempts }) => {
    const d = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id }, include: { event: true, endpoint: true, installation: true } });
    let status: number | null = null;
    let error: string | null = null;
    let final = false;
    try {
      const r = await send(d, timeoutMs);
      status = r.status;
      if (status < 200 || status >= 300) error = `The server answered ${status}${r.reason ? `: ${r.reason}` : ''}`;
      if (d.installationId && needsConfirmation(d.event.type)) {
        const problem = error ? null : confirmationProblem(d.event, r.answer);
        if (problem) error = problem.error;
        final = problem?.final ?? (status === 400 || status === 422);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const giveUp = !!error && (final || attempts >= MAX_ATTEMPTS);
    logDelivery(d, attempts, status, error, giveUp);
    // Only the worker holding this attempt may record its outcome.
    const saved = await prisma.webhookDelivery.updateMany({
      where: { id, attempts, status: 'PENDING' },
      data: error
        ? { status: giveUp ? 'FAILED' : 'PENDING', responseStatus: status, lastError: error.slice(0, 500), nextAttemptAt: new Date(Date.now() + (BACKOFF_MIN[attempts - 1] ?? 1440) * 60_000) }
        : { status: 'DELIVERED', responseStatus: status, lastError: null, deliveredAt: new Date() },
    });
    if (giveUp && saved.count) await alertDeliveryFailure(d.event, error!);
  }));
  return claimed.length;
}

/** One line per attempt, without headers, body or secrets. Silent in tests. */
function logDelivery(d: { installationId: string | null; endpointId: string | null; event: { id: string; type: string; proposalId: string | null } }, attempts: number, status: number | null, error: string | null, giveUp: boolean) {
  if (config.env === 'test') return;
  const to = d.installationId ? `installation ${d.installationId}` : `endpoint ${d.endpointId}`;
  const what = `${d.event.type} ${d.event.id}${d.event.proposalId ? ` (proposal ${d.event.proposalId})` : ''} to ${to}, attempt ${attempts}/${MAX_ATTEMPTS}`;
  if (!error) console.info(`[updates] delivered ${what}: HTTP ${status}`);
  else console.warn(`[updates] not delivered ${what}: ${error}. ${giveUp ? 'Gave up; it can be retried from Settings.' : 'Will retry.'}`);
}

/** Removes what is no longer needed. Inbound events are kept long enough to recognise a resend. */
export async function cleanUp() {
  await prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  const before = (days: number) => ({ lt: new Date(Date.now() - days * 86_400_000) });
  await prisma.idempotencyRecord.deleteMany({ where: { createdAt: before(7) } });
  await prisma.inboundEvent.deleteMany({ where: { OR: [{ status: 'DONE', finishedAt: before(30) }, { status: 'FAILED', finishedAt: before(90) }] } });
  await prisma.webhookStat.deleteMany({ where: { minute: before(30) } });
  await prisma.workerHeartbeat.deleteMany({ where: { lastSeenAt: before(1) } });
}

export function startWorker() {
  let stopped = false;
  let timer: NodeJS.Timeout;
  let lastClean = 0;
  const tick = async () => {
    let more = 0;
    try {
      more = await deliverPending();
      if (Date.now() - lastClean > 3600_000) { lastClean = Date.now(); await cleanUp(); }
    } catch (e) { console.error('worker', e); }
    if (!stopped) timer = setTimeout(tick, more ? 200 : 5000);
  };
  void tick();
  return () => { stopped = true; clearTimeout(timer); };
}

/** Sends a signed connection.test to an installation's update URL straight away. Nothing is stored. */
export async function sendTest(installationId: string) {
  const i = await prisma.installation.findUniqueOrThrow({ where: { id: installationId }, select: { id: true, outboundUrl: true } });
  if (!i.outboundUrl) return { ok: false, status: null, error: 'Set an update URL first' };
  const ts = String(Math.floor(Date.now() / 1000));
  const id = randomUUID();
  const body = envelope({ id, seq: 0n, type: 'connection.test', createdAt: new Date(), payload: {} });
  const signature = await installationSignature(i.id, ts, body);
  if (!signature) return { ok: false, status: null, error: 'This installation has no working key. Create a new key' };
  const from = performance.now();
  try {
    const { status, reason } = await post(i.outboundUrl, body, { 'user-agent': 'CareBridge-Webhooks/1', 'x-carebridge-event': 'connection.test', 'x-carebridge-event-id': id, 'x-carebridge-delivery': id, 'x-carebridge-attempt': '1', 'x-carebridge-timestamp': ts, 'x-carebridge-signature': signature });
    const ok = status >= 200 && status < 300;
    return { ok, status, error: ok ? null : `The server answered ${status}${reason ? `: ${reason}` : ''}`, ms: Math.round(performance.now() - from) };
  } catch (e) {
    return { ok: false, status: null, error: e instanceof Error ? e.message : String(e), ms: Math.round(performance.now() - from) };
  }
}
