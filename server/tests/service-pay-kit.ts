// Shared by the service payment tests: staff of each role, two SocialSell installations played by a local receiver,
// and Razorpay played by a local mock of its API. Everything goes through the real signed calls.
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect } from 'vitest';
import request from 'supertest';
import { REQUEST_MODULE, type Permission } from '@sscc/shared';
import { config } from '../src/config.ts';
import { sign } from '../src/lib/crypto.ts';
import { deliverPending } from '../src/integration/worker.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

export interface Creds { id: string; key: string; signingSecret: string }
interface Got { path: string; type: string; data: Record<string, any> }
const KEY_ID = 'rzp_test_SvcKey123', KEY_SECRET = 'svc-razorpay-key-secret', HOOK_SECRET = 'svc-razorpay-webhook-secret';

export const kit = {} as { admin: Client; manager: Client; dev: Client; sales: Client; managerId: string; devId: string; acme: Creds; globex: Creds };
export const rz = { orders: new Map<string, { amount: number; notes?: Record<string, string> }>(), payments: new Map<string, Record<string, any>>(), refunds: [] as { paymentId: string; amount: number }[], refundMode: 'ok' as 'ok' | 'lost' };
export let got: Got[] = [];
let n = 0, servers: http.Server[] = [];

const listen = async (handler: (url: string, raw: string, reply: (code: number, body: object) => void, socket: { destroy(): void }) => void) => {
  const s = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8').on('data', (c: string) => { raw += c; }).on('end', () => handler(req.url ?? '', raw, (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }, req.socket));
  });
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

export async function start(provider: 'mock' | 'razorpay') {
  const R = await reset();
  kit.admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  const m = await makeUser('Max Manager', R.manager.id);
  const role = async (name: string, type: string, permissions: Permission[]) => (await kit.admin.post('/roles', { name, description: '', type, permissions })).body.id as string;
  const d = await makeUser('Dev Dana', await role('Developer', 'DEVELOPER', ['tickets.view', 'tickets.reply', 'tickets.change_status', 'tickets.edit', 'tickets.propose']));
  const s = await makeUser('Sana Sales', await role('Sales', 'SALES', ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit']));
  [kit.managerId, kit.devId] = [m.id, d.id];
  [kit.manager, kit.dev, kit.sales] = await Promise.all([signIn(m), signIn(d), signIn(s)]);
  const ss = await listen((path, raw, reply) => { const e = JSON.parse(raw) as Omit<Got, 'path'>; got.push({ path, ...e }); reply(200, { received: true, saved: true, outcome: 'service_updated', serviceId: e.data.service?.id }); });
  const api = await listen((url, raw, reply, socket) => {
    if (url === '/v1/orders') {
      const b = JSON.parse(raw) as { amount: number; currency: string; notes?: Record<string, string> }, id = `order_Svc${rz.orders.size + 1}`;
      rz.orders.set(id, b);
      return reply(200, { id, entity: 'order', amount: b.amount, currency: b.currency, status: 'created' });
    }
    const x = /^\/v1\/payments\/([^/]+)(\/capture|\/refund)?$/.exec(url), p = x && rz.payments.get(x[1]!);
    if (!p) return reply(400, { error: { description: 'The id provided does not exist' } });
    if (x![2] === '/capture') p.status = 'captured';
    if (x![2] === '/refund') {
      const b = JSON.parse(raw) as { amount: number };
      if (b.amount > p.amount - (p.amount_refunded ?? 0)) return reply(400, { error: { description: 'The refund amount is invalid' } });
      rz.refunds.push({ paymentId: p.id, amount: b.amount });
      p.amount_refunded = (p.amount_refunded ?? 0) + b.amount;
      if (p.amount_refunded === p.amount) p.status = 'refunded';
      if (rz.refundMode === 'lost') return socket.destroy();
      return reply(200, { id: `rfnd_${rz.refunds.length}`, entity: 'refund', amount: b.amount, payment_id: p.id, status: 'processed' });
    }
    return reply(200, p);
  });
  Object.assign(config.payments.razorpay, { keyId: KEY_ID, keySecret: KEY_SECRET, webhookSecret: HOOK_SECRET, apiUrl: api });
  use(provider);
  for (const name of ['acme', 'globex'] as const) {
    const company = (await kit.admin.post('/companies', { name })).body.id;
    const c = await kit.admin.post(`/companies/${company}/installations`, { name: 'Main', ratePerMinute: 6000 });
    kit[name] = c.body;
    expect((await kit.admin.patch(`/installations/${kit[name].id}`, { outboundUrl: `${ss}/${name}` })).status).toBe(200);
  }
}
export const use = (provider: 'mock' | 'razorpay' | 'none') => Object.assign(config.payments, { provider, mode: 'test', methods: ['upi', 'card', 'netbanking'] });
export async function stop() { for (const s of servers) { s.closeAllConnections(); await new Promise((ok) => s.close(ok)); } servers = []; }

const signed = (c: Creds, path: string, data: object) => {
  const body = JSON.stringify(data), ts = String(Math.floor(Date.now() / 1000));
  return request(app).post(`/api/webhooks${path}`).set({ 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(c.signingSecret, ts, body) }).send(body);
};
export const pay = (what: 'order' | 'verify' | 'status' | 'balance' | 'mock-checkout', data: object, c = kit.acme) => signed(c, `/socialsell/payments/${what}`, data);
export async function receive(type: string, data: object, c = kit.acme) {
  const id = `evt-svc-${++n}`, r = await signed(c, '/socialsell', { id, type, data });
  expect(r.status, r.text).toBe(202);
  for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) break;
  return prisma.inboundEvent.findFirstOrThrow({ where: { installationId: c.id }, orderBy: { receivedAt: 'desc' } });
}
/** Sends everything waiting for SocialSell. With `clear`, earlier deliveries are forgotten. */
export async function deliver(clear = false) {
  for (let i = 0; i < 50; i++) if (!(await deliverPending(10, 5_000))) break;
  if (clear) got = [];
}
export const sent = (type: string) => got.filter((g) => g.type === type);

const person = { id: 'shopper-1', name: 'Kasun Perera', email: 'shopper-1@shop.test' };
export interface Raised { id: string; number: string; ref: string; customerId: string; all: { ticketId: string; requesterId: string } }
/** A request from SocialSell's request form (or, with module "", an ordinary support ticket). */
export async function raise(extra: object = {}, c = kit.acme): Promise<Raised> {
  const ref = `req-${++n}`;
  await receive('ticket.created', { ticketId: ref, requester: person, subject: `Request ${ref}`, description: 'Please', module: REQUEST_MODULE, category: 'CUSTOM_DEVELOPMENT', ...extra }, c);
  const t = await prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: c.id, sourceTicketId: ref } } });
  return { id: t.id, number: t.number, ref, customerId: t.customerId, all: { ticketId: ref, requesterId: person.id } };
}
export const update = (t: Raised, extra: object = {}) => receive('ticket.updated', { ticketId: t.ref, subject: `Request ${t.ref}`, description: 'Please', module: REQUEST_MODULE, category: 'CUSTOM_DEVELOPMENT', priority: 'NORMAL', updatedAt: new Date(Date.now() + ++n * 1000).toISOString(), ...extra });
export const chosen = (id: string, name = 'Website setup') => ({ service: { kind: 'catalogue', id, name } });
export async function service(name: string, basePrice: number | null) {
  const r = await kit.admin.post('/services', { name, description: 'About it', basePrice, currency: 'INR' });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}
/** A quotation on the ticket, sent to the customer. */
export async function quote(t: Raised, price: number, extra: object = {}) {
  const r = await kit.admin.post('/proposals', { customerId: t.customerId, ticketId: t.id, title: 'Extra work', description: 'All of it', estimatedPrice: price, currency: 'INR', customServiceName: 'Extra work', ...extra });
  expect(r.status, r.text).toBe(201);
  const s = await kit.admin.put(`/proposals/${r.body.id}/status`, { status: 'SENT' });
  return { id: r.body.id as string, number: r.body.number as string, sent: s };
}
export const decide = (t: Raised, proposalId: string, to: 'accepted' | 'rejected') => receive(`proposal.${to}`, { proposalId, requesterId: person.id, ticketId: t.ref });
export async function accepted(t: Raised, price: number, extra: object = {}) {
  const q = await quote(t, price, extra);
  expect(q.sent.status, q.sent.text).toBe(200);
  await decide(t, q.id, 'accepted');
  expect((await prisma.proposal.findUniqueOrThrow({ where: { id: q.id } })).status).toBe('ACCEPTED');
  return q;
}
export const charge = (t: Raised, amount: number, description = 'Extra banner', by = kit.admin) => by.post(`/tickets/${t.id}/fees`, { description, amount, currency: 'INR' });
export const feesOf = (t: Raised) => prisma.ticketFee.findMany({ where: { ticketId: t.id }, orderBy: { createdAt: 'asc' } });
export const paymentsOf = (t: Raised) => prisma.payment.findMany({ where: { ticketId: t.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
export const balance = async (t: Raised) => { const r = await pay('balance', t.all); expect(r.status, r.text).toBe(200); return r.body as Record<string, any>; };
/** Pays whatever `what` names with the mock provider, as SocialSell does: order, checkout, verify. */
export async function payMock(what: object) {
  const o = await pay('order', what);
  expect(o.status, o.text).toBe(200);
  const m = await pay('mock-checkout', { ...what, orderId: o.body.orderId, outcome: 'success', method: 'upi' });
  expect(m.status, m.text).toBe(200);
  const v = await pay('verify', { ...what, orderId: o.body.orderId, providerPaymentId: m.body.result.paymentId, signature: m.body.result.signature });
  expect(v.status, v.text).toBe(200);
  return { order: o.body, paid: v.body };
}
export const signature = (orderId: string, paymentId: string, secret = KEY_SECRET) => ({ orderId, providerPaymentId: paymentId, signature: createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex') });
/** Razorpay's webhook about a payment as it is there now. */
export function hook(event: string, entity: object, extra: object = {}, id = `evt_svc_${++n}`) {
  const body = JSON.stringify({ entity: 'event', event, payload: { payment: { entity }, ...extra } });
  return request(app).post('/api/webhooks/razorpay').set({ 'content-type': 'application/json', 'x-razorpay-event-id': id, 'x-razorpay-signature': createHmac('sha256', HOOK_SECRET).update(body).digest('hex') }).send(body);
}
