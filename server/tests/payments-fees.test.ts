// Ticket fees (fixed-price support) and the parts of the payment system they share with proposals: the fee list,
// applying and cancelling fees, paying them (mock and Razorpay, through the same signed calls SocialSell makes),
// Razorpay Checkout options, the payment method, refunds through the provider, and payment history. SocialSell is
// played by local receivers (one per installation, so a misrouted event shows); Razorpay by a local mock of its API.
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { REQUEST_MODULE } from '@sscc/shared';
import { config } from '../src/config.ts';
import { sign } from '../src/lib/crypto.ts';
import { deliverPending } from '../src/integration/worker.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeUser, prisma, reset, signIn } from './helpers.ts';

interface Creds { id: string; keyId: string; key: string; signingSecret: string }
interface Got { path: string; body: { id: string; type: string; data: Record<string, any> } }

const KEY_ID = 'rzp_test_FeeKey123', KEY_SECRET = 'fee-razorpay-key-secret', HOOK_SECRET = 'fee-razorpay-webhook-secret';
let admin: Client, maker: Client, other: Client;
let makerId = '';
let acme: Creds, globex: Creds;
let got: Got[] = [];
let ss: http.Server, ssBase = '';
let rz: http.Server;
const orders = new Map<string, { amount: number; currency: string; receipt: string; notes?: Record<string, string> }>();
const payments = new Map<string, { id: string; order_id: string; amount: number; currency: string; status: string; amount_refunded?: number; method?: string; bank?: string | null }>();
const refunds: { paymentId: string; amount: number }[] = [];
let orderCalls = 0, n = 0;
/** How the fake Razorpay answers a refund: ok, refuse (400), lost (refunds, then drops the connection), drop (drops it without refunding), pending. */
let refundMode: 'ok' | 'refuse' | 'lost' | 'drop' | 'pending' = 'ok', refundDelay = 0;
let fixedFee = '', smallFee = '';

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
const send = (c: Creds, type: string, data: object) => signed(c, '/socialsell', JSON.stringify({ id: `evt-fee-${++n}`, type, data }));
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
const ofType = (type: string) => got.filter((g) => g.body.type === type);
const applyFee = (by: Client, ticketId: string, supportFeeId = fixedFee) => by.post(`/tickets/${ticketId}/fees`, { supportFeeId });
/** A SocialSell ticket with a fee applied by Max (assigned to him). */
async function feeOn(c: Creds, ticketId: string, requester: string, supportFeeId = fixedFee) {
  const t = await ticketFrom(c, ticketId, requester);
  await prisma.ticket.update({ where: { id: t.id }, data: { assigneeId: makerId } });
  const r = await applyFee(maker, t.id, supportFeeId);
  expect(r.status, r.text).toBe(201);
  return { ticket: t, fee: r.body as { id: string; number: string } };
}
const checkoutResult = (orderId: string, paymentId: string, secret = KEY_SECRET) => ({ orderId, providerPaymentId: paymentId, signature: createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex') });
function webhook(event: string, entity: object, id = `evt_${++n}`, extra: object = {}) {
  const body = JSON.stringify({ entity: 'event', event, payload: { payment: { entity }, ...extra } });
  return request(app).post('/api/webhooks/razorpay').set({ 'content-type': 'application/json', 'x-razorpay-event-id': id, 'x-razorpay-signature': createHmac('sha256', HOOK_SECRET).update(body).digest('hex') }).send(body);
}
const paymentOf = (ticketFeeId: string) => prisma.payment.findFirstOrThrow({ where: { ticketFeeId }, orderBy: { createdAt: 'desc' } });
async function payWithMock(c: Creds, feeId: string, extra: object = {}) {
  const o = (await order(c, { feeId })).body;
  const { result } = (await mockPay(c, { feeId, orderId: o.orderId, outcome: 'success', ...extra })).body;
  const v = await verify(c, { feeId, orderId: o.orderId, providerPaymentId: result.paymentId, signature: result.signature });
  expect(v.status, v.text).toBe(200);
  return v.body;
}

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  const m = await makeUser('Max Maker', R.manager.id), o = await makeUser('Omar Other', R.manager.id);
  makerId = m.id;
  [maker, other] = await Promise.all([signIn(m), signIn(o)]);

  ss = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { raw += c; });
    req.on('end', () => { got.push({ path: req.url ?? '', body: JSON.parse(raw) as Got['body'] }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"received":true}'); });
  });
  await new Promise<void>((ok) => ss.listen(0, '127.0.0.1', ok));
  ssBase = `http://127.0.0.1:${(ss.address() as AddressInfo).port}`;

  rz = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { raw += c; });
    req.on('end', () => {
      const reply = (code: number, body: object) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.headers.authorization !== `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64')}`) return reply(401, { error: { description: 'Authentication failed' } });
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/v1/orders') {
        const b = JSON.parse(raw) as { amount: number; currency: string; receipt: string; notes?: Record<string, string> };
        const id = `order_Fee${++orderCalls}`;
        orders.set(id, b);
        return reply(200, { id, entity: 'order', amount: b.amount, currency: b.currency, receipt: b.receipt, status: 'created' });
      }
      const m = /^\/v1\/payments\/([^/]+)(\/capture|\/refund)?$/.exec(url);
      const p = m && payments.get(decodeURIComponent(m[1]!));
      if (!p) return reply(400, { error: { description: 'The id provided does not exist' } });
      if (m![2] === '/capture') p.status = 'captured';
      if (m![2] === '/refund') {
        const b = JSON.parse(raw) as { amount: number };
        if (refundMode === 'refuse') return reply(400, { error: { description: 'The refund could not be processed' } });
        if (refundMode === 'drop') return req.socket.destroy();
        if (refundMode === 'pending') { refunds.push({ paymentId: p.id, amount: b.amount }); return reply(200, { id: `rfnd_${refunds.length}`, entity: 'refund', amount: b.amount, payment_id: p.id, status: 'pending' }); }
        if (p.status !== 'captured' || b.amount > p.amount - (p.amount_refunded ?? 0)) return reply(400, { error: { description: 'The refund amount is invalid' } });
        refunds.push({ paymentId: p.id, amount: b.amount });
        p.amount_refunded = (p.amount_refunded ?? 0) + b.amount;
        if (p.amount_refunded === p.amount) p.status = 'refunded';
        if (refundMode === 'lost') return req.socket.destroy();
        const done = () => reply(200, { id: `rfnd_${refunds.length}`, entity: 'refund', amount: b.amount, payment_id: p.id, status: 'processed' });
        return refundDelay ? void setTimeout(done, refundDelay) : done();
      }
      return reply(200, p);
    });
  });
  await new Promise<void>((ok) => rz.listen(0, '127.0.0.1', ok));
  Object.assign(config.payments.razorpay, { keyId: KEY_ID, keySecret: KEY_SECRET, webhookSecret: HOOK_SECRET, apiUrl: `http://127.0.0.1:${(rz.address() as AddressInfo).port}` });
  Object.assign(config.payments, { provider: 'mock', mode: 'test', methods: ['upi', 'card', 'netbanking'] });

  acme = await connect('Acme');
  globex = await connect('Globex');
  expect((await admin.patch(`/installations/${acme.id}`, { outboundUrl: `${ssBase}/acme` })).status).toBe(200);
  expect((await admin.patch(`/installations/${globex.id}`, { outboundUrl: `${ssBase}/globex` })).status).toBe(200);
});
afterAll(async () => {
  for (const s of [ss, rz]) { s.closeAllConnections(); await new Promise((ok) => s.close(ok)); }
});
beforeEach(async () => { await deliver(); got = []; });

describe('the fee list (admins)', () => {
  it('only people who manage settings add or change fees; staff who apply fees see the active ones', async () => {
    expect((await maker.post('/payments/fees', { name: 'Priority support', amount: 999 })).status).toBe(403);
    const a = await admin.post('/payments/fees', { name: 'Priority support', amount: 999, currency: 'INR', description: 'Same-day help' });
    expect(a.status, a.text).toBe(201);
    expect(a.body).toMatchObject({ name: 'Priority support', amount: '999.00', currency: 'INR', isActive: true });
    fixedFee = a.body.id;
    smallFee = (await admin.post('/payments/fees', { name: 'Setup check', amount: 250.5, currency: 'INR' })).body.id;
    expect((await admin.post('/payments/fees', { name: 'Priority support', amount: 5 })).status).toBe(409);
    expect((await admin.post('/payments/fees', { name: 'Zero', amount: 0 })).status).toBe(400);
    const old = (await admin.post('/payments/fees', { name: 'Old plan', amount: 100, isActive: false })).body;
    expect((await maker.patch(`/payments/fees/${old.id}`, { isActive: true })).status).toBe(403);
    expect((await maker.get('/payments/fees')).body.map((f: { name: string }) => f.name)).toEqual(['Priority support', 'Setup check']);
    expect((await admin.get('/payments/fees')).body).toHaveLength(3);
    const upd = await admin.patch(`/payments/fees/${old.id}`, { amount: 150 });
    expect(upd.body.amount).toBe('150.00');
    expect(await prisma.auditLog.count({ where: { action: { in: ['fee.create', 'fee.update'] } } })).toBe(4);
  });
});

describe('applying and cancelling fees', () => {
  it('a fee is copied onto the ticket, numbered, and sent only to that ticket\'s installation', async () => {
    const { ticket, fee } = await feeOn(acme, 'F-1', 'u-f1');
    expect(fee.number).toMatch(/^SF-\d{4}-\d{5}$/);
    // The API answers with the fee as saved (not just its ID), linked to this ticket.
    expect(fee).toMatchObject({ ticketId: ticket.id, supportFeeId: fixedFee, name: 'Priority support', description: 'Same-day help', amount: '999.00', currency: 'INR', status: 'OPEN', createdById: makerId, createdByName: 'Max Maker', cancelledAt: null, payments: [] });
    const saved = await prisma.ticketFee.findUniqueOrThrow({ where: { id: fee.id }, include: { ticket: { select: { customerId: true } } } });
    expect(saved.ticket.customerId).toBe((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).customerId);
    // Changing the list later does not change the fee already on the ticket.
    await admin.patch(`/payments/fees/${fixedFee}`, { amount: 1999 });
    const t = (await maker.get(`/tickets/${ticket.id}`)).body;
    expect(t.feesAllowed).toBe(true);
    expect(t.fees).toHaveLength(1);
    expect(t.fees[0]).toMatchObject({ id: fee.id, name: 'Priority support', amount: '999.00', currency: 'INR', status: 'OPEN', payments: [] });
    await admin.patch(`/payments/fees/${fixedFee}`, { amount: 999 });
    await deliver();
    const sent = ofType('ticket.fee.updated');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.path).toBe('/acme');
    expect(sent[0]!.body.data).toMatchObject({ ticketId: ticket.id, externalTicketId: 'F-1', fee: { id: fee.id, number: fee.number, name: 'Priority support', amount: '999.00', currency: 'INR', status: 'OPEN', appliedBy: { type: 'agent', name: 'Max Maker' } } });
    expect(await prisma.activity.count({ where: { ticketId: ticket.id, type: 'TICKET_FEE' } })).toBe(1);
  });

  it('refuses fees where the customer cannot pay them, twice the same open fee, inactive fees and tickets one cannot open', async () => {
    const t = await ticketFrom(acme, 'F-2', 'u-f2');
    // Not Max's ticket: he cannot open it.
    expect((await applyFee(maker, t.id)).status).toBe(404);
    await prisma.ticket.update({ where: { id: t.id }, data: { assigneeId: makerId } });
    expect((await applyFee(maker, t.id)).status).toBe(201);
    expect((await applyFee(maker, t.id)).body.error.code).toBe('FEE_ALREADY_APPLIED');
    expect((await applyFee(maker, t.id, smallFee)).status).toBe(201); // a different fee is fine
    const inactive = (await admin.post('/payments/fees', { name: 'Retired', amount: 10, isActive: false })).body.id;
    expect((await applyFee(admin, t.id, inactive)).status).toBe(404);
    // A ticket staff made in CareBridge (no SocialSell to pay it in).
    const local = await ticketFrom(acme, 'F-3', 'u-f3');
    await prisma.ticket.update({ where: { id: local.id }, data: { sourceTicketId: null } });
    expect((await applyFee(admin, local.id)).body.error.code).toBe('FEE_NOT_PAYABLE_HERE');
    expect((await admin.get(`/tickets/${local.id}`)).body.feesAllowed).toBe(false);
    const req = await ticketFrom(acme, 'F-4', 'u-f4');
    await prisma.ticket.update({ where: { id: req.id }, data: { module: REQUEST_MODULE } });
    expect((await applyFee(admin, req.id)).status).toBe(201); // additional work on an update request, for the customer to approve
    // A ticket SocialSell deleted.
    const gone = await ticketFrom(acme, 'F-5', 'u-f5');
    await prisma.ticket.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    expect((await applyFee(admin, gone.id)).status).toBeGreaterThanOrEqual(400);
    expect(await prisma.ticketFee.count({ where: { ticketId: { in: [local.id, gone.id] } } })).toBe(0);
  });

  it('only whoever applied it (or a services manager) cancels an unpaid fee; a pending payment fails with it', async () => {
    const { ticket, fee } = await feeOn(acme, 'F-6', 'u-f6');
    const o = (await order(acme, { feeId: fee.id })).body;
    expect(o.status).toBe('PENDING');
    await prisma.ticket.update({ where: { id: ticket.id }, data: { assigneeId: null } });
    await prisma.customer.update({ where: { id: ticket.customerId }, data: { accountManagerId: (await prisma.user.findFirstOrThrow({ where: { name: 'Omar Other' } })).id } });
    expect((await other.post(`/tickets/${ticket.id}/fees/${fee.id}/cancel`)).status).toBe(403);
    expect((await admin.post(`/tickets/${ticket.id}/fees/${fee.id}/cancel`)).body.ok).toBe(true);
    expect(await paymentOf(fee.id)).toMatchObject({ status: 'FAILED' });
    expect((await order(acme, { feeId: fee.id })).body.error.code).toBe('FEE_CANCELLED');
    expect((await mockPay(acme, { feeId: fee.id, orderId: o.orderId, outcome: 'success' })).status).toBe(409);
    await deliver();
    expect(ofType('ticket.fee.updated').at(-1)!.body.data.fee).toMatchObject({ id: fee.id, status: 'CANCELLED' });
    expect(ofType('ticket.fee.payment.updated').at(-1)!.body.data).toMatchObject({ feeId: fee.id, payment: { status: 'FAILED' } });
    // The same fee can be applied again once the old one is cancelled.
    expect((await applyFee(admin, ticket.id)).status).toBe(201);
  });
});

describe('paying a fee (mock payments)', () => {
  it('only the ticket\'s own installation and requester can pay; one order for two clicks; the amount is the fee\'s', async () => {
    const { fee } = await feeOn(acme, 'M-1', 'u-m1');
    expect((await order(globex, { feeId: fee.id })).status).toBe(404);
    expect((await order(acme, { feeId: fee.id, requesterId: 'someone-else' })).status).toBe(403);
    expect((await order(acme, { feeId: fee.id, ticketId: 'M-other' })).status).toBe(403);
    expect((await order(acme, { feeId: fee.id, proposalId: fee.id })).status).toBe(400); // one subject only
    expect((await order(acme, {})).status).toBe(400);
    const [a, b] = await Promise.all([order(acme, { feeId: fee.id, ticketId: 'M-1', requesterId: 'u-m1' }), order(acme, { feeId: fee.id })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.orderId).toBe(b.body.orderId);
    expect(a.body).toMatchObject({ provider: 'mock', mode: 'test', kind: 'fee', feeNumber: fee.number, amount: '999.00', amountMinor: 99900, currency: 'INR', status: 'PENDING', checkoutOptions: { methods: ['upi', 'card', 'netbanking'] } });
    expect(await prisma.payment.count({ where: { ticketFeeId: fee.id } })).toBe(1);
  });

  it('a failed payment can be retried on the same order; success records the method; the ticket stays open', async () => {
    const { ticket, fee } = await feeOn(acme, 'M-2', 'u-m2');
    const statusBefore = ticket.status;
    const o = (await order(acme, { feeId: fee.id })).body;
    expect((await mockPay(acme, { feeId: fee.id, orderId: o.orderId, outcome: 'failure' })).body).toMatchObject({ outcome: 'failure', payment: { status: 'FAILED' } });
    expect((await order(acme, { feeId: fee.id })).body).toMatchObject({ orderId: o.orderId, status: 'PENDING' });
    // A method the checkout does not offer is refused.
    expect((await mockPay(acme, { feeId: fee.id, orderId: o.orderId, outcome: 'success', method: 'wallet' })).body.error.code).toBe('METHOD_NOT_OFFERED');
    const { result } = (await mockPay(acme, { feeId: fee.id, orderId: o.orderId, outcome: 'success', method: 'netbanking', bank: 'HDFC' })).body;
    // The simulated checkout records nothing by itself; a forged result is refused.
    expect((await paymentOf(fee.id)).status).toBe('PENDING');
    expect((await verify(acme, { feeId: fee.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: 'f'.repeat(64) })).body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');
    const v = await verify(acme, { feeId: fee.id, orderId: o.orderId, providerPaymentId: result.paymentId, signature: result.signature });
    expect(v.body).toMatchObject({ status: 'SUCCESSFUL', kind: 'fee', method: 'netbanking', bank: 'HDFC' });
    // Paying again: already paid; a second order is never made.
    const again = await order(acme, { feeId: fee.id });
    expect(again.body.error).toMatchObject({ code: 'ALREADY_PAID', details: { payment: { status: 'SUCCESSFUL' } } });
    expect(await prisma.payment.count({ where: { ticketFeeId: fee.id } })).toBe(1);
    // Paying does not complete the ticket.
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe(statusBefore);
    // A paid fee cannot be cancelled.
    expect((await admin.post(`/tickets/${ticket.id}/fees/${fee.id}/cancel`)).body.error.code).toBe('FEE_PAID');
    expect((await payStatus(acme, { feeId: fee.id })).body.payment).toMatchObject({ status: 'SUCCESSFUL', method: 'netbanking' });
    expect((await payStatus(globex, { feeId: fee.id })).status).toBe(404);
    await deliver();
    const synced = ofType('ticket.fee.payment.updated');
    expect(synced.map((g) => g.body.data.payment.status)).toEqual(['PENDING', 'FAILED', 'PENDING', 'SUCCESSFUL']);
    expect(synced.every((g) => g.path === '/acme')).toBe(true);
    expect(synced.at(-1)!.body.data).toMatchObject({ ticketId: ticket.id, externalTicketId: 'M-2', feeId: fee.id, feeNumber: fee.number, payment: { provider: 'mock', mode: 'test', method: 'netbanking', bank: 'HDFC', paymentId: result.paymentId } });
    // Staff see it on the ticket, marked as a test payment by the mock provider.
    const t = (await maker.get(`/tickets/${ticket.id}`)).body;
    expect(t.fees[0].payments[0]).toMatchObject({ provider: 'mock', mode: 'test', status: 'SUCCESSFUL', method: 'netbanking', bank: 'HDFC' });
  });

  it('tells the person on the ticket about a payment only when they can see payments', async () => {
    const role = await prisma.role.create({ data: { name: 'Fixers', permissions: { create: [{ permission: 'tickets.view' }] } } });
    const fixer = await makeUser('Fay Fixer', role.id);
    const told = (userId: string, ticketId: string) => prisma.notification.count({ where: { userId, ticketId, type: 'PAYMENT_RECEIVED' } });
    const { ticket, fee } = await feeOn(acme, 'N-1', 'u-n1');
    await prisma.ticket.update({ where: { id: ticket.id }, data: { assigneeId: fixer.id } });
    await payWithMock(acme, fee.id);
    expect([await told(fixer.id, ticket.id), await told(makerId, ticket.id)]).toEqual([0, 1]); // Max applied the fee
    const omar = await prisma.user.findFirstOrThrow({ where: { name: 'Omar Other' } });
    const b = await feeOn(acme, 'N-2', 'u-n2');
    await prisma.ticket.update({ where: { id: b.ticket.id }, data: { assigneeId: omar.id } });
    await payWithMock(acme, b.fee.id);
    expect(await told(omar.id, b.ticket.id)).toBe(1);
  });

  it('a fee on one company\'s ticket is never paid, shown or synced through another company', async () => {
    const { fee } = await feeOn(globex, 'G-1', 'u-g1');
    expect((await order(acme, { feeId: fee.id })).status).toBe(404);
    const o = (await order(globex, { feeId: fee.id })).body;
    expect((await mockPay(acme, { feeId: fee.id, orderId: o.orderId, outcome: 'success' })).status).toBe(404);
    await payWithMock(globex, fee.id);
    await deliver();
    expect(got.filter((g) => g.body.data.feeId === fee.id || g.body.data.fee?.id === fee.id).every((g) => g.path === '/globex')).toBe(true);
  });
});

describe('Razorpay checkout for fees and proposals', () => {
  beforeAll(() => { Object.assign(config.payments, { provider: 'razorpay', mode: 'test' }); });
  afterAll(() => { Object.assign(config.payments, { provider: 'mock', mode: 'test' }); });

  it('makes the order on the server and returns the public key, order, amount and the methods to show, never a secret', async () => {
    const { fee } = await feeOn(acme, 'R-1', 'u-r1', smallFee);
    const o = await order(acme, { feeId: fee.id });
    expect(o.status, o.text).toBe(200);
    expect(o.body).toMatchObject({ provider: 'razorpay', mode: 'test', keyId: KEY_ID, amount: '250.50', amountMinor: 25050, currency: 'INR', kind: 'fee', feeNumber: fee.number });
    const blocks = o.body.checkoutOptions.config.display;
    expect(Object.keys(blocks.blocks)).toEqual(['upi', 'card', 'netbanking']);
    expect(blocks.blocks.upi.instruments).toEqual([{ method: 'upi' }]);
    expect(blocks.sequence).toEqual(['block.upi', 'block.card', 'block.netbanking']);
    expect(blocks.preferences.show_default_blocks).toBe(false);
    expect(o.body.checkoutOptions.retry).toMatchObject({ enabled: true });
    const raw = JSON.stringify(o.body);
    for (const secret of [KEY_SECRET, HOOK_SECRET, acme.signingSecret, acme.key]) expect(raw).not.toContain(secret);
    expect(orders.get(o.body.orderId)).toMatchObject({ amount: 25050, currency: 'INR', receipt: fee.number, notes: { feeId: fee.id, feeNumber: fee.number } });
  });

  it('records a fee payment only after the signature and Razorpay agree; the webhook is applied once and adds the bank', async () => {
    const { fee } = await feeOn(acme, 'R-2', 'u-r2', smallFee);
    const o = (await order(acme, { feeId: fee.id })).body;
    payments.set('pay_FeeGood', { id: 'pay_FeeGood', order_id: o.orderId, amount: 25050, currency: 'INR', status: 'authorized', method: 'upi' });
    expect((await verify(acme, { feeId: fee.id, ...checkoutResult(o.orderId, 'pay_FeeGood', 'wrong') })).body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');
    // Signed for a different order: refused.
    expect((await verify(acme, { feeId: fee.id, ...checkoutResult('order_Other', 'pay_FeeGood'), orderId: o.orderId })).body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');
    const ok = await verify(acme, { feeId: fee.id, ...checkoutResult(o.orderId, 'pay_FeeGood') });
    expect(ok.body).toMatchObject({ status: 'SUCCESSFUL', method: 'upi', provider: 'razorpay', mode: 'test' });
    // Razorpay's own webhook for the same payment, twice: applied once, nothing changes.
    const entity = { id: 'pay_FeeGood', order_id: o.orderId, amount: 25050, currency: 'INR', status: 'captured', method: 'upi' };
    expect((await webhook('payment.captured', entity, 'evt_fee_cap')).status).toBe(200);
    expect((await webhook('payment.captured', entity, 'evt_fee_cap')).status).toBe(200);
    expect(await prisma.paymentWebhookEvent.count({ where: { id: 'razorpay:evt_fee_cap' } })).toBe(1);
    expect(await prisma.payment.count({ where: { ticketFeeId: fee.id } })).toBe(1);
    // A webhook alone (no browser callback) also records a payment: netbanking with the bank.
    const f2 = (await feeOn(acme, 'R-3', 'u-r3', smallFee)).fee;
    const o2 = (await order(acme, { feeId: f2.id })).body;
    payments.set('pay_FeeHook', { id: 'pay_FeeHook', order_id: o2.orderId, amount: 25050, currency: 'INR', status: 'captured', method: 'netbanking', bank: 'ICIC' });
    expect((await webhook('payment.captured', payments.get('pay_FeeHook')!)).status).toBe(200);
    expect(await paymentOf(f2.id)).toMatchObject({ status: 'SUCCESSFUL', method: 'netbanking', bank: 'ICIC' });
    // A wrongly signed webhook is refused and changes nothing.
    const body = JSON.stringify({ entity: 'event', event: 'payment.failed', payload: { payment: { entity: { ...entity, status: 'failed' } } } });
    const bad = await request(app).post('/api/webhooks/razorpay').set({ 'content-type': 'application/json', 'x-razorpay-event-id': 'evt_forged', 'x-razorpay-signature': 'a'.repeat(64) }).send(body);
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect((await paymentOf(fee.id)).status).toBe('SUCCESSFUL');
  });

  it('refunds through Razorpay (admins only), records it, and tells SocialSell', async () => {
    const { fee } = await feeOn(acme, 'R-4', 'u-r4', smallFee);
    const o = (await order(acme, { feeId: fee.id })).body;
    payments.set('pay_FeeRefund', { id: 'pay_FeeRefund', order_id: o.orderId, amount: 25050, currency: 'INR', status: 'authorized', method: 'card' });
    await verify(acme, { feeId: fee.id, ...checkoutResult(o.orderId, 'pay_FeeRefund') });
    const pay = await paymentOf(fee.id);
    expect((await maker.post(`/payments/${pay.id}/refund`)).status).toBe(403);
    const r = await admin.post(`/payments/${pay.id}/refund`);
    expect(r.status, r.text).toBe(200);
    expect(r.body.status).toBe('processed');
    expect(refunds.filter((x) => x.paymentId === 'pay_FeeRefund')).toEqual([{ paymentId: 'pay_FeeRefund', amount: 25050 }]);
    expect(await paymentOf(fee.id)).toMatchObject({ status: 'REFUNDED' });
    expect((await paymentOf(fee.id)).refundedAmount.toFixed(2)).toBe('250.50');
    // Twice: refused, nothing more is refunded.
    expect((await admin.post(`/payments/${pay.id}/refund`)).body.error.code).toBe('PAYMENT_NOT_PAID');
    expect(refunds.filter((x) => x.paymentId === 'pay_FeeRefund')).toHaveLength(1);
    // Razorpay's refund webhook afterwards changes nothing further.
    const extra = { refund: { entity: { payment_id: 'pay_FeeRefund' } } };
    expect((await webhook('refund.processed', { id: 'pay_FeeRefund' }, undefined, extra)).status).toBe(200);
    expect((await paymentOf(fee.id)).status).toBe('REFUNDED');
    expect(await prisma.auditLog.count({ where: { action: 'payment.refund', entityId: fee.id } })).toBe(1);
    await deliver();
    expect(ofType('ticket.fee.payment.updated').at(-1)!.body.data).toMatchObject({ feeId: fee.id, payment: { status: 'REFUNDED', refundedAmount: '250.50' } });
  });

  it('a payment made with another provider or mode is refunded in that provider\'s dashboard, not here', async () => {
    Object.assign(config.payments, { provider: 'mock', mode: 'test' });
    const { fee } = await feeOn(acme, 'R-5', 'u-r5');
    await payWithMock(acme, fee.id);
    Object.assign(config.payments, { provider: 'razorpay', mode: 'test' });
    const pay = await paymentOf(fee.id);
    expect((await admin.post(`/payments/${pay.id}/refund`)).body.error.code).toBe('PAYMENT_PROVIDER_CHANGED');
    expect((await paymentOf(fee.id)).status).toBe('SUCCESSFUL');
  });

  describe('refund transaction handling', () => {
    const refundHook = (paymentId: string) => webhook('refund.processed', { id: paymentId }, undefined, { refund: { entity: { payment_id: paymentId } } });
    const claims = (payId: string) => prisma.paymentWebhookEvent.findMany({ where: { id: { startsWith: `refund:${payId}:` } } });
    const refundRecords = async (feeId: string) => ({
      audit: await prisma.auditLog.count({ where: { action: { in: ['payment.refund', 'payment.refunded'] }, entityId: feeId } }),
      activity: await prisma.activity.count({ where: { type: 'PAYMENT_REFUNDED', summary: { contains: (await prisma.ticketFee.findUniqueOrThrow({ where: { id: feeId } })).number } } }),
    });
    async function paidFee(ticket: string, paymentId: string) {
      Object.assign(config.payments, { provider: 'razorpay', mode: 'test' });
      const { fee } = await feeOn(acme, ticket, `u-${ticket}`, smallFee);
      const o = (await order(acme, { feeId: fee.id })).body;
      payments.set(paymentId, { id: paymentId, order_id: o.orderId, amount: 25050, currency: 'INR', status: 'authorized', method: 'card' });
      await verify(acme, { feeId: fee.id, ...checkoutResult(o.orderId, paymentId) });
      const pay = await paymentOf(fee.id);
      expect(pay.status).toBe('SUCCESSFUL');
      return { fee, pay };
    }
    afterAll(() => { refundMode = 'ok'; refundDelay = 0; });

    it('a refund Razorpay refuses changes nothing, and can be tried again at once', async () => {
      const { fee, pay } = await paidFee('RT-1', 'pay_RT1');
      refundMode = 'refuse';
      const r = await admin.post(`/payments/${pay.id}/refund`);
      expect(r.status).toBe(502);
      expect(r.body.error.code).toBe('PAYMENT_PROVIDER_ERROR');
      const after = await paymentOf(fee.id);
      expect(after).toMatchObject({ status: 'SUCCESSFUL', refundedAt: null, failureReason: '' });
      expect(after.refundedAmount.toFixed(2)).toBe('0.00');
      expect(await refundRecords(fee.id)).toEqual({ audit: 0, activity: 0 });
      expect(await claims(pay.id)).toEqual([]);
      // Fixed at Razorpay: the next try goes through, once.
      refundMode = 'ok';
      expect((await admin.post(`/payments/${pay.id}/refund`)).body.status).toBe('processed');
      expect(await paymentOf(fee.id)).toMatchObject({ status: 'REFUNDED' });
      expect(refunds.filter((x) => x.paymentId === 'pay_RT1')).toHaveLength(1);
      expect(await prisma.auditLog.count({ where: { action: 'payment.refund', entityId: fee.id } })).toBe(1);
      expect(await prisma.auditLog.count({ where: { action: 'payment.refunded', entityId: fee.id } })).toBe(1);
    });

    it('when Razorpay\'s answer is lost the payment is not marked refunded, a second try is held back, and the webhook records it', async () => {
      const { fee, pay } = await paidFee('RT-2', 'pay_RT2');
      refundMode = 'lost'; // Razorpay refunds, but the answer never arrives
      const r = await admin.post(`/payments/${pay.id}/refund`);
      expect(r.status).toBe(502);
      expect(r.body.error).toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
      expect(r.body.error.message).toContain('may not have gone through');
      expect(await paymentOf(fee.id)).toMatchObject({ status: 'SUCCESSFUL' });
      expect(await refundRecords(fee.id)).toEqual({ audit: 0, activity: 0 });
      refundMode = 'ok';
      const again = await admin.post(`/payments/${pay.id}/refund`);
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('REFUND_IN_PROGRESS');
      expect(refunds.filter((x) => x.paymentId === 'pay_RT2')).toHaveLength(1); // never asked twice
      // Razorpay's webhook reports the refund: recorded once.
      expect((await refundHook('pay_RT2')).body.outcome).toBe('recorded');
      expect(await paymentOf(fee.id)).toMatchObject({ status: 'REFUNDED' });
      expect((await admin.post(`/payments/${pay.id}/refund`)).body.error.code).toBe('PAYMENT_NOT_PAID');
    });

    it('an unanswered refund that did not go through can be tried again after 15 minutes', async () => {
      const { fee, pay } = await paidFee('RT-3', 'pay_RT3');
      refundMode = 'drop';
      expect((await admin.post(`/payments/${pay.id}/refund`)).body.error.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
      refundMode = 'ok';
      expect((await admin.post(`/payments/${pay.id}/refund`)).body.error.code).toBe('REFUND_IN_PROGRESS');
      expect((await claims(pay.id)).map((c) => c.outcome)).toEqual(['unknown']);
      await prisma.paymentWebhookEvent.updateMany({ where: { id: { startsWith: `refund:${pay.id}:` } }, data: { receivedAt: new Date(Date.now() - 16 * 60_000) } });
      expect((await admin.post(`/payments/${pay.id}/refund`)).body.status).toBe('processed');
      expect(await paymentOf(fee.id)).toMatchObject({ status: 'REFUNDED' });
      expect(refunds.filter((x) => x.paymentId === 'pay_RT3')).toHaveLength(1);
    });

    it('two refunds at once: Razorpay is asked once, and no database lock is held while it answers', async () => {
      const { fee, pay } = await paidFee('RT-4', 'pay_RT4');
      refundDelay = 600;
      const first = admin.post(`/payments/${pay.id}/refund`).then((x) => x); // sent now (supertest sends when awaited)
      await new Promise((ok) => setTimeout(ok, 250)); // the first is now waiting for Razorpay
      // The payment and its fee are not locked meanwhile.
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${pay.id} FOR UPDATE NOWAIT`;
        await tx.$queryRaw`SELECT "id" FROM "TicketFee" WHERE "id" = ${fee.id} FOR UPDATE NOWAIT`;
      });
      const second = await admin.post(`/payments/${pay.id}/refund`);
      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe('REFUND_IN_PROGRESS');
      const r = await first;
      expect(r.status, r.text).toBe(200);
      expect(r.body.status).toBe('processed');
      refundDelay = 0;
      expect(refunds.filter((x) => x.paymentId === 'pay_RT4')).toEqual([{ paymentId: 'pay_RT4', amount: 25050 }]);
      expect(await paymentOf(fee.id)).toMatchObject({ status: 'REFUNDED' });
      expect(await refundRecords(fee.id)).toEqual({ audit: 2, activity: 1 }); // payment.refund + payment.refunded, one timeline entry
      expect(await prisma.notification.count({ where: { title: { contains: 'refund' }, body: { contains: fee.number } } })).toBe(0); // refunds send no notification, as before
      // The payment report dates the refund by when it was made (today), from the refund's own record.
      const today = new Date().toISOString().slice(0, 10);
      const csv = (await admin.get(`/payments/export?from=${today}&to=${today}&kind=fee&status=REFUNDED`)).text;
      const line = csv.split('\r\n').find((l) => l.startsWith('pay_RT4,'))!;
      expect(line).toContain(',Refunded,');
      expect(line.split(',').slice(-4)).toEqual([expect.stringMatching(new RegExp(`^${today}`)), '250.5', '250.5', '0']);
    });

    it('a refund Razorpay reports as pending stays a completed payment, holds back a second request, and is recorded by the webhook', async () => {
      const { fee, pay } = await paidFee('RT-5', 'pay_RT5');
      refundMode = 'pending';
      const r = await admin.post(`/payments/${pay.id}/refund`);
      expect(r.body).toMatchObject({ status: 'pending' });
      expect(await paymentOf(fee.id)).toMatchObject({ status: 'SUCCESSFUL' });
      expect(await prisma.auditLog.findFirst({ where: { action: 'payment.refund', entityId: fee.id }, select: { details: true } })).toMatchObject({ details: { refundStatus: 'pending', amount: '250.50' } });
      const again = await admin.post(`/payments/${pay.id}/refund`);
      expect(again.body.error).toMatchObject({ code: 'REFUND_IN_PROGRESS' });
      expect(again.body.error.message).toContain('waiting for Razorpay to confirm');
      expect(refunds.filter((x) => x.paymentId === 'pay_RT5')).toHaveLength(1);
      refundMode = 'ok';
      Object.assign(payments.get('pay_RT5')!, { status: 'refunded', amount_refunded: 25050 });
      expect((await refundHook('pay_RT5')).body.outcome).toBe('recorded');
      expect(await paymentOf(fee.id)).toMatchObject({ status: 'REFUNDED' });
    });
  });
});

describe('refunds and history (mock payments)', () => {
  it('refunds a mock payment through the same refund action, and lists fee and proposal payments together', async () => {
    const { ticket, fee } = await feeOn(acme, 'H-1', 'u-h1');
    await payWithMock(acme, fee.id, { method: 'upi' });
    const pay = await paymentOf(fee.id);
    expect((await admin.post(`/payments/${pay.id}/refund`)).body.status).toBe('processed');
    expect(await paymentOf(fee.id)).toMatchObject({ status: 'REFUNDED' });
    // A proposal payment on the same ticket keeps its customer and ticket.
    const p = (await admin.post('/proposals', { title: 'Custom report', description: 'Built for this ticket.', estimatedPrice: 5000, currency: 'INR', customerId: ticket.customerId, ticketId: ticket.id })).body;
    await admin.put(`/proposals/${p.id}/status`, { status: 'SENT' });
    await send(acme, 'proposal.accepted', { proposalId: p.id, ticketId: 'H-1', requesterId: 'u-h1', decision: 'ACCEPTED', decidedBy: { name: 'Hana' } });
    await drainInbound();
    const po = (await order(acme, { proposalId: p.id })).body;
    expect(po).toMatchObject({ kind: 'proposal', proposalNumber: p.number, amount: '5000.00' });
    expect(await prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } })).toMatchObject({ ticketId: ticket.id, customerId: ticket.customerId, ticketFeeId: null });
    const all = (await admin.get('/payments')).body;
    const rows = (all.items ?? all) as { kind: string; fee: { id: string } | null; proposal: { id: string } | null }[];
    expect(rows.some((r) => r.kind === 'fee' && r.fee?.id === fee.id)).toBe(true);
    expect(rows.some((r) => r.kind === 'proposal' && r.proposal?.id === p.id)).toBe(true);
    const fees = (await admin.get('/payments?kind=fee')).body;
    expect(((fees.items ?? fees) as { kind: string }[]).every((r) => r.kind === 'fee')).toBe(true);
    // The payment history is for admins and services managers; others are refused.
    expect((await other.get('/payments')).status).toBe(403);
  });

  it('the database allows exactly one subject per payment and one pending payment per fee', async () => {
    const { fee } = await feeOn(acme, 'H-2', 'u-h2');
    await order(acme, { feeId: fee.id });
    const pay = await paymentOf(fee.id);
    await expect(prisma.payment.create({ data: { provider: 'MOCK', mode: 'test', orderId: `dup-${Date.now()}`, amount: pay.amount, currency: 'INR', status: 'PENDING', ticketFeeId: fee.id, customerId: pay.customerId } })).rejects.toThrow();
    await expect(prisma.payment.create({ data: { provider: 'MOCK', mode: 'test', orderId: `none-${Date.now()}`, amount: pay.amount, currency: 'INR', status: 'FAILED', customerId: pay.customerId } })).rejects.toThrow();
  });
});
