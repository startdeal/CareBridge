// Proposal deletion, staff status sync, historical sync, ticket estimates and payments (the mock provider, and Razorpay
// through the same workflow), over the real signed webhooks. SocialSell is played by a local receiver; Razorpay by a
// local mock of its API (orders, payments, capture).
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { config } from '../src/config.ts';
import { sign } from '../src/lib/crypto.ts';
import { deliverPending } from '../src/integration/worker.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { checkSetup } from '../src/services/payment-providers/index.ts';
import { MOCK_PUBLIC_KEY, mockWebhook } from '../src/services/payment-providers/mock.ts';
import { handleProviderWebhook } from '../src/services/payments.ts';
import { app, Client, makeUser, prisma, reset, signIn } from './helpers.ts';

interface Creds { id: string; keyId: string; key: string; signingSecret: string }
interface Got { raw: string; body: { id: string; type: string; data: Record<string, any> } }

const KEY_ID = 'rzp_test_MockKey123', KEY_SECRET = 'mock-razorpay-key-secret', HOOK_SECRET = 'mock-razorpay-webhook-secret';
let admin: Client, maker: Client, assignee: Client, other: Client;
let makerId = '', assigneeId = '', otherId = '';
let acme: Creds, globex: Creds;
let got: Got[] = [];
let ss: http.Server, ssUrl = '';
let rz: http.Server;
/** Mock Razorpay state. */
const orders = new Map<string, { amount: number; currency: string; receipt: string }>();
const payments = new Map<string, { id: string; order_id: string; amount: number; currency: string; status: string; amount_refunded?: number; error_description?: string }>();
let orderCalls = 0;
let n = 0;

const companies: Record<string, string> = {};
async function connect(company: string) {
  companies[company] ??= (await admin.post('/companies', { name: company })).body.id;
  const r = await admin.post(`/companies/${companies[company]}/installations`, { name: 'Main', ratePerMinute: 6000 });
  expect(r.status, r.text).toBe(201);
  return r.body as Creds;
}
function signed(c: Creds, path: string, body: string) {
  const ts = String(Math.floor(Date.now() / 1000));
  return request(app).post(`/api/webhooks${path}`).set({ 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(c.signingSecret, ts, body) }).send(body);
}
const send = (c: Creds, type: string, data: object) => signed(c, '/socialsell', JSON.stringify({ id: `evt-pay-${++n}`, type, data }));
const order = (c: Creds, data: object) => signed(c, '/socialsell/payments/order', JSON.stringify(data));
const verify = (c: Creds, data: object) => signed(c, '/socialsell/payments/verify', JSON.stringify(data));
const payStatus = (c: Creds, data: object) => signed(c, '/socialsell/payments/status', JSON.stringify(data));
const mockPay = (c: Creds, data: object) => signed(c, '/socialsell/payments/mock-checkout', JSON.stringify(data));
async function drainInbound() { for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return; }
async function deliver() {
  for (let i = 0; i < 50; i++) {
    await prisma.webhookDelivery.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    if (!(await deliverPending(10, 5_000))) return;
  }
}
async function ticketFrom(c: Creds, ticketId: string, requester: string) {
  expect((await send(c, 'ticket.created', { ticketId, requester: { id: requester, name: `Shopper ${requester}`, email: `${requester}@shop.test` }, subject: `Help with ${ticketId}`, description: 'Please help' })).status).toBe(202);
  await drainInbound();
  return prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: c.id, sourceTicketId: ticketId } } });
}
async function proposal(by: Client, body: Record<string, unknown>) {
  const r = await by.post('/proposals', { title: 'Payment page', description: 'A custom checkout page.', estimatedPrice: 1500, currency: 'INR', internalNotes: 'SECRET-COST 900', ...body });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; number: string };
}
const setStatus = (id: string, status: string) => admin.put(`/proposals/${id}/status`, { status });
const ofType = (type: string) => got.filter((g) => g.body.type === type);
const del = (c: Client, id: string, body: object = { confirm: true }) => c.delete(`/proposals/${id}`).send(body);
const accept = async (c: Creds, p: { id: string }, ticketId: string, requesterId: string) => {
  expect((await send(c, 'proposal.accepted', { proposalId: p.id, ticketId, requesterId, decision: 'ACCEPTED', decidedBy: { name: 'Kasun' } })).status).toBe(202);
  await drainInbound();
};
/** What Razorpay Checkout hands the browser after a payment, signed with the key secret. */
const checkoutResult = (orderId: string, paymentId: string, secret = KEY_SECRET) => ({ orderId, providerPaymentId: paymentId, signature: createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex') });
function webhook(event: string, entity: object, id = `evt_${++n}`, secret = HOOK_SECRET, extra: object = {}) {
  const body = JSON.stringify({ entity: 'event', event, payload: { payment: { entity }, ...extra } });
  return request(app).post('/api/webhooks/razorpay').set({ 'content-type': 'application/json', 'x-razorpay-event-id': id, 'x-razorpay-signature': createHmac('sha256', secret).update(body).digest('hex') }).send(body);
}

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  const m = await makeUser('Max Maker', R.manager.id), a = await makeUser('Asha Assignee', R.manager.id), o = await makeUser('Omar Other', R.manager.id);
  [makerId, assigneeId, otherId] = [m.id, a.id, o.id];
  [maker, assignee, other] = await Promise.all([signIn(m), signIn(a), signIn(o)]);

  ss = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { raw += c; });
    req.on('end', () => { got.push({ raw, body: JSON.parse(raw) as Got['body'] }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"received":true}'); });
  });
  await new Promise<void>((ok) => ss.listen(0, '127.0.0.1', ok));
  ssUrl = `http://127.0.0.1:${(ss.address() as AddressInfo).port}/updates`;

  // Razorpay's API as far as CareBridge uses it. Refuses anything without the key pair.
  rz = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { raw += c; });
    req.on('end', () => {
      const reply = (code: number, body: object) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.headers.authorization !== `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64')}`) return reply(401, { error: { description: 'Authentication failed' } });
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/v1/orders') {
        const b = JSON.parse(raw) as { amount: number; currency: string; receipt: string };
        const id = `order_Mock${++orderCalls}`;
        orders.set(id, b);
        return reply(200, { id, entity: 'order', amount: b.amount, currency: b.currency, receipt: b.receipt, status: 'created' });
      }
      const pay = /^\/v1\/payments\/([^/]+)(\/capture)?$/.exec(url);
      const p = pay && payments.get(decodeURIComponent(pay[1]!));
      if (!p) return reply(400, { error: { description: 'The id provided does not exist' } });
      if (pay![2]) p.status = 'captured';
      return reply(200, p);
    });
  });
  await new Promise<void>((ok) => rz.listen(0, '127.0.0.1', ok));
  Object.assign(config.payments.razorpay, { keyId: KEY_ID, keySecret: KEY_SECRET, webhookSecret: HOOK_SECRET, apiUrl: `http://127.0.0.1:${(rz.address() as AddressInfo).port}` });
  Object.assign(config.payments, { provider: 'mock', mode: 'test' });

  acme = await connect('Acme');
  globex = await connect('Globex');
  for (const c of [acme, globex]) expect((await admin.patch(`/installations/${c.id}`, { outboundUrl: ssUrl })).status).toBe(200);
});
afterAll(async () => {
  for (const s of [ss, rz]) { s.closeAllConnections(); await new Promise((ok) => s.close(ok)); }
});
beforeEach(async () => { await deliver(); got = []; });

describe('deleting a proposal', () => {
  it('only admins, the creator and the ticket assignee may delete; others are refused even though they can see it', async () => {
    const t = await ticketFrom(acme, 'D-1', 'u-d1');
    await prisma.ticket.update({ where: { id: t.id }, data: { assigneeId } });
    await prisma.customer.update({ where: { id: t.customerId }, data: { accountManagerId: otherId } });
    const [a, b, c] = [await proposal(admin, { customerId: t.customerId, ticketId: t.id }), await proposal(admin, { customerId: t.customerId, ticketId: t.id }), await proposal(admin, { customerId: t.customerId, ticketId: t.id })];
    await prisma.proposal.updateMany({ where: { id: { in: [a.id, b.id, c.id] } }, data: { createdById: makerId } }); // Max made them
    // Omar manages the customer, so he sees the proposal, but he is neither its creator nor the ticket's assignee.
    expect((await other.get(`/proposals/${a.id}`)).body.deletable).toBe(false);
    expect((await del(other, a.id)).status).toBe(403);
    expect((await maker.get(`/proposals/${a.id}`)).body.deletable).toBe(true);
    // Confirmation is required in the request itself.
    expect((await del(maker, a.id, {})).status).toBe(400);
    expect((await del(maker, a.id)).body).toEqual({ ok: true, deleted: true });
    expect((await del(assignee, b.id)).status).toBe(200);
    expect((await del(admin, c.id)).status).toBe(200);
    expect((await del(admin, c.id)).body.deleted).toBe(false); // a repeat changes nothing
    expect(await prisma.auditLog.count({ where: { action: 'proposal.delete' } })).toBe(3);
  });

  it('archives instead of erasing: hidden from lists and the customer, kept with its history, and frozen', async () => {
    const t = await ticketFrom(acme, 'D-2', 'u-d2');
    const p = await proposal(admin, { customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('PROPOSAL_SENT');
    await deliver();
    got = [];
    expect((await del(admin, p.id, { confirm: true, reason: 'Sent by mistake' })).status).toBe(200);
    // Still in the database, with its history.
    const row = await prisma.proposal.findUniqueOrThrow({ where: { id: p.id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.status).toBe('SENT');
    expect((await admin.get(`/proposals/${p.id}`)).body).toMatchObject({ deletedByName: 'Ada Admin', editable: false, deletable: false });
    // Gone from the normal lists, the ticket and the customer page; listed under Deleted.
    expect((await admin.get('/proposals')).body.items.map((x: { id: string }) => x.id)).not.toContain(p.id);
    expect((await admin.get('/proposals?deleted=true')).body.items.map((x: { id: string }) => x.id)).toContain(p.id);
    expect((await admin.get(`/tickets/${t.number}`)).body.proposals.map((x: { id: string }) => x.id)).not.toContain(p.id);
    expect((await admin.get(`/customers/${t.customerId}`)).body.proposals.map((x: { id: string }) => x.id)).not.toContain(p.id);
    // The ticket is no longer waiting on it.
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('UNDER_REVIEW');
    // SocialSell is told to stop showing it; no internal notes.
    await deliver();
    expect(ofType('proposal.deleted').map((g) => g.body.data)).toEqual([expect.objectContaining({ proposalId: p.id, externalTicketId: 'D-2', requesterId: 'u-d2', deletedBy: { type: 'agent', name: 'Ada Admin' } })]);
    expect(got.map((g) => g.raw).join('')).not.toContain('SECRET-COST');
    // Frozen: no status change, edit or resend, and the customer can no longer accept it.
    expect((await setStatus(p.id, 'CANCELLED')).status).toBe(409);
    expect((await admin.patch(`/proposals/${p.id}`, { internalNotes: 'x' })).status).toBe(409);
    expect((await admin.post(`/proposals/${p.id}/resend`, {})).status).toBe(409);
    expect((await send(acme, 'proposal.accepted', { proposalId: p.id, ticketId: 'D-2', requesterId: 'u-d2' })).status).toBe(202);
    await drainInbound();
    expect((await prisma.inboundEvent.findFirstOrThrow({ where: { installationId: acme.id }, orderBy: { receivedAt: 'desc' } })).lastError).toContain('was deleted');
  });

  it('keeps cancel and delete apart: a cancelled proposal stays listed as Cancelled', async () => {
    const t = await ticketFrom(acme, 'D-3', 'u-d3');
    const p = await proposal(admin, { customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    expect((await setStatus(p.id, 'CANCELLED')).status).toBe(200);
    expect((await admin.get('/proposals?status=CANCELLED')).body.items.map((x: { id: string }) => x.id)).toContain(p.id);
    expect((await prisma.proposal.findUniqueOrThrow({ where: { id: p.id } })).deletedAt).toBeNull();
  });
});

describe('status changes reach SocialSell', () => {
  it('sends staff changes after acceptance, never echoes the customer\'s own decision, and maps cancel after acceptance', async () => {
    const t = await ticketFrom(acme, 'S-1', 'u-s1');
    const p = await proposal(admin, { customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    await deliver();
    got = [];
    await accept(acme, p, 'S-1', 'u-s1');
    await deliver();
    expect(ofType('proposal.status.updated')).toHaveLength(0); // SocialSell made that decision
    await setStatus(p.id, 'IN_PROGRESS');
    await setStatus(p.id, 'CANCELLED');
    await deliver();
    expect(ofType('proposal.status.updated').map((g) => [g.body.data.previousStatus, g.body.data.status])).toEqual([['ACCEPTED', 'IN_PROGRESS'], ['IN_PROGRESS', 'CANCELLED']]);
    expect(ofType('proposal.withdrawn')).toHaveLength(0); // only a proposal still waiting is withdrawn
  });

  it('goes only to the customer\'s own installation', async () => {
    const t = await ticketFrom(globex, 'S-2', 'u-s2');
    const p = await proposal(admin, { customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    await setStatus(p.id, 'ACCEPTED');
    await deliver();
    const deliveries = await prisma.webhookDelivery.findMany({ where: { event: { proposalId: p.id } } });
    expect(deliveries.length).toBeGreaterThan(0);
    expect(new Set(deliveries.map((d) => d.installationId))).toEqual(new Set([globex.id]));
  });
});

describe('historical sync', () => {
  it('sends proposals SocialSell never received, then their current status; running it again sends nothing', async () => {
    // Sent while the installation had no update address, so nothing was queued.
    expect((await admin.patch(`/installations/${acme.id}`, { outboundUrl: null })).status).toBe(200);
    const t = await ticketFrom(acme, 'H-1', 'u-h1');
    const waiting = await proposal(admin, { customerId: t.customerId, ticketId: t.id, title: 'Old waiting' });
    const working = await proposal(admin, { customerId: t.customerId, ticketId: t.id, title: 'Old accepted' });
    const noPrice = await proposal(admin, { customerId: t.customerId, ticketId: t.id, title: 'No price', estimatedPrice: null });
    await setStatus(waiting.id, 'SENT');
    await setStatus(working.id, 'SENT');
    await setStatus(working.id, 'ACCEPTED');
    await setStatus(working.id, 'IN_PROGRESS');
    await prisma.proposal.update({ where: { id: noPrice.id }, data: { status: 'SENT', sentAt: new Date() } }); // sent before prices were required
    expect(await prisma.webhookDelivery.count({ where: { event: { proposalId: { in: [waiting.id, working.id] } } } })).toBe(0);
    expect((await admin.patch(`/installations/${acme.id}`, { outboundUrl: ssUrl })).status).toBe(200);

    // Only admins; a dry run changes nothing.
    expect((await maker.post('/proposals/sync-socialsell', { dryRun: true })).status).toBe(403);
    const dry = (await admin.post('/proposals/sync-socialsell', { dryRun: true })).body;
    expect(dry.queued).toEqual(expect.arrayContaining([{ number: waiting.number, sent: true, status: false }, { number: working.number, sent: true, status: true }]));
    expect(dry.skipped).toEqual([expect.objectContaining({ number: noPrice.number })]);
    expect(await prisma.webhookDelivery.count({ where: { event: { proposalId: { in: [waiting.id, working.id] } } } })).toBe(0);

    expect((await admin.post('/proposals/sync-socialsell', { dryRun: false })).status).toBe(200);
    await deliver();
    expect(got.filter((g) => g.body.data.proposalId === working.id).map((g) => [g.body.type, g.body.data.status ?? null])).toEqual([['proposal.sent', null], ['proposal.status.updated', 'IN_PROGRESS']]);
    expect(got.filter((g) => g.body.data.proposalId === waiting.id).map((g) => g.body.type)).toEqual(['proposal.sent']);
    expect(got.map((g) => g.raw).join('')).not.toContain('SECRET-COST');
    // A copy that keeps being refused holds later updates back: the sync replaces it with a fresh one.
    const first = await prisma.webhookDelivery.findFirstOrThrow({ where: { event: { proposalId: waiting.id, type: 'proposal.sent' } } });
    await prisma.webhookDelivery.update({ where: { id: first.id }, data: { status: 'PENDING', attempts: 4, lastError: 'The server answered 400: data.amount: Invalid input.' } });
    got = [];
    expect((await admin.post('/proposals/sync-socialsell', { dryRun: false })).body.queued).toEqual([{ number: waiting.number, sent: true, status: false }]);
    expect((await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: first.id } })).status).toBe('FAILED');
    await deliver();
    expect(got.map((g) => [g.body.type, g.body.data.proposalId])).toEqual([['proposal.sent', waiting.id]]);
    // Nothing is sent twice.
    got = [];
    const again = (await admin.post('/proposals/sync-socialsell', { dryRun: false })).body;
    expect(again.queued.filter((q: { number: string }) => [waiting.number, working.number].includes(q.number))).toEqual([]);
    await deliver();
    expect(got.filter((g) => [waiting.id, working.id].includes(g.body.data.proposalId))).toHaveLength(0);
  });

  it('sends one with no ticket too, and once more when it was delivered before SocialSell could show it', async () => {
    const t = await ticketFrom(acme, 'H-2', 'u-h2');
    const p = await proposal(admin, { customerId: t.customerId, title: 'No ticket' });
    await setStatus(p.id, 'SENT');
    await deliver();
    // As sent before standalone proposals: SocialSell answered 200, but had no way to tell whose it was.
    const e = await prisma.outboundEvent.findFirstOrThrow({ where: { proposalId: p.id, type: 'proposal.sent', deliveries: { some: { installationId: acme.id } } } });
    const { standalone: _s, ...old } = e.payload as Record<string, unknown>;
    await prisma.outboundEvent.update({ where: { id: e.id }, data: { payload: old as object } });
    expect((await admin.get(`/proposals/${p.id}`)).body.socialSell.notShown).toBe(true);
    got = [];
    const mine = async (dryRun: boolean) => {
      const r = (await admin.post('/proposals/sync-socialsell', { dryRun })).body;
      expect(r.skipped.map((s: { number: string }) => s.number)).not.toContain(p.number);
      return r.queued.filter((q: { number: string }) => q.number === p.number);
    };
    expect(await mine(true)).toEqual([{ number: p.number, sent: true, status: false }]);
    expect(await mine(false)).toEqual([{ number: p.number, sent: true, status: false }]);
    expect(await mine(false)).toEqual([]); // already waiting to be delivered
    await deliver();
    expect(got.filter((g) => g.body.data.proposalId === p.id).map((g) => [g.body.type, g.body.data.standalone, g.body.data.requesterId])).toEqual([['proposal.sent', true, 'u-h2']]);
    expect(await mine(false)).toEqual([]);
    expect((await admin.get(`/proposals/${p.id}`)).body.socialSell.notShown).toBe(false);
  });
});

describe('Sync to SocialSell for a proposal that was withdrawn and sent again', () => {
  it('sends the last copy when only an earlier one arrived, says what is still on its way, and never sends twice', async () => {
    const t = await ticketFrom(acme, 'H-3', 'u-h3');
    const p = await proposal(admin, { customerId: t.customerId, ticketId: t.id, title: 'Sent again' });
    const mine = async (dryRun: boolean) => {
      const r = (await admin.post('/proposals/sync-socialsell', { dryRun })).body;
      return { queued: r.queued.filter((q: { number: string }) => q.number === p.number), waiting: r.waiting.includes(p.number) };
    };
    await setStatus(p.id, 'SENT');
    expect(await mine(true)).toEqual({ queued: [], waiting: true });
    await deliver();
    expect(await mine(true)).toEqual({ queued: [], waiting: false });
    await setStatus(p.id, 'DRAFT');
    expect((await admin.patch(`/proposals/${p.id}`, { estimatedPrice: 900 })).status).toBe(200);
    await deliver();
    await setStatus(p.id, 'SENT');
    // The new copy is given up on: SocialSell still has the withdrawn one.
    await prisma.webhookDelivery.updateMany({ where: { status: 'PENDING', event: { proposalId: p.id } }, data: { status: 'FAILED', attempts: 8, lastError: 'The server answered 503.' } });
    got = [];
    expect(await mine(true)).toEqual({ queued: [{ number: p.number, sent: true, status: false }], waiting: false });
    expect(await mine(false)).toEqual({ queued: [{ number: p.number, sent: true, status: false }], waiting: false });
    expect(await mine(false)).toEqual({ queued: [], waiting: true });
    await deliver();
    expect(got.filter((g) => g.body.data.proposalId === p.id).map((g) => [g.body.type, g.body.data.amount])).toEqual([['proposal.sent', '900.00']]);
    expect(await mine(false)).toEqual({ queued: [], waiting: false });
  });
});

describe('ticket cost estimate (retired: a proposal is the only quotation)', () => {
  it('can no longer be set, changed or removed; one made before stays readable, and nothing is sent', async () => {
    const t = await ticketFrom(acme, 'E-1', 'u-e1');
    await prisma.ticket.update({ where: { id: t.id }, data: { estimateAmount: 2000, estimateCurrency: 'INR', estimateNote: 'Depends on the design', estimateUpdatedAt: new Date(), estimateUpdatedBy: 'Ada Admin' } });
    const viewer = await signIn(await makeUser('Vic Viewer', (await prisma.role.create({ data: { name: 'Viewer', permissions: { create: [{ permission: 'tickets.view' }, { permission: 'tickets.view_all' }] } } })).id));
    expect((await viewer.put(`/tickets/${t.number}/estimate`, { amount: 2000, currency: 'INR' })).status).toBe(403);
    await deliver(); got = [];
    for (const amount of [2750.5, null]) {
      const r = await admin.put(`/tickets/${t.number}/estimate`, { amount, currency: 'INR' });
      expect([r.status, r.body.error.code]).toEqual([410, 'ESTIMATES_RETIRED']);
    }
    expect((await admin.get(`/tickets/${t.number}`)).body).toMatchObject({ estimateAmount: '2000', estimateCurrency: 'INR', estimateNote: 'Depends on the design', estimateUpdatedBy: 'Ada Admin' });
    await deliver();
    expect(got).toEqual([]);
  });
});

async function accepted(c: Creds, ticketId: string, requester: string, price = 1500) {
  const t = await ticketFrom(c, ticketId, requester);
  const p = await proposal(admin, { customerId: t.customerId, ticketId: t.id, estimatedPrice: price });
  await setStatus(p.id, 'SENT');
  await accept(c, p, ticketId, requester);
  return { ...p, customerId: t.customerId };
}
const paymentOf = (proposalId: string) => prisma.payment.findFirstOrThrow({ where: { proposalId }, orderBy: { createdAt: 'desc' } });

describe('payment setup', () => {
  const base = { methods: ['upi', 'card', 'netbanking'] as ('upi' | 'card' | 'netbanking' | 'wallet')[], provider: 'mock' as const, mode: 'test' as const, allowMockInProduction: false, razorpay: { keyId: null as string | null, keySecret: null as string | null, webhookSecret: null as string | null, apiUrl: 'x' } };
  const rz = (mode: 'test' | 'live', r: Partial<typeof base.razorpay>) => ({ ...base, provider: 'razorpay' as const, mode, razorpay: { ...base.razorpay, ...r } });
  it('runs the mock in test mode outside production only, unless explicitly allowed', () => {
    expect(checkSetup(base, false)).toMatchObject({ ready: true, problems: [] });
    expect(checkSetup(base, true).ready).toBe(false);
    expect(checkSetup(base, true).problems[0]).toContain('PAYMENT_ALLOW_MOCK_IN_PRODUCTION');
    expect(checkSetup({ ...base, allowMockInProduction: true }, true)).toMatchObject({ ready: true, warnings: [expect.stringContaining('without money')] });
    expect(checkSetup({ ...base, mode: 'live' }, false)).toMatchObject({ ready: false, problems: [expect.stringContaining('only run in test mode')] });
  });
  it('refuses Razorpay without its keys, with keys of the other mode, and live mode without the webhook secret', () => {
    expect(checkSetup(rz('test', {}), false).problems).toEqual(['RAZORPAY_KEY_ID is not set.', 'RAZORPAY_KEY_SECRET is not set.']);
    expect(checkSetup(rz('test', { keyId: 'rzp_test_A1', keySecret: 's'.repeat(10) }), false)).toMatchObject({ ready: true, warnings: [expect.stringContaining('RAZORPAY_WEBHOOK_SECRET')] });
    expect(checkSetup(rz('live', { keyId: 'rzp_test_A1', keySecret: 's'.repeat(10), webhookSecret: 'w'.repeat(10) }), true).problems).toEqual([expect.stringContaining('is a test key but PAYMENT_MODE is live')]);
    expect(checkSetup(rz('test', { keyId: 'rzp_live_A1', keySecret: 's'.repeat(10) }), true).problems[0]).toContain('is a live key but PAYMENT_MODE is test');
    expect(checkSetup(rz('live', { keyId: 'rzp_live_A1', keySecret: 's'.repeat(10) }), true)).toMatchObject({ ready: false, problems: [expect.stringContaining('Live mode needs RAZORPAY_WEBHOOK_SECRET')] });
    expect(checkSetup(rz('live', { keyId: 'rzp_live_A1', keySecret: 's'.repeat(10), webhookSecret: 'w'.repeat(10) }), true)).toMatchObject({ ready: true, problems: [], warnings: [] });
    expect(checkSetup({ ...base, provider: 'none' }, true)).toMatchObject({ ready: false, problems: [] });
  });
  it('shows admins the setup without any secret', async () => {
    const r = await admin.get('/payments/settings');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ provider: 'mock', mode: 'test', ready: true, providers: [{ name: 'mock', selected: true }, { name: 'razorpay', selected: false, keySecretSet: true, webhookSecretSet: true }] });
    expect(r.body.providers[1].keyId).toBe('rzp_test_…y123');
    for (const secret of [KEY_SECRET, HOOK_SECRET, KEY_ID]) expect(JSON.stringify(r.body)).not.toContain(secret);
    expect((await maker.get('/payments/settings')).status).toBe(403);
  });
});

describe('mock payments', () => {
  it('starts one pending payment for an accepted proposal, linked to its customer and proposal, for its own installation only', async () => {
    const t = await ticketFrom(acme, 'M-1', 'u-m1');
    const p = await proposal(admin, { customerId: t.customerId, ticketId: t.id, estimatedPrice: 2400.75 });
    await setStatus(p.id, 'SENT');
    expect((await order(acme, { proposalId: p.id })).body.error.code).toBe('PROPOSAL_NOT_ACCEPTED');
    await accept(acme, p, 'M-1', 'u-m1');
    expect((await order(globex, { proposalId: p.id })).status).toBe(404);
    expect((await order(acme, { proposalId: p.id, requesterId: 'someone-else' })).status).toBe(403);
    const [a, b] = await Promise.all([order(acme, { proposalId: p.id, ticketId: 'M-1', requesterId: 'u-m1' }), order(acme, { proposalId: p.id })]);
    expect(a.body.orderId).toBe(b.body.orderId);
    expect(a.body).toMatchObject({ provider: 'mock', mode: 'test', keyId: MOCK_PUBLIC_KEY, status: 'PENDING', amount: '2400.75', amountMinor: 240075, currency: 'INR' });
    expect(a.body.orderId).toMatch(/^order_Mock/);
    const pay = await paymentOf(p.id);
    expect(pay).toMatchObject({ provider: 'MOCK', mode: 'test', status: 'PENDING', installationId: acme.id, proposalId: p.id });
    expect((await prisma.proposal.findUniqueOrThrow({ where: { id: p.id } })).customerId).toBe(t.customerId);
    expect(await prisma.payment.count({ where: { proposalId: p.id } })).toBe(1);
    expect((await payStatus(acme, { proposalId: p.id })).body.payment).toMatchObject({ orderId: a.body.orderId, status: 'PENDING' });
    expect((await payStatus(globex, { proposalId: p.id })).status).toBe(404);
  });

  it('pays through the simulated checkout: the signed result is verified, recorded once, synced, and the proposal is not delivered', async () => {
    const p = await accepted(acme, 'M-2', 'u-m2');
    const o = (await order(acme, { proposalId: p.id })).body;
    const sim = await mockPay(acme, { proposalId: p.id, orderId: o.orderId, outcome: 'success' });
    expect(sim.status, sim.text).toBe(200);
    const result = sim.body.result as { orderId: string; paymentId: string; signature: string };
    // The simulated checkout records nothing by itself; only verification does.
    expect((await paymentOf(p.id)).status).toBe('PENDING');
    // A tampered result is refused.
    expect((await verify(acme, { proposalId: p.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: 'a'.repeat(64) })).body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');
    expect((await verify(acme, { proposalId: p.id, orderId: o.orderId, providerPaymentId: 'pay_MockOther', signature: result.signature })).body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');
    const ok = await verify(acme, { proposalId: p.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: result.signature });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body).toMatchObject({ status: 'SUCCESSFUL', provider: 'mock', providerPaymentId: result.paymentId });
    // Sent again (a double click, a retry): still one payment, one entry.
    expect((await verify(acme, { proposalId: p.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: result.signature })).body.status).toBe('SUCCESSFUL');
    expect(await prisma.activity.count({ where: { proposalId: p.id, type: 'PAYMENT_RECEIVED' } })).toBe(1);
    expect(await prisma.payment.count({ where: { proposalId: p.id } })).toBe(1);
    // Paying does not move the proposal on, and nothing pays it twice.
    expect((await prisma.proposal.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('ACCEPTED');
    expect((await order(acme, { proposalId: p.id })).body.error.code).toBe('ALREADY_PAID');
    expect((await mockPay(acme, { proposalId: p.id, orderId: o.orderId, outcome: 'success' })).body.error.code).toBe('PAYMENT_NOT_PENDING');
    await deliver();
    const synced = ofType('proposal.payment.updated');
    expect(synced.map((g) => g.body.data.payment.status)).toEqual(['PENDING', 'SUCCESSFUL']);
    expect(synced.at(-1)!.body.data).toMatchObject({ proposalId: p.id, externalTicketId: 'M-2', payment: { provider: 'mock', mode: 'test', paymentId: result.paymentId } });
    const deliveries = await prisma.webhookDelivery.findMany({ where: { event: { proposalId: p.id, type: 'proposal.payment.updated' } }, select: { installationId: true } });
    expect(new Set(deliveries.map((d) => d.installationId))).toEqual(new Set([acme.id]));
    expect(JSON.stringify(synced)).not.toContain('SECRET-COST');
    expect((await admin.get('/payments?provider=mock')).body.items.find((x: { orderId: string }) => x.orderId === o.orderId)).toMatchObject({ status: 'SUCCESSFUL', provider: 'mock', mode: 'test', proposal: { number: p.number } });
  });

  it('records a simulated failure, then pays on retry with the same order', async () => {
    const p = await accepted(acme, 'M-3', 'u-m3');
    const o = (await order(acme, { proposalId: p.id })).body;
    const failed = await mockPay(acme, { proposalId: p.id, orderId: o.orderId, outcome: 'failure' });
    expect(failed.body).toMatchObject({ outcome: 'failure', payment: { status: 'FAILED' } });
    expect((await paymentOf(p.id)).failureReason).toContain('simulated failure');
    const retry = (await order(acme, { proposalId: p.id })).body;
    expect(retry).toMatchObject({ orderId: o.orderId, status: 'PENDING' });
    const { result } = (await mockPay(acme, { proposalId: p.id, orderId: o.orderId, outcome: 'success' })).body;
    expect((await verify(acme, { proposalId: p.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: result.signature })).body.status).toBe('SUCCESSFUL');
    expect(await prisma.payment.count({ where: { proposalId: p.id } })).toBe(1);
    await deliver();
    expect(ofType('proposal.payment.updated').map((g) => g.body.data.payment.status)).toEqual(['PENDING', 'FAILED', 'PENDING', 'SUCCESSFUL']);
  });

  it('applies each mock webhook once and refuses unsigned ones', async () => {
    const p = await accepted(acme, 'M-4', 'u-m4');
    const o = (await order(acme, { proposalId: p.id })).body;
    const news = { kind: 'captured' as const, orderId: o.orderId, paymentId: 'pay_MockHook1', amountMinor: 150000, currency: 'INR' };
    const w = mockWebhook('payment.captured', news, 'evt_MockSame');
    expect(await handleProviderWebhook('mock', w.raw, w.header)).toBe('recorded');
    expect(await handleProviderWebhook('mock', w.raw, w.header)).toBe('duplicate');
    const again = mockWebhook('payment.captured', news);
    expect(await handleProviderWebhook('mock', again.raw, again.header)).toBe('already_recorded');
    // Over HTTP: concurrent repeats of one event are applied once; a forged signature is refused.
    const raw = mockWebhook('payment.captured', news, 'evt_MockHttp');
    const post = (sig?: string) => request(app).post('/api/webhooks/payments/mock').set({ 'content-type': 'application/json', 'x-mock-event-id': 'evt_MockHttp', 'x-mock-signature': sig ?? raw.header('x-mock-signature')! }).send(raw.raw.toString());
    expect((await post('0'.repeat(64))).status).toBe(400);
    const outcomes = (await Promise.all([post(), post(), post()])).map((r) => r.body.outcome).sort();
    expect(outcomes).toEqual(['already_recorded', 'duplicate', 'duplicate']);
    expect(await prisma.activity.count({ where: { proposalId: p.id, type: 'PAYMENT_RECEIVED' } })).toBe(1);
    // Under Razorpay's address a mock event means nothing.
    expect((await request(app).post('/api/webhooks/razorpay').set({ 'content-type': 'application/json', 'x-razorpay-event-id': 'e', 'x-razorpay-signature': 'x' }).send('{}')).status).toBe(503);
  });

  it('refunds a mock payment (admins only), synced as Refunded', async () => {
    const p = await accepted(acme, 'M-5', 'u-m5');
    const o = (await order(acme, { proposalId: p.id })).body;
    const pending = await paymentOf(p.id);
    expect((await admin.post(`/payments/${pending.id}/simulate-refund`, {})).body.error.code).toBe('PAYMENT_NOT_PAID');
    const { result } = (await mockPay(acme, { proposalId: p.id, orderId: o.orderId, outcome: 'success' })).body;
    await verify(acme, { proposalId: p.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: result.signature });
    expect((await maker.post(`/payments/${pending.id}/simulate-refund`, {})).status).toBe(403);
    expect((await admin.post(`/payments/${pending.id}/simulate-refund`, {})).body.outcome).toBe('recorded');
    expect(await paymentOf(p.id)).toMatchObject({ status: 'REFUNDED' });
    expect((await paymentOf(p.id)).refundedAmount.toFixed(2)).toBe('1500.00');
    expect((await admin.post(`/payments/${pending.id}/simulate-refund`, {})).body.error.code).toBe('PAYMENT_NOT_PAID');
    expect((await order(acme, { proposalId: p.id })).body.error.code).toBe('ALREADY_PAID');
    await deliver();
    expect(ofType('proposal.payment.updated').at(-1)!.body.data.payment).toMatchObject({ status: 'REFUNDED', refundedAmount: '1500.00' });
  });

  it('dashboard: proposal status and payment status are counted separately, from the records', async () => {
    const dash = async () => (await admin.get('/dashboard')).body.proposals as { total: number; sent: number; paid: number; unpaid: number };
    const listed = async (payment: string, id: string) => (await admin.get(`/proposals?payment=${payment}&pageSize=100`)).body.items.some((x: { id: string }) => x.id === id);
    const b = await dash();
    const t = await ticketFrom(acme, 'D-1', 'u-d1');
    const p = await proposal(admin, { customerId: t.customerId, ticketId: t.id, estimatedPrice: 800 });
    expect(await dash()).toEqual({ ...b, total: b.total + 1, fees: expect.anything() });
    // Sent is not paid, and not yet payable.
    await setStatus(p.id, 'SENT');
    expect(await dash()).toMatchObject({ total: b.total + 1, sent: b.sent + 1, paid: b.paid, unpaid: b.unpaid });
    await accept(acme, p, 'D-1', 'u-d1');
    expect(await dash()).toMatchObject({ sent: b.sent, paid: b.paid, unpaid: b.unpaid + 1 });
    // A pending, then failed, payment stays unpaid.
    const o = (await order(acme, { proposalId: p.id })).body;
    await mockPay(acme, { proposalId: p.id, orderId: o.orderId, outcome: 'failure' });
    expect(await dash()).toMatchObject({ paid: b.paid, unpaid: b.unpaid + 1 });
    expect([await listed('unpaid', p.id), await listed('paid', p.id)]).toEqual([true, false]);
    // Paid only once verified.
    await order(acme, { proposalId: p.id });
    const { result } = (await mockPay(acme, { proposalId: p.id, orderId: o.orderId, outcome: 'success' })).body;
    await verify(acme, { proposalId: p.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: result.signature });
    expect(await dash()).toMatchObject({ paid: b.paid + 1, unpaid: b.unpaid });
    expect([await listed('unpaid', p.id), await listed('paid', p.id)]).toEqual([false, true]);
    // Refunded: neither paid nor waiting to be paid.
    await admin.post(`/payments/${(await paymentOf(p.id)).id}/simulate-refund`, {});
    expect(await dash()).toMatchObject({ total: b.total + 1, sent: b.sent, paid: b.paid, unpaid: b.unpaid });
  });

  it('cannot be used to change a payment it does not own, or outside mock mode', async () => {
    const p = await accepted(acme, 'M-6', 'u-m6');
    const q = await accepted(acme, 'M-7', 'u-m7');
    const o = (await order(acme, { proposalId: p.id })).body;
    // Another company's installation; another proposal's order.
    expect((await mockPay(globex, { proposalId: p.id, orderId: o.orderId, outcome: 'success' })).status).toBe(404);
    expect((await mockPay(acme, { proposalId: q.id, orderId: o.orderId, outcome: 'success' })).body.error.code).toBe('PAYMENT_NOT_FOUND');
    const { result } = (await mockPay(acme, { proposalId: p.id, orderId: o.orderId, outcome: 'success' })).body;
    expect((await verify(acme, { proposalId: q.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: result.signature })).body.error.code).toBe('PAYMENT_NOT_FOUND');
    // Staff actions never set a payment's status.
    expect((await setStatus(p.id, 'IN_PROGRESS')).status).toBe(200);
    expect((await paymentOf(p.id)).status).toBe('PENDING');
    // Switching to Razorpay: the mock is off, its results are no longer accepted, and a new order replaces the old one.
    Object.assign(config.payments, { provider: 'razorpay' });
    try {
      expect((await mockPay(acme, { proposalId: p.id, orderId: o.orderId, outcome: 'success' })).body.error.code).toBe('MOCK_PAYMENTS_OFF');
      expect((await verify(acme, { proposalId: p.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: result.signature })).body.error.code).toBe('PAYMENT_PROVIDER_CHANGED');
      const w = mockWebhook('payment.captured', { kind: 'captured', orderId: o.orderId, paymentId: result.paymentId, amountMinor: 150000, currency: 'INR' });
      expect((await request(app).post('/api/webhooks/payments/mock').set({ 'content-type': 'application/json', 'x-mock-event-id': w.header('x-mock-event-id')!, 'x-mock-signature': w.header('x-mock-signature')! }).send(w.raw.toString())).status).toBe(503);
      const next = (await order(acme, { proposalId: p.id })).body;
      expect(next).toMatchObject({ provider: 'razorpay', keyId: KEY_ID });
      expect(await prisma.payment.findUniqueOrThrow({ where: { orderId: o.orderId } })).toMatchObject({ status: 'FAILED', failureReason: 'Replaced: the payment settings changed' });
    } finally {
      Object.assign(config.payments, { provider: 'mock' });
    }
  });
});

describe('Razorpay payments (same workflow)', () => {
  beforeAll(() => { Object.assign(config.payments, { provider: 'razorpay', mode: 'test' }); });
  afterAll(() => { Object.assign(config.payments, { provider: 'mock', mode: 'test' }); });

  it('makes one order for an accepted proposal, at its own amount, only for the customer\'s installation', async () => {
    const t = await ticketFrom(acme, 'P-1', 'u-p1');
    const p = await proposal(admin, { customerId: t.customerId, ticketId: t.id, estimatedPrice: 1500.5 });
    await setStatus(p.id, 'SENT');
    expect((await order(acme, { proposalId: p.id })).body.error.code).toBe('PROPOSAL_NOT_ACCEPTED');
    await accept(acme, p, 'P-1', 'u-p1');
    // Another company's key, or another person, cannot pay it.
    expect((await order(globex, { proposalId: p.id })).status).toBe(404);
    expect((await order(acme, { proposalId: p.id, requesterId: 'someone-else' })).status).toBe(403);
    const before = orderCalls;
    // Two clicks at once: one order.
    const [a, b] = await Promise.all([order(acme, { proposalId: p.id, ticketId: 'P-1', requesterId: 'u-p1' }), order(acme, { proposalId: p.id })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.orderId).toBe(b.body.orderId);
    expect(orderCalls - before).toBe(1);
    expect(a.body).toMatchObject({ provider: 'razorpay', mode: 'test', keyId: KEY_ID, amount: '1500.50', amountMinor: 150050, currency: 'INR', status: 'PENDING' });
    // Nothing secret goes to SocialSell.
    expect(JSON.stringify(a.body)).not.toContain(KEY_SECRET);
    expect(orders.get(a.body.orderId)).toMatchObject({ amount: 150050, currency: 'INR', receipt: p.number });
    expect(await prisma.payment.count({ where: { proposalId: p.id } })).toBe(1);
    await deliver();
    expect(ofType('proposal.payment.updated').at(-1)!.body.data).toMatchObject({ proposalId: p.id, payment: { status: 'PENDING', amount: '1500.50', currency: 'INR', orderId: a.body.orderId } });
  });

  it('records a payment only when the checkout signature is valid and Razorpay confirms the amount', async () => {
    const p = await accepted(acme, 'P-2', 'u-p2');
    const o = (await order(acme, { proposalId: p.id })).body;
    payments.set('pay_Good1', { id: 'pay_Good1', order_id: o.orderId, amount: 150000, currency: 'INR', status: 'authorized' });
    // A forged result (signed with the wrong secret) is refused and records nothing.
    expect((await verify(acme, { proposalId: p.id, ...checkoutResult(o.orderId, 'pay_Good1', 'wrong-secret') })).body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');
    expect((await prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } })).status).toBe('PENDING');
    // The genuine one: captured at Razorpay, then recorded once.
    const ok = await verify(acme, { proposalId: p.id, ...checkoutResult(o.orderId, 'pay_Good1') });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.status).toBe('SUCCESSFUL');
    expect(payments.get('pay_Good1')!.status).toBe('captured');
    expect((await verify(acme, { proposalId: p.id, ...checkoutResult(o.orderId, 'pay_Good1') })).body.status).toBe('SUCCESSFUL');
    const pay = await prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } });
    expect(pay).toMatchObject({ status: 'SUCCESSFUL', providerPaymentId: 'pay_Good1', orderId: o.orderId, currency: 'INR' });
    expect(pay.amount.toFixed(2)).toBe('1500.00');
    expect(await prisma.activity.count({ where: { proposalId: p.id, type: 'PAYMENT_RECEIVED' } })).toBe(1);
    // Paid: no new order, no deletion, no going back to draft; the amount is untouched.
    expect((await order(acme, { proposalId: p.id })).body.error.code).toBe('ALREADY_PAID');
    expect((await del(admin, p.id)).body.error.code).toBe('PROPOSAL_PAID');
    expect((await setStatus(p.id, 'IN_PROGRESS')).status).toBe(200);
    expect((await prisma.proposal.findUniqueOrThrow({ where: { id: p.id } })).estimatedPrice!.toFixed(2)).toBe('1500.00');
    await deliver();
    expect(ofType('proposal.payment.updated').at(-1)!.body.data.payment).toMatchObject({ status: 'SUCCESSFUL', paymentId: 'pay_Good1' });
    // Staff see it in the payment history.
    expect((await admin.get('/payments')).body.items.find((x: { orderId: string }) => x.orderId === o.orderId)).toMatchObject({ status: 'SUCCESSFUL', paymentId: 'pay_Good1', proposal: { number: p.number } });
    expect((await maker.get('/payments')).status).toBe(403);
  });

  it('gives each order its own receipt, as Razorpay requires', async () => {
    const p = await accepted(acme, 'P-R', 'u-pr', 900);
    const first = (await order(acme, { proposalId: p.id })).body;
    expect(orders.get(first.orderId)!.receipt).toBe(p.number);
    // The amount changed (not possible through the app once accepted; set directly): a new order, a new receipt.
    await prisma.proposal.update({ where: { id: p.id }, data: { estimatedPrice: 950 } });
    const second = (await order(acme, { proposalId: p.id })).body;
    expect(second.orderId).not.toBe(first.orderId);
    expect(orders.get(second.orderId)).toMatchObject({ amount: 95000, receipt: `${p.number}-2` });
    expect(orders.get(second.orderId)).not.toHaveProperty('payment_capture');
  });

  it('never records a payment for a different amount', async () => {
    const p = await accepted(acme, 'P-3', 'u-p3');
    const o = (await order(acme, { proposalId: p.id })).body;
    payments.set('pay_Short1', { id: 'pay_Short1', order_id: o.orderId, amount: 100, currency: 'INR', status: 'captured' });
    expect((await verify(acme, { proposalId: p.id, ...checkoutResult(o.orderId, 'pay_Short1') })).body.status).toBe('PENDING');
    expect((await prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } })).failureReason).toContain('different amount');
    const told = await prisma.notification.findMany({ where: { type: 'PAYMENT_MISMATCH', proposalId: p.id } });
    expect(told).toHaveLength(1); // the Admin, once
    expect(told[0]!.body).toContain('not recorded as paid');
  });

  it('applies verified webhooks once each: capture, failure and refund', async () => {
    const p = await accepted(acme, 'P-4', 'u-p4', 999);
    const o = (await order(acme, { proposalId: p.id })).body;
    // An unsigned or wrongly signed webhook is refused.
    expect((await webhook('payment.captured', { id: 'pay_W1', order_id: o.orderId, amount: 99900, currency: 'INR', status: 'captured' }, 'evt_bad', 'not-the-secret')).status).toBe(400);
    // A failed attempt, then a retry on the same order.
    expect((await webhook('payment.failed', { id: 'pay_F1', order_id: o.orderId, amount: 99900, currency: 'INR', status: 'failed', error_description: 'Card declined' })).body.outcome).toBe('recorded');
    expect((await prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } })).status).toBe('FAILED');
    const retry = (await order(acme, { proposalId: p.id })).body;
    expect(retry.orderId).toBe(o.orderId);
    expect(retry.status).toBe('PENDING');
    // Captured; the same event again is a duplicate, and order.paid for the same payment changes nothing.
    const captured = { id: 'pay_W1', order_id: o.orderId, amount: 99900, currency: 'INR', status: 'captured' };
    expect((await webhook('payment.captured', captured, 'evt_cap_1')).body.outcome).toBe('recorded');
    expect((await webhook('payment.captured', captured, 'evt_cap_1')).body.outcome).toBe('duplicate');
    expect((await webhook('order.paid', captured, 'evt_paid_1')).body.outcome).toBe('already_recorded');
    expect(await prisma.activity.count({ where: { proposalId: p.id, type: 'PAYMENT_RECEIVED' } })).toBe(1);
    // A refund, read back from Razorpay.
    payments.set('pay_W1', { ...captured, status: 'refunded', amount_refunded: 99900 });
    expect((await webhook('refund.processed', captured, 'evt_ref_1', HOOK_SECRET, { refund: { entity: { payment_id: 'pay_W1', amount: 99900 } } })).body.outcome).toBe('recorded');
    expect(await prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } })).toMatchObject({ status: 'REFUNDED' });
    expect(await prisma.paymentWebhookEvent.count({ where: { id: { startsWith: 'razorpay:' } } })).toBe(4);
    // Unknown orders are acknowledged and ignored.
    expect((await webhook('payment.captured', { id: 'pay_X', order_id: 'order_Unknown', amount: 1, currency: 'INR', status: 'captured' })).body.outcome).toBe('unknown_payment');
    await deliver();
    expect(ofType('proposal.payment.updated').map((g) => g.body.data.payment.status)).toEqual(['PENDING', 'FAILED', 'PENDING', 'SUCCESSFUL', 'REFUNDED']);
  });

  it('stops offering a cancelled or deleted proposal for payment, but still records a late capture', async () => {
    const p = await accepted(acme, 'P-5', 'u-p5');
    const o = (await order(acme, { proposalId: p.id })).body;
    expect((await setStatus(p.id, 'CANCELLED')).status).toBe(200);
    expect((await prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } })).status).toBe('FAILED');
    expect((await order(acme, { proposalId: p.id })).body.error.code).toBe('PROPOSAL_NOT_ACCEPTED');
    // The customer had already paid in the open checkout: the money is recorded, not lost.
    expect((await webhook('payment.captured', { id: 'pay_Late1', order_id: o.orderId, amount: 150000, currency: 'INR', status: 'captured' })).body.outcome).toBe('recorded');
    expect((await prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } })).status).toBe('SUCCESSFUL');
    // ...and marked for an Admin to refund or settle, since the proposal was cancelled.
    expect((await prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } })).failureReason).toMatch(/^Needs review: the proposal is cancelled now/);
    // SocialSell was told the open checkout closed when the proposal was cancelled.
    await deliver();
    expect(ofType('proposal.payment.updated').filter((g) => g.body.data.proposalId === p.id).map((g) => g.body.data.payment.status)).toEqual(['PENDING', 'FAILED', 'SUCCESSFUL']);

    const q = await accepted(acme, 'P-6', 'u-p6');
    await order(acme, { proposalId: q.id });
    expect((await del(admin, q.id)).status).toBe(200); // a pending payment does not block deletion...
    expect((await prisma.payment.findFirstOrThrow({ where: { proposalId: q.id } })).failureReason).toBe('The proposal was deleted');
    expect((await order(acme, { proposalId: q.id })).body.error.code).toBe('PROPOSAL_DELETED'); // ...but it can no longer be paid
  });

  it('flags a late capture on a replaced order when the proposal was already paid, and tells SocialSell the old order closed', async () => {
    const p = await accepted(acme, 'P-8', 'u-p8', 1000);
    const first = (await order(acme, { proposalId: p.id })).body;
    // The price changes while the first checkout is open: a new order replaces it.
    await prisma.proposal.update({ where: { id: p.id }, data: { estimatedPrice: 1200 } });
    const second = (await order(acme, { proposalId: p.id })).body;
    expect(second.orderId).not.toBe(first.orderId);
    expect((await prisma.payment.findUniqueOrThrow({ where: { orderId: first.orderId } })).failureReason).toMatch(/^Replaced/);
    await deliver();
    expect(ofType('proposal.payment.updated').filter((g) => g.body.data.payment.orderId === first.orderId).map((g) => g.body.data.payment.status)).toEqual(['PENDING', 'FAILED']);
    // The new order is paid: a normal payment.
    expect((await webhook('payment.captured', { id: 'pay_New8', order_id: second.orderId, amount: 120000, currency: 'INR', status: 'captured' })).body.outcome).toBe('recorded');
    expect((await prisma.payment.findUniqueOrThrow({ where: { orderId: second.orderId } })).failureReason).toBe('');
    // Then the old checkout completes too: the money is recorded, marked as a second payment to refund.
    expect((await webhook('payment.captured', { id: 'pay_Old8', order_id: first.orderId, amount: 100000, currency: 'INR', status: 'captured' })).body.outcome).toBe('recorded');
    const late = await prisma.payment.findUniqueOrThrow({ where: { orderId: first.orderId } });
    expect(late.status).toBe('SUCCESSFUL');
    expect(late.failureReason).toBe(`Needs review: it was already paid by order ${second.orderId}; refund one of the two payments.`);
    const notice = await prisma.notification.findFirstOrThrow({ where: { proposalId: p.id, title: 'Payment received: needs review' } });
    expect(notice.body).toContain('refund one of the two payments');
  });

  it('flags a late capture after the price changed, with nothing else paid', async () => {
    const p = await accepted(acme, 'P-9', 'u-p9', 1000);
    const o = (await order(acme, { proposalId: p.id })).body;
    await prisma.proposal.update({ where: { id: p.id }, data: { estimatedPrice: 1100 } });
    expect((await webhook('payment.captured', { id: 'pay_Price9', order_id: o.orderId, amount: 100000, currency: 'INR', status: 'captured' })).body.outcome).toBe('recorded');
    expect((await paymentOf(p.id)).failureReason).toBe('Needs review: the amount is now INR 1100.00, not INR 1000.00; refund or settle the difference.');
  });

  it('treats the same signed body under a new event ID as a replay', async () => {
    const p = await accepted(acme, 'P-10', 'u-p10', 500);
    const o = (await order(acme, { proposalId: p.id })).body;
    const failed = { id: 'pay_Fail10', order_id: o.orderId, amount: 50000, currency: 'INR', status: 'failed', error_description: 'Card declined' };
    expect((await webhook('payment.failed', failed, 'evt_r10_a')).body.outcome).toBe('recorded');
    // The customer retries on the same order...
    await order(acme, { proposalId: p.id });
    expect((await paymentOf(p.id)).status).toBe('PENDING');
    // ...and an old failure replayed with a new event ID changes nothing.
    expect((await webhook('payment.failed', failed, 'evt_r10_b')).body.outcome).toBe('duplicate');
    expect((await paymentOf(p.id)).status).toBe('PENDING');
    expect(await prisma.paymentWebhookEvent.findUnique({ where: { id: 'razorpay:evt_r10_b' } })).toBeNull(); // refused before anything is stored
  });

  it('records a refund that arrives before its payment, together with the payment', async () => {
    const p = await accepted(acme, 'P-12', 'u-p12', 400);
    const o = (await order(acme, { proposalId: p.id })).body;
    const pay = { id: 'pay_Early', order_id: o.orderId, amount: 40000, currency: 'INR', status: 'captured' };
    const refund = (id: string, ev: string) => webhook('refund.processed', { id }, ev, HOOK_SECRET, { refund: { entity: { id: ev, payment_id: id } } });
    // Part of it first, then the rest; the payment's own news comes last and changes nothing.
    payments.set('pay_Early', { ...pay, amount_refunded: 15000 });
    expect((await refund('pay_Early', 'evt_early_1')).body.outcome).toBe('recorded');
    expect(await paymentOf(p.id)).toMatchObject({ status: 'SUCCESSFUL', providerPaymentId: 'pay_Early', paidAt: expect.any(Date) });
    expect((await paymentOf(p.id)).refundedAmount.toFixed(2)).toBe('150.00');
    payments.set('pay_Early', { ...pay, status: 'refunded', amount_refunded: 40000 });
    expect((await refund('pay_Early', 'evt_early_2')).body.outcome).toBe('recorded');
    expect((await webhook('payment.captured', pay, 'evt_early_3')).body.outcome).toBe('already_recorded');
    expect(await paymentOf(p.id)).toMatchObject({ status: 'REFUNDED', refundedAt: expect.any(Date) });
    expect(await prisma.payment.count({ where: { proposalId: p.id } })).toBe(1);
    expect(await prisma.activity.count({ where: { proposalId: p.id, type: 'PAYMENT_RECEIVED' } })).toBe(1);
    await deliver();
    expect(ofType('proposal.payment.updated').map((g) => g.body.data.payment.status)).toEqual(['PENDING', 'SUCCESSFUL', 'SUCCESSFUL', 'REFUNDED']);
  });

  it('never applies such a refund to another payment, another amount or an order CareBridge did not make', async () => {
    const p = await accepted(acme, 'P-13', 'u-p13', 400);
    const o = (await order(acme, { proposalId: p.id })).body;
    const refund = (id: string) => webhook('refund.processed', { id }, undefined, HOOK_SECRET, { refund: { entity: { payment_id: id } } });
    payments.set('pay_Wrong', { id: 'pay_Wrong', order_id: o.orderId, amount: 39900, currency: 'INR', status: 'refunded', amount_refunded: 39900 });
    expect((await refund('pay_Wrong')).body.outcome).toBe('amount_mismatch');
    expect((await paymentOf(p.id)).refundedAmount.toFixed(2)).toBe('0.00');
    // The order is paid by one payment; a refund of a second payment on the same order is not this one's.
    expect((await webhook('payment.captured', { id: 'pay_Main', order_id: o.orderId, amount: 40000, currency: 'INR', status: 'captured' })).body.outcome).toBe('recorded');
    payments.set('pay_Second', { id: 'pay_Second', order_id: o.orderId, amount: 40000, currency: 'INR', status: 'refunded', amount_refunded: 40000 });
    expect((await refund('pay_Second')).body.outcome).toBe('already_recorded');
    expect(await paymentOf(p.id)).toMatchObject({ status: 'SUCCESSFUL', providerPaymentId: 'pay_Main' });
    expect((await paymentOf(p.id)).refundedAmount.toFixed(2)).toBe('0.00');
    payments.set('pay_Alien', { id: 'pay_Alien', order_id: 'order_Alien', amount: 100, currency: 'INR', status: 'refunded', amount_refunded: 100 });
    expect((await refund('pay_Alien')).body.outcome).toBe('unknown_payment');
  });

  it('a checkout result read back after a refund records the payment and the refund', async () => {
    const p = await accepted(acme, 'P-14', 'u-p14', 400);
    const o = (await order(acme, { proposalId: p.id })).body;
    payments.set('pay_Back', { id: 'pay_Back', order_id: o.orderId, amount: 40000, currency: 'INR', status: 'refunded', amount_refunded: 40000 });
    expect((await verify(acme, { proposalId: p.id, ...checkoutResult(o.orderId, 'pay_Back') })).status).toBe(200);
    expect(await paymentOf(p.id)).toMatchObject({ status: 'REFUNDED', providerPaymentId: 'pay_Back', paidAt: expect.any(Date) });
  });

  it('refuses everything when Razorpay is not configured', async () => {
    const p = await accepted(acme, 'P-7', 'u-p7');
    const saved = { ...config.payments.razorpay };
    Object.assign(config.payments.razorpay, { keySecret: null, webhookSecret: null });
    try {
      expect((await order(acme, { proposalId: p.id })).body.error.code).toBe('PAYMENTS_NOT_CONFIGURED');
      expect((await webhook('payment.captured', { id: 'pay_N', order_id: 'order_N', amount: 1, currency: 'INR', status: 'captured' })).status).toBe(503);
      expect((await admin.get(`/proposals/${p.id}`)).body.paymentsEnabled).toBe(false);
    } finally {
      Object.assign(config.payments.razorpay, saved);
    }
  });
});
