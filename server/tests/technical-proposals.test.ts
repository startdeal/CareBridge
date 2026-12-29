// Technical proposals by Developers (tickets.propose): only for tickets assigned to them, only their own, sent to the
// customer over the same signed webhooks as every other proposal. Admins keep control; Sales never gets any of it.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Permission } from '@sscc/shared';
import { config } from '../src/config.ts';
import { sign } from '../src/lib/crypto.ts';
import { deliverPending } from '../src/integration/worker.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeUser, prisma, reset, signIn } from './helpers.ts';

const DEV: Permission[] = ['dashboard.view', 'reports.view', 'tickets.assign', 'tickets.change_status', 'tickets.edit', 'tickets.internal_notes', 'tickets.reply', 'tickets.view'];
const SALES: Permission[] = ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit'];
interface Creds { id: string; key: string; signingSecret: string }
interface Sent { type: string; data: Record<string, any> }

let admin: Client, manager: Client, dev: Client, dev2: Client, sales: Client;
let adminId = '', managerId = '', devId = '', dev2Id = '', devRoleId = '', salesRoleId = '', serviceId = '';
let acme: Creds;
let got: Sent[] = [];
let ss: http.Server;
let n = 0;

const signed = (path: string, data: object) => {
  const body = JSON.stringify(data), ts = String(Math.floor(Date.now() / 1000));
  return request(app).post(`/api/webhooks${path}`).set({ 'content-type': 'application/json', authorization: `Bearer ${acme.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(acme.signingSecret, ts, body) }).send(body);
};
async function fromSocialSell(type: string, data: object) {
  expect((await signed('/socialsell', { id: `evt-tech-${++n}`, type, data })).status).toBe(202);
  for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return;
}
async function deliver() {
  for (let i = 0; i < 50; i++) if (!(await deliverPending(10, 5_000))) return;
}
/** A SocialSell customer's ticket, assigned to someone. */
async function ticket(assigneeId: string | null) {
  const ref = `req-${++n}`;
  await fromSocialSell('ticket.created', { ticketId: ref, requester: { id: 'shopper-1', name: 'Kasun Perera', email: 'kasun@shop.test' }, subject: `Help with ${ref}`, description: 'Please help' });
  const t = await prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: acme.id, sourceTicketId: ref } } });
  if (assigneeId) expect((await admin.put(`/tickets/${t.id}/assignee`, { assigneeId })).status).toBe(200);
  return { id: t.id, number: t.number, customerId: t.customerId, ref };
}
type T = Awaited<ReturnType<typeof ticket>>;
const form = (t: T, extra: object = {}) => ({ customerId: t.customerId, ticketId: t.id, title: 'Webhook retry queue', description: 'Queue with back-off.', estimatedPrice: 2500, currency: 'INR', estimatedDays: 4, internalNotes: 'SECRET effort 3d', ...extra });
async function make(by: Client, t: T, extra: object = {}) {
  const r = await by.post('/proposals', form(t, extra));
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; number: string };
}
const status = (by: Client, id: string, to: string) => by.put(`/proposals/${id}/status`, { status: to });
const decide = (t: T, p: { id: string }, decision: 'ACCEPTED' | 'REJECTED') =>
  fromSocialSell(`proposal.${decision.toLowerCase()}`, { proposalId: p.id, ticketId: t.ref, requesterId: 'shopper-1', decision, decidedBy: { name: 'Kasun' } });
const notices = async (userId: string, type: string) => prisma.notification.findMany({ where: { userId, type } });

beforeAll(async () => {
  const R = await reset();
  const a = await makeUser('Ada Admin', R.admin.id); adminId = a.id; admin = await signIn(a);
  const m = await makeUser('Mo Manager', R.manager.id); managerId = m.id; manager = await signIn(m);
  devRoleId = (await admin.post('/roles', { name: 'Developer', description: '', type: 'DEVELOPER', permissions: DEV })).body.id;
  salesRoleId = (await admin.post('/roles', { name: 'Sales', description: '', type: 'SALES', permissions: SALES })).body.id;
  const d = await makeUser('Dev Dana', devRoleId), d2 = await makeUser('Dev Eli', devRoleId);
  [devId, dev2Id] = [d.id, d2.id];
  [dev, dev2, sales] = await Promise.all([signIn(d), signIn(d2), signIn(await makeUser('Sana Sales', salesRoleId))]);
  serviceId = (await admin.post('/services', { name: 'Custom work', description: 'Built to order', basePrice: 100 })).body.id;
  await admin.post('/services', { name: 'Retired', isActive: false });

  ss = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8').on('data', (c: string) => { raw += c; }).on('end', () => { got.push(JSON.parse(raw) as Sent); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"received":true}'); });
  });
  await new Promise<void>((ok) => ss.listen(0, '127.0.0.1', ok));
  Object.assign(config.payments, { provider: 'mock', mode: 'test' });
  const companyId = (await admin.post('/companies', { name: 'Acme' })).body.id;
  acme = (await admin.post(`/companies/${companyId}/installations`, { name: 'Main', ratePerMinute: 6000 })).body;
  expect((await admin.patch(`/installations/${acme.id}`, { outboundUrl: `http://127.0.0.1:${(ss.address() as AddressInfo).port}/updates` })).status).toBe(200);
});
afterAll(async () => { ss.closeAllConnections(); await new Promise((ok) => ss.close(ok)); });

describe('who may make technical proposals', () => {
  it('nobody until an Admin switches it on for the role', async () => {
    const t = await ticket(devId);
    expect((await dev.post('/proposals', form(t))).status).toBe(403);
    expect((await dev.get(`/tickets/${t.id}`)).body.proposals).toBeNull();
    expect((await dev.get('/services')).status).toBe(403);
    expect((await admin.patch(`/roles/${devRoleId}`, { permissions: [...DEV, 'tickets.propose'] })).status).toBe(200);
    expect((await dev.get(`/tickets/${t.id}`)).body.proposals).toEqual([]);
  });

  it('a Developer, only for a ticket assigned to them', async () => {
    const mine = await ticket(devId), theirs = await ticket(dev2Id), nobodys = await ticket(null);
    for (const t of [theirs, nobodys]) expect([403, 404]).toContain((await dev.post('/proposals', form(t))).status);
    expect((await dev.post('/proposals', form(mine, { ticketId: null }))).status).toBe(403);
    const p = await make(dev, mine, { serviceId });
    expect((await dev.get(`/proposals/${p.id}`)).body).toMatchObject({ status: 'DRAFT', editable: true, deletable: false, next: ['SENT', 'CANCELLED'], payments: null, service: { id: serviceId }, internalNotes: 'SECRET effort 3d' });
    expect((await dev.patch(`/proposals/${p.id}`, { ticketId: theirs.id })).status).toBe(403);
    expect((await dev.patch(`/proposals/${p.id}`, { ticketId: null })).status).toBe(403);
    expect((await dev.patch(`/proposals/${p.id}`, { ticketId: mine.id, estimatedPrice: 2600 })).status).toBe(200);
    // Seeing every ticket does not widen it.
    await admin.patch(`/roles/${devRoleId}`, { permissions: [...DEV, 'tickets.propose', 'tickets.view_all'] });
    expect((await dev.get(`/tickets/${theirs.id}`)).body.proposals).toBeNull();
    expect((await dev.post('/proposals', form(theirs))).status).toBe(403);
    await admin.patch(`/roles/${devRoleId}`, { permissions: [...DEV, 'tickets.propose'] });
  });

  it('never Sales, whatever is asked for', async () => {
    for (const x of ['tickets.propose', 'services.view', 'services.create', 'services.manage'] as const)
      expect((await admin.patch(`/roles/${salesRoleId}`, { permissions: [...SALES, x] })).status, x).toBe(400);
    const t = await ticket(devId), p = await make(dev, t);
    for (const r of [await sales.get('/services'), await sales.get(`/proposals/${p.id}`), await sales.post('/proposals', form(t)), await sales.patch(`/proposals/${p.id}`, { title: 'X' }), await status(sales, p.id, 'SENT'), await sales.delete(`/proposals/${p.id}`).send({ confirm: true })]) expect(r.status).toBe(403);
  });
});

describe('what it does not open', () => {
  it('no one else\'s proposals, the catalogue, payments, fees or estimates', async () => {
    const t = await ticket(devId);
    const byAdmin = await make(admin, t, { title: 'Commercial offer', estimatedPrice: 99999 });
    const own = await make(dev, t);
    await prisma.ticket.update({ where: { id: t.id }, data: { estimateAmount: 4321, estimateCurrency: 'INR', estimateNote: 'Rough' } });
    const r = await dev.get(`/tickets/${t.id}`);
    expect(r.body.proposals.map((x: { id: string }) => x.id)).toEqual([own.id]);
    expect(r.body).toMatchObject({ estimateAmount: null, fees: [], feesAllowed: false });
    expect(r.text).not.toMatch(/Commercial offer|99999|4321|Rough/);
    expect(r.body.activity.map((x: { type: string }) => x.type)).toContain('PROPOSAL_CREATED');
    for (const x of [await dev.get(`/proposals/${byAdmin.id}`), await dev.patch(`/proposals/${byAdmin.id}`, { title: 'X' }), await status(dev, byAdmin.id, 'SENT'), await dev.post(`/proposals/${byAdmin.id}/resend`)]) expect(x.status).toBe(404);
    for (const url of ['/proposals', '/payments', '/payments/fees']) expect((await dev.get(url)).status, url).toBe(403);
    for (const x of [await dev.post('/proposals/sync-socialsell', { dryRun: true }), await dev.post('/services', { name: 'X' }), await dev.patch(`/services/${serviceId}`, { basePrice: 1 }), await dev.put(`/tickets/${t.id}/estimate`, { amount: 1, currency: 'INR' }), await dev.put(`/tickets/${t.id}/status`, { status: 'AWAITING_APPROVAL' }), await dev.delete(`/proposals/${own.id}`).send({ confirm: true })]) expect(x.status).toBe(403);
    expect((await dev.get('/services')).body.map((s: { name: string }) => s.name)).toEqual(['Custom work']);
    expect((await dev.get('/dashboard')).body.proposals ?? null).toBeNull();
  });

  it('nor a proposal once its ticket is given to someone else; Admin still has it', async () => {
    const t = await ticket(devId), p = await make(dev, t);
    await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: dev2Id });
    for (const c of [dev, dev2]) { expect((await c.get(`/proposals/${p.id}`)).status).toBe(404); expect((await status(c, p.id, 'SENT')).status).toBe(404); }
    expect((await dev2.get(`/tickets/${t.id}`)).body.proposals).toEqual([]);
    expect((await admin.get(`/proposals/${p.id}`)).body).toMatchObject({ editable: true, createdBy: { id: devId } });
  });
});

describe('from draft to the customer and back', () => {
  it('sends to SocialSell, tells Admin once, and the customer\'s acceptance leads to payment as before', async () => {
    const t = await ticket(devId), p = await make(dev, t);
    const before = (await notices(adminId, 'PROPOSAL_SENT')).length;
    got = [];
    expect((await status(dev, p.id, 'SENT')).status).toBe(200);
    expect((await status(dev, p.id, 'SENT')).status).toBe(200); // a repeat changes nothing
    await deliver();
    const sent = got.filter((g) => g.type === 'proposal.sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.data).toMatchObject({ proposalId: p.id, externalTicketId: t.ref, title: 'Webhook retry queue', description: 'Queue with back-off.', amount: '2500.00', currency: 'INR', delivery: { estimatedDays: 4 }, sentBy: { type: 'agent', name: 'Dev Dana' } });
    expect(JSON.stringify(got)).not.toContain('SECRET');
    const told = await notices(adminId, 'PROPOSAL_SENT');
    expect(told).toHaveLength(before + 1);
    expect(told.at(-1)).toMatchObject({ title: 'Dev Dana sent a proposal', ticketId: t.id, proposalId: p.id });
    for (const id of [managerId, devId]) expect(await notices(id, 'PROPOSAL_SENT')).toHaveLength(0);
    expect((await dev.get(`/tickets/${t.id}`)).body).toMatchObject({ status: 'PROPOSAL_SENT', proposals: [{ id: p.id, status: 'SENT' }] });

    // The customer decides; the Developer may not do it for them.
    for (const to of ['ACCEPTED', 'REJECTED']) expect((await status(dev, p.id, to)).status, to).toBe(403);
    expect((await dev.patch(`/proposals/${p.id}`, { estimatedPrice: 1 })).status).toBe(409);
    await decide(t, p, 'ACCEPTED');
    expect((await dev.get(`/proposals/${p.id}`)).body).toMatchObject({ status: 'ACCEPTED', next: [], socialSell: { decision: { status: 'ACCEPTED', by: 'customer' } } });
    expect((await dev.get(`/tickets/${t.id}`)).body.status).toBe('IN_PROGRESS');
    for (const id of [devId, adminId]) expect((await notices(id, 'PROPOSAL_ACCEPTED')).filter((x) => x.proposalId === p.id)).toHaveLength(1);
    for (const to of ['IN_PROGRESS', 'CANCELLED']) expect((await status(dev, p.id, to)).status, to).toBe(403);

    const ids = { proposalId: p.id, ticketId: t.ref, requesterId: 'shopper-1' };
    const order = await signed('/socialsell/payments/order', ids);
    expect(order.status, order.text).toBe(200);
    const paid = await signed('/socialsell/payments/mock-checkout', { proposalId: p.id, orderId: order.body.orderId, outcome: 'success' });
    expect((await signed('/socialsell/payments/verify', { proposalId: p.id, orderId: order.body.orderId, providerPaymentId: paid.body.result.paymentId, signature: paid.body.result.signature })).status).toBe(200);
    expect(await prisma.payment.findMany({ where: { proposalId: p.id }, select: { status: true } })).toEqual([{ status: 'SUCCESSFUL' }]);
    await deliver();
    // The payment is for Admin, not for the Developer who made the proposal.
    expect((await notices(adminId, 'PAYMENT_RECEIVED')).filter((x) => x.proposalId === p.id)).toHaveLength(1);
    expect(await notices(devId, 'PAYMENT_RECEIVED')).toHaveLength(0);
    const mine = await dev.get(`/proposals/${p.id}`);
    expect(mine.body.payments).toBeNull();
    expect(mine.text).not.toMatch(/PAYMENT_|proposal\.payment|Payment of/);
    const full = (await admin.get(`/proposals/${p.id}`)).body;
    expect(full.payments).toHaveLength(1);
    expect(full.activity.map((x: { type: string }) => x.type)).toEqual(expect.arrayContaining(['PROPOSAL_CREATED', 'PROPOSAL_SENT', 'PROPOSAL_ACCEPTED', 'PAYMENT_RECEIVED']));
  });

  it('a rejected one keeps its history, and a new one can be made', async () => {
    const t = await ticket(devId), p = await make(dev, t);
    await status(dev, p.id, 'SENT');
    await decide(t, p, 'REJECTED');
    expect((await dev.get(`/tickets/${t.id}`)).body).toMatchObject({ status: 'UNDER_REVIEW', proposals: [{ id: p.id, status: 'REJECTED' }] });
    const again = await make(dev, t, { title: 'Smaller version', estimatedPrice: 900 });
    expect((await dev.get(`/tickets/${t.id}`)).body.proposals.map((x: { id: string }) => x.id)).toEqual([again.id, p.id]);
  });

  it('can be taken back, changed and sent again, or cancelled', async () => {
    const t = await ticket(devId), p = await make(dev, t);
    await status(dev, p.id, 'SENT');
    expect((await status(dev, p.id, 'DRAFT')).status).toBe(200);
    expect((await dev.patch(`/proposals/${p.id}`, { estimatedPrice: 3000 })).status).toBe(200);
    got = [];
    expect((await status(dev, p.id, 'SENT')).status).toBe(200);
    expect((await status(dev, p.id, 'CANCELLED')).status).toBe(200);
    await deliver();
    expect(got.filter((g) => g.data.proposalId === p.id).map((g) => g.type)).toEqual(expect.arrayContaining(['proposal.sent', 'proposal.withdrawn']));
  });

  it('needs a price and a description', async () => {
    const t = await ticket(devId), p = await make(dev, t, { estimatedPrice: null, description: '' });
    expect((await status(dev, p.id, 'SENT')).body.error.code).toBe('PROPOSAL_INCOMPLETE');
  });
});

describe('Admin and Manager', () => {
  it('Admin controls every proposal, and switching the permission off stops Developers at once', async () => {
    const t = await ticket(devId), p = await make(dev, t);
    expect((await admin.patch(`/proposals/${p.id}`, { estimatedPrice: 1234 })).status).toBe(200);
    await status(dev, p.id, 'SENT');
    expect((await status(admin, p.id, 'ACCEPTED')).status).toBe(200);
    const q = await make(dev, t);
    expect((await admin.patch(`/roles/${devRoleId}`, { permissions: DEV })).status).toBe(200);
    expect((await status(dev, q.id, 'SENT')).status).toBe(403);
    expect((await dev.get(`/tickets/${t.id}`)).body.proposals).toBeNull();
    expect((await admin.delete(`/proposals/${q.id}`).send({ confirm: true })).status).toBe(200);
  });

  it('a Manager\'s own proposals work as before, without the Admin notice', async () => {
    const t = await ticket(managerId), p = await make(manager, t);
    expect((await manager.get(`/proposals/${p.id}`)).body).toMatchObject({ deletable: true, payments: [], next: ['SENT', 'CANCELLED'] });
    expect((await status(manager, p.id, 'SENT')).status).toBe(200);
    expect((await notices(adminId, 'PROPOSAL_SENT')).filter((x) => x.proposalId === p.id)).toHaveLength(0);
    expect((await status(manager, p.id, 'ACCEPTED')).status).toBe(200);
  });
});
