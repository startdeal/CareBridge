// Updates sent back to the installation a ticket came from, delivered to real local HTTP receivers.
import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { sign } from '../src/lib/crypto.ts';
import { deliverPending, MAX_ATTEMPTS } from '../src/integration/worker.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeUser, prisma, reset, signIn } from './helpers.ts';

interface Creds { id: string; keyId: string; key: string; signingSecret: string }
interface Got { headers: IncomingHttpHeaders; raw: string; body: { id: string; type: string; createdAt: string; sequence: string; data: Record<string, any> } }
type Respond = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A stand-in for SocialSell's receiving endpoint. */
async function receiver() {
  const got: Got[] = [];
  const ok: Respond = (_q, s) => { s.writeHead(200); s.end('ok'); };
  const r = { got, respond: ok, url: '', reset() { got.length = 0; r.respond = ok; }, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { raw += c; });
    req.on('end', () => { got.push({ headers: req.headers, raw, body: JSON.parse(raw) as Got['body'] }); r.respond(req, res); });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  r.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/carebridge/updates`;
  return r;
}
type Receiver = Awaited<ReturnType<typeof receiver>>;

/** What SocialSell must do: accept if any of the signatures matches its secret. */
const verifies = (g: Got, secret: string) => g.headers['x-carebridge-signature']!.toString().split(',').map((x) => x.trim()).includes(sign(secret, g.headers['x-carebridge-timestamp'] as string, g.raw));

let admin: Client, manager: Client, adminId: string;
let acme: Creds, globex: Creds;
let acmeIn: Receiver, globexIn: Receiver;
const companies: Record<string, string> = {};
let n = 0;

async function connect(company: string, installation = 'Main'): Promise<Creds> {
  companies[company] ??= (await admin.post('/companies', { name: company })).body.id;
  const r = await admin.post(`/companies/${companies[company]}/installations`, { name: installation, ratePerMinute: 6000 });
  expect(r.status, r.text).toBe(201);
  return r.body;
}
function send(c: Creds, type: string, data: object) {
  const body = JSON.stringify({ id: `evt-out-${++n}`, type, data }), ts = String(Math.floor(Date.now() / 1000));
  return request(app).post('/api/webhooks/socialsell').set({ 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(c.signingSecret, ts, body) }).send(body);
}
async function drainInbound() { for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return; }
/** A ticket that arrived from SocialSell, as a real one would. */
async function ticketFrom(c: Creds, ticketId: string) {
  expect((await send(c, 'ticket.created', { ticketId, requester: { id: 'user-1', name: 'Sam Shopper', email: 'sam@shop.test' }, subject: `Help with ${ticketId}`, description: 'Please help' })).status).toBe(202);
  await drainInbound();
  return prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: c.id, sourceTicketId: ticketId } } });
}
const makeDue = () => prisma.webhookDelivery.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
/** Runs the worker until nothing more can be sent now. */
async function deliver(timeoutMs?: number) { for (let i = 0; i < 50; i++) if (!(await deliverPending(10, timeoutMs))) return; }
const deliveries = () => prisma.webhookDelivery.findMany({ where: { installationId: { not: null } }, include: { event: true }, orderBy: { event: { seq: 'asc' } } });
const setUrl = (c: Creds, url: string | null) => admin.patch(`/installations/${c.id}`, { outboundUrl: url });

beforeAll(async () => {
  const R = await reset();
  const a = await makeUser('Ada Admin', R.admin.id);
  adminId = a.id;
  admin = await signIn(a);
  manager = await signIn(await makeUser('Mo Manager', R.manager.id));
  acme = await connect('Acme');
  globex = await connect('Globex');
  [acmeIn, globexIn] = await Promise.all([receiver(), receiver()]);
  expect((await setUrl(acme, acmeIn.url)).status).toBe(200);
  expect((await setUrl(globex, globexIn.url)).status).toBe(200);
});
afterAll(async () => { await acmeIn.close(); await globexIn.close(); });
beforeEach(async () => {
  await deliver();
  await prisma.webhookDelivery.deleteMany({ where: { installationId: { not: null } } });
  acmeIn.reset(); globexIn.reset();
});

describe('what is sent', () => {
  it('sends replies, assignment and status changes to the installation that created the ticket, signed and in order', async () => {
    const t = await ticketFrom(acme, 'A-100');
    await ticketFrom(globex, 'A-100'); // the same ID at another company
    expect((await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: adminId })).status).toBe(200);
    expect((await admin.post(`/tickets/${t.id}/replies`, { body: 'We are looking into it.' })).status).toBe(201);
    expect((await admin.put(`/tickets/${t.id}/status`, { status: 'COMPLETED', resolution: 'Orders resynced.' })).status).toBe(200);
    expect((await admin.post(`/tickets/${t.id}/reopen`)).status).toBe(200);
    await deliver();

    expect(globexIn.got).toEqual([]);
    const got = acmeIn.got;
    expect(got.map((g) => g.body.type)).toEqual([
      'ticket.status.updated', 'ticket.assigned', 'ticket.reply.created', 'ticket.status.updated', 'ticket.closed', 'ticket.status.updated', 'ticket.reopened',
    ]);
    const seqs = got.map((g) => Number(g.body.sequence));
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(got.map((g) => g.body.id)).size).toBe(got.length);
    for (const g of got) {
      expect(g.body.data).toMatchObject({ ticketId: t.id, ticketNumber: t.number, externalTicketId: 'A-100' });
      expect(g.headers['x-carebridge-event']).toBe(g.body.type);
      expect(g.headers['x-carebridge-event-id']).toBe(g.body.id);
      expect(g.headers['content-type']).toBe('application/json');
      expect(Math.abs(Number(g.headers['x-carebridge-timestamp']) - Date.now() / 1000)).toBeLessThan(60);
      expect(verifies(g, acme.signingSecret)).toBe(true);
      expect(verifies(g, globex.signingSecret)).toBe(false);
      expect(g.raw).not.toContain(acme.signingSecret);
    }
    const [assigned, reply, closed, reopened] = ['ticket.assigned', 'ticket.reply.created', 'ticket.closed', 'ticket.reopened'].map((x) => got.find((g) => g.body.type === x)!.body.data);
    expect(got[0]!.body.data).toMatchObject({ previousStatus: 'NEW', newStatus: 'ASSIGNED', updatedBy: { type: 'agent', name: 'Ada Admin' } });
    expect(assigned).toMatchObject({ assignee: { id: adminId, name: 'Ada Admin' }, assignedBy: { type: 'agent' } });
    expect(reply!.reply).toMatchObject({ message: 'We are looking into it.', responder: { type: 'agent', name: 'Ada Admin' } });
    expect(closed).toMatchObject({ status: 'COMPLETED', resolution: { outcome: 'COMPLETED', summary: 'Orders resynced.' }, closedBy: { type: 'agent' } });
    expect(reopened).toMatchObject({ previousStatus: 'COMPLETED', status: 'IN_PROGRESS', reopenCount: 1 });
    for (const d of [got[0]!.body.data.updatedAt, assigned!.assignedAt, reply!.reply.createdAt, closed!.closedAt, reopened!.reopenedAt]) expect(Number.isNaN(Date.parse(d))).toBe(false);
    expect((await deliveries()).every((d) => d.status === 'DELIVERED' && d.attempts === 1 && d.responseStatus === 200)).toBe(true);
  });

  it('says what became of each staff reply: queued, delivered, given up on, or only saved here', async () => {
    const reply = async (id: string, o: object = {}) => { const r = await admin.post(`/tickets/${id}/replies`, { body: 'On it', ...o }); expect(r.status, r.text).toBe(201); return r.body as { id: string; delivery: string | null }; };
    const shown = async (id: string) => (await admin.get(`/tickets/${id}`)).body as { replies: { id: string; delivery: string | null }[]; activity: { type: string; summary: string }[] };
    const states = async (id: string) => (await shown(id)).replies.map((r) => r.delivery);

    // From SocialSell: queued, then delivered. A customer's message logged by staff goes nowhere, so nothing is claimed for it.
    const t = await ticketFrom(acme, 'A-110');
    expect((await reply(t.id)).delivery).toBe('QUEUED');
    expect((await reply(t.id, { fromCustomer: true })).delivery).toBeNull();
    expect(await states(t.id)).toEqual(['QUEUED', null]);
    await deliver();
    expect(await states(t.id)).toEqual(['DELIVERED', null]);
    expect(acmeIn.got.filter((g) => g.body.type === 'ticket.reply.created')).toHaveLength(1);
    expect((await shown(t.id)).activity.find((a) => a.type === 'MANAGER_REPLIED')!.summary).toBe(`Reply queued for SocialSell on ${t.number}`);
    // Refused: still queued while it is retried, then given up on. Each reply has its own state.
    acmeIn.respond = (_q, s) => { s.writeHead(500); s.end(); };
    const second = await reply(t.id);
    await deliver();
    expect(await states(t.id)).toEqual(['DELIVERED', null, 'QUEUED']);
    await prisma.webhookDelivery.updateMany({ where: { status: 'PENDING', event: { ticketId: t.id } }, data: { status: 'FAILED' } });
    expect((await shown(t.id)).replies.find((r) => r.id === second.id)!.delivery).toBe('FAILED');

    // No update address: nothing is queued, and nothing says it was.
    await setUrl(acme, null);
    try { expect((await reply(t.id)).delivery).toBe('NOT_SENT'); } finally { await setUrl(acme, acmeIn.url); }
    expect(await states(t.id)).toEqual(['DELIVERED', null, 'FAILED', 'NOT_SENT']);

    // A manual ticket: saved only, even where an older webhook is told of it, since SocialSell does not know this customer.
    const older = await receiver();
    try {
      expect((await admin.post('/settings/webhooks', { name: 'Older', url: older.url, events: ['ticket.reply_added'] })).status).toBe(201);
      const make = async (socialSellAccountId: string | null) => {
        const c = await prisma.customer.create({ data: { name: 'Walk In', company: '', email: `walk${++n}@in.test`, socialSellAccountId } });
        const m = await admin.post('/tickets', { customerId: c.id, subject: 'Phone call', description: 'Called us', category: 'SUPPORT', priority: 'NORMAL' });
        expect(m.status, m.text).toBe(201);
        return m.body.id as string;
      };
      const manual = await make(null);
      expect((await reply(manual)).delivery).toBe('NOT_SENT');
      expect((await reply(manual, { fromCustomer: true })).delivery).toBeNull();
      const d = await shown(manual);
      expect(d.replies.map((r) => r.delivery)).toEqual(['NOT_SENT', null]);
      expect(d.activity.find((a) => a.type === 'MANAGER_REPLIED')!.summary).toMatch(/^Reply saved on .+; the customer was not notified$/);
      expect(JSON.stringify(d.activity)).not.toMatch(/reply sent/i);
      // One linked to an older SocialSell account does reach it that way.
      expect((await reply(await make('old-account-1'))).delivery).toBe('QUEUED');
    } finally {
      await prisma.webhookEndpoint.deleteMany();
      await older.close();
    }
  });

  it('sends nothing for internal notes, priority, new tickets or the customer’s own replies', async () => {
    const t = await ticketFrom(acme, 'A-101');
    await admin.post(`/tickets/${t.id}/notes`, { body: 'Internal: customer is on the old plan' });
    await admin.put(`/tickets/${t.id}/priority`, { priority: 'URGENT' });
    await send(acme, 'ticket.reply_added', { ticketId: 'A-101', replyId: 'r-1', requesterId: 'user-1', body: 'Any news?' });
    await drainInbound();
    await deliver();
    expect(acmeIn.got).toEqual([]);
    expect(await deliveries()).toEqual([]);
  });

  it('reports a close from SocialSell as the customer’s, so SocialSell can ignore its own change', async () => {
    await ticketFrom(acme, 'A-102');
    await send(acme, 'ticket.closed', { ticketId: 'A-102', requesterId: 'user-1' });
    await drainInbound();
    await deliver();
    expect(acmeIn.got.map((g) => [g.body.type, g.body.data.closedBy?.type ?? g.body.data.updatedBy?.type])).toEqual([['ticket.status.updated', 'customer'], ['ticket.closed', 'customer']]);
  });

  it('sends nothing for a ticket made in CareBridge, or while no URL is set, and does not catch up later', async () => {
    const t = await ticketFrom(acme, 'A-103');
    const own = await admin.post('/tickets', { customerId: t.customerId, subject: 'Made by staff', description: 'x' });
    expect(own.status, own.text).toBe(201);
    await admin.post(`/tickets/${own.body.id}/replies`, { body: 'Hello' });
    await setUrl(acme, '');
    await admin.post(`/tickets/${t.id}/replies`, { body: 'While no URL' });
    await setUrl(acme, acmeIn.url);
    await deliver();
    expect(acmeIn.got).toEqual([]);
    expect(await deliveries()).toEqual([]);
  });

  it('sends a test on request', async () => {
    const r = await admin.post(`/installations/${acme.id}/updates-test`);
    expect(r.body).toMatchObject({ ok: true, status: 200, error: null });
    expect(acmeIn.got.map((g) => [g.body.type, g.body.data, verifies(g, acme.signingSecret)])).toEqual([['connection.test', {}, true]]);
    acmeIn.respond = (_q, s) => { s.writeHead(401); s.end(); };
    expect((await admin.post(`/installations/${acme.id}/updates-test`)).body).toMatchObject({ ok: false, status: 401, error: 'The server answered 401' });
    expect((await manager.post(`/installations/${acme.id}/updates-test`)).status).toBe(403);
  });
});

describe('isolation', () => {
  it('only the installation that created the ticket receives it, even within one company', async () => {
    const branch = await connect('Acme', 'Branch');
    const branchIn = await receiver();
    try {
      await setUrl(branch, branchIn.url);
      const t = await ticketFrom(acme, 'A-200');
      await ticketFrom(branch, 'A-200');
      await admin.post(`/tickets/${t.id}/replies`, { body: 'For main only' });
      await deliver();
      expect(acmeIn.got.map((g) => g.body.data.reply?.message)).toEqual(['For main only']);
      expect(branchIn.got).toEqual([]);
      expect(globexIn.got).toEqual([]);
    } finally { await branchIn.close(); }
  });

  it('the database refuses a delivery of one installation’s ticket to another', async () => {
    const t = await ticketFrom(acme, 'A-201');
    await admin.post(`/tickets/${t.id}/replies`, { body: 'Secret to Acme' });
    const [d] = await deliveries();
    await expect(prisma.webhookDelivery.create({ data: { eventId: d!.eventId, installationId: globex.id } })).rejects.toThrow(/not about a ticket from this installation/);
    await expect(prisma.webhookDelivery.update({ where: { id: d!.id }, data: { installationId: globex.id } })).rejects.toThrow(/not about a ticket from this installation/);
    await expect(prisma.webhookDelivery.create({ data: { eventId: d!.eventId } })).rejects.toThrow();
    await expect(prisma.webhookDelivery.create({ data: { eventId: d!.eventId, installationId: acme.id } })).rejects.toThrow(); // one per event
    await deliver();
    expect(globexIn.got).toEqual([]);
  });

  it('keeps company updates away from the older single-SocialSell webhooks', async () => {
    const older = await receiver();
    try {
      expect((await admin.post('/settings/webhooks', { name: 'Older', url: older.url, events: ['ticket.reply_added', 'ticket.status_changed', 'ticket.assigned'] })).status).toBe(201);
      const t = await ticketFrom(acme, 'A-202');
      await admin.post(`/tickets/${t.id}/replies`, { body: 'Company only' });
      await deliver();
      expect(older.got).toEqual([]);
      expect(acmeIn.got).toHaveLength(1);
      const list = await admin.get('/settings/webhook-deliveries');
      expect(list.body).toEqual([]);
      const [d] = await deliveries();
      expect((await admin.post(`/settings/webhook-deliveries/${d!.id}/retry`)).status).toBe(404);
    } finally {
      await prisma.webhookEndpoint.deleteMany();
      await older.close();
    }
  });

  it('sends nothing while the installation or company is disabled, then catches up', async () => {
    const t = await ticketFrom(acme, 'A-203');
    await admin.patch(`/installations/${acme.id}`, { isActive: false });
    await admin.post(`/tickets/${t.id}/replies`, { body: 'One' });
    await deliver();
    await admin.patch(`/installations/${acme.id}`, { isActive: true });
    await admin.patch(`/companies/${companies.Acme}`, { isActive: false });
    await deliver();
    expect(acmeIn.got).toEqual([]);
    await admin.patch(`/companies/${companies.Acme}`, { isActive: true });
    await deliver();
    expect(acmeIn.got.map((g) => g.body.data.reply.message)).toEqual(['One']);
  });

  it('never shows signing secrets or message content in the admin screens', async () => {
    const t = await ticketFrom(acme, 'A-204');
    await admin.post(`/tickets/${t.id}/replies`, { body: 'Private words' });
    acmeIn.respond = (_q, s) => { s.writeHead(500); s.end(); };
    await deliver();
    const seen = JSON.stringify([(await admin.get('/companies')).body, (await admin.get('/webhook-monitor')).body, (await admin.get('/webhook-monitor/deliveries')).body]);
    const enc = await prisma.installationCredential.findFirstOrThrow({ where: { installationId: acme.id } });
    for (const secret of [acme.signingSecret, globex.signingSecret, acme.key, enc.signingSecretEnc, 'signingSecretEnc', 'Private words']) expect(seen).not.toContain(secret);
    expect(seen).toContain('The server answered 500');
  });
});

describe('failures, retries and duplicates', () => {
  it('retries HTTP errors, refused connections, timeouts and redirects with growing waits, then fails', async () => {
    const t = await ticketFrom(acme, 'A-300');
    const cases: [string, () => Promise<void>, RegExp][] = [
      ['HTTP 503', async () => { acmeIn.respond = (_q, s) => { s.writeHead(503); s.end(); }; }, /^The server answered 503$/],
      ['redirect', async () => { acmeIn.respond = (_q, s) => { s.writeHead(302, { location: 'http://127.0.0.1:1/' }); s.end(); }; }, /^The server answered 302$/],
      ['timeout', async () => { acmeIn.respond = () => {}; }, /^No response within 0.3 seconds$/],
      ['refused', async () => { await setUrl(acme, 'http://127.0.0.1:9/nothing-listens'); }, /ECONNREFUSED/],
    ];
    await admin.post(`/tickets/${t.id}/replies`, { body: 'Try me' });
    const [d] = await deliveries();
    for (const [, arrange, error] of cases) {
      await arrange();
      await makeDue();
      const before = Date.now();
      await deliver(300);
      const now = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d!.id } });
      expect(now.lastError).toMatch(error);
      expect(now.status).toBe('PENDING');
      expect(now.nextAttemptAt.getTime()).toBeGreaterThan(before + 50_000); // at least a minute away
    }
    const waits: number[] = [];
    for (let a = 5; a <= MAX_ATTEMPTS; a++) {
      await makeDue();
      const before = Date.now();
      await deliver(300);
      const x = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d!.id } });
      waits.push(x.nextAttemptAt.getTime() - before);
    }
    const last = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d!.id } });
    expect([last.status, last.attempts]).toEqual(['FAILED', MAX_ATTEMPTS]);
    expect(waits.slice(0, -1)).toEqual([...waits.slice(0, -1)].sort((x, y) => x - y));

    // Fixed, then retried by hand.
    await setUrl(acme, acmeIn.url);
    acmeIn.reset();
    expect((await manager.post(`/webhook-monitor/deliveries/${d!.id}/retry`)).status).toBe(403);
    expect((await admin.post(`/webhook-monitor/deliveries/${d!.id}/retry`)).status).toBe(200);
    expect((await admin.post(`/webhook-monitor/deliveries/${d!.id}/retry`)).status).toBe(404); // no longer failed
    await deliver();
    expect(acmeIn.got.map((g) => [g.body.data.reply.message, g.headers['x-carebridge-attempt']])).toEqual([['Try me', '1']]);
    expect((await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d!.id } })).status).toBe('DELIVERED');
    const logged = await prisma.auditLog.findFirst({ where: { action: 'outbound_delivery.retry' } });
    expect(logged?.actorName).toBe('Ada Admin');
  });

  it('resends the same event with the same body, ID and fresh signature', async () => {
    const t = await ticketFrom(acme, 'A-301');
    await admin.post(`/tickets/${t.id}/replies`, { body: 'Again' });
    acmeIn.respond = (_q, s) => { s.writeHead(500); s.end(); };
    await deliver();
    acmeIn.respond = (_q, s) => { s.writeHead(204); s.end(); };
    await makeDue();
    await deliver();
    const [a, b] = acmeIn.got;
    expect([a!.raw === b!.raw, a!.body.id === b!.body.id, a!.headers['x-carebridge-attempt'], b!.headers['x-carebridge-attempt']]).toEqual([true, true, '1', '2']);
    expect([verifies(a!, acme.signingSecret), verifies(b!, acme.signingSecret)]).toEqual([true, true]);
  });

  it('holds later updates for a ticket until earlier ones are delivered, without holding other tickets', async () => {
    const t1 = await ticketFrom(acme, 'A-302'), t2 = await ticketFrom(acme, 'A-303');
    acmeIn.respond = (_q, s) => { s.writeHead(500); s.end(); };
    await admin.post(`/tickets/${t1.id}/replies`, { body: 'First' });
    await deliver();
    acmeIn.reset();
    await admin.post(`/tickets/${t1.id}/replies`, { body: 'Second' });
    await admin.post(`/tickets/${t2.id}/replies`, { body: 'Other ticket' });
    await deliver();
    expect(acmeIn.got.map((g) => g.body.data.reply.message)).toEqual(['Other ticket']);
    await makeDue();
    await deliver();
    expect(acmeIn.got.map((g) => g.body.data.reply.message)).toEqual(['Other ticket', 'First', 'Second']);
  });

  it('delivers each update once with several workers at the same time', async () => {
    const t = await ticketFrom(acme, 'A-304');
    for (let i = 0; i < 30; i++) await admin.post(`/tickets/${t.id}/replies`, { body: `Message ${i}` });
    let slow = 0;
    acmeIn.respond = (_q, s) => { slow++; setTimeout(() => { s.writeHead(200); s.end(); }, 5); };
    for (let round = 0; round < 40; round++) {
      const sent = await Promise.all([deliverPending(5), deliverPending(5), deliverPending(5), deliverPending(5)]);
      if (!sent.some(Boolean)) break;
    }
    const ids = acmeIn.got.map((g) => g.body.id);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
    expect(acmeIn.got.map((g) => g.body.data.reply.message)).toEqual(Array.from({ length: 30 }, (_, i) => `Message ${i}`));
    expect(slow).toBe(30);
  });

  it('cannot record an outcome for an attempt it no longer holds', async () => {
    const t = await ticketFrom(acme, 'A-305');
    await admin.post(`/tickets/${t.id}/replies`, { body: 'Slow' });
    const [d] = await deliveries();
    acmeIn.respond = (_q, s) => {
      // While this worker waits, its lease is taken over and the delivery succeeds elsewhere.
      void prisma.webhookDelivery.update({ where: { id: d!.id }, data: { status: 'DELIVERED', attempts: 2 } }).then(() => { s.writeHead(500); s.end(); });
    };
    await deliverPending(10);
    expect(await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d!.id } })).toMatchObject({ status: 'DELIVERED', attempts: 2 });
  });

  it('signs with both keys while an old key is still allowed, and stops when none works', async () => {
    const c = await connect('Initech');
    const inbox = await receiver();
    try {
      await setUrl(c, inbox.url);
      const t = await ticketFrom(c, 'I-1');
      const next = (await admin.post(`/installations/${c.id}/credentials`, { keepOldHours: 24 })).body as Creds;
      await admin.post(`/tickets/${t.id}/replies`, { body: 'Rotating' });
      await deliver();
      const g = inbox.got[0]!;
      expect(g.headers['x-carebridge-signature']!.toString().split(', ')).toHaveLength(2);
      expect([verifies(g, next.signingSecret), verifies(g, c.signingSecret)]).toEqual([true, true]);

      for (const k of await prisma.installationCredential.findMany({ where: { installationId: c.id } })) await admin.post(`/installations/${c.id}/credentials/${k.id}/revoke`);
      await admin.post(`/tickets/${t.id}/replies`, { body: 'No key' });
      await deliver();
      expect(inbox.got).toHaveLength(1);
      const d = await prisma.webhookDelivery.findFirstOrThrow({ where: { installationId: c.id, status: 'PENDING' } });
      expect(d.lastError).toBe('This installation has no working key. Create a new key');
    } finally { await inbox.close(); }
  });
});

describe('settings', () => {
  it('validates the update URL and keeps it to administrators', async () => {
    expect((await setUrl(acme, 'not a url')).status).toBe(400);
    expect((await setUrl(acme, 'https://user:pass@shop.test/hook')).body.error.message).toBe('Do not put a user name or password in the address');
    expect((await manager.patch(`/installations/${acme.id}`, { outboundUrl: 'https://evil.test/' })).status).toBe(403);
    expect((await setUrl(acme, '')).status).toBe(200);
    expect((await prisma.installation.findUniqueOrThrow({ where: { id: acme.id } })).outboundUrl).toBeNull();
    expect((await setUrl(acme, acmeIn.url)).status).toBe(200);
    const logged = await prisma.auditLog.findFirst({ where: { action: 'installation.update' }, orderBy: { createdAt: 'desc' } });
    expect(logged?.details).toMatchObject({ outboundUrl: acmeIn.url });
  });

  it('lists deliveries with their outcome and counts them', async () => {
    const t = await ticketFrom(acme, 'A-400');
    await admin.post(`/tickets/${t.id}/replies`, { body: 'Listed' });
    acmeIn.respond = (_q, s) => { s.writeHead(500); s.end(); };
    await deliver();
    await prisma.webhookDelivery.updateMany({ where: { installationId: acme.id }, data: { status: 'FAILED' } });
    const list = await admin.get('/webhook-monitor/deliveries?status=FAILED');
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ status: 'FAILED', attempts: 1, responseStatus: 500, event: { type: 'ticket.reply.created', ticket: { number: t.number } }, installation: { name: 'Main', company: { name: 'Acme' } } });
    expect((await admin.get('/webhook-monitor')).body.outbound).toMatchObject({ failed: 1 });
    acmeIn.reset();
    expect((await admin.post('/webhook-monitor/deliveries/retry-failed')).body).toEqual({ count: 1 });
    await deliver();
    expect(acmeIn.got).toHaveLength(1);
  });
});
