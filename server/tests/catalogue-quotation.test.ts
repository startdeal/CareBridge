// The service catalogue sent to SocialSell, "Other / Custom Service" on tickets and update requests, and the proposal as
// the one final quotation for them, over the real signed webhooks. SocialSell is played by a local HTTP receiver.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { REQUEST_MODULE, type Permission } from '@sscc/shared';
import { config } from '../src/config.ts';
import { sign } from '../src/lib/crypto.ts';
import { deliverPending } from '../src/integration/worker.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

interface Creds { id: string; key: string; signingSecret: string }
interface Got { at: string; id: string; type: string; data: Record<string, any> }
const DEV: Permission[] = ['tickets.view', 'tickets.reply', 'tickets.change_status', 'tickets.edit', 'tickets.propose'];

let admin: Client, maker: Client, viewer: Client, dev: Client, sales: Client;
let makerId = '', devId = '', viewerId = '';
let acme: Creds, globex: Creds, companyId = '';
let got: Got[] = [], answer: (type: string) => number = () => 200;
/** SocialSell's answer to a catalogue update (its docs/carebridge-services.md): what it saved. */
const saved = (e: Omit<Got, 'at'>) => ({ received: true, duplicate: false, saved: true, outcome: e.type === 'service.deleted' ? 'service_removed' : 'service_updated', serviceId: e.data.serviceId ?? e.data.service.id });
let ss: http.Server, base = '';
let n = 0;

const signed = (c: Creds, path: string, data: object) => {
  const body = JSON.stringify(data), ts = String(Math.floor(Date.now() / 1000));
  return request(app).post(`/api/webhooks${path}`).set({ 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(c.signingSecret, ts, body) }).send(body);
};
const send = (c: Creds, type: string, data: object) => signed(c, '/socialsell', { id: `evt-cat-${++n}`, type, data });
async function receive(c: Creds, type: string, data: object) {
  const r = await send(c, type, data);
  expect(r.status, r.text).toBe(202);
  for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return;
}
async function deliver() {
  for (let i = 0; i < 50; i++) if (!(await deliverPending(10, 5_000))) return;
}
const due = () => prisma.webhookDelivery.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
const created = (ref: string, extra: object = {}, user = 'shopper-1') => ({ ticketId: ref, requester: { id: user, name: 'Kasun Perera', email: `${user}@shop.test` }, subject: `Help with ${ref}`, description: 'Please help', ...extra });
const ticketOf = (c: Creds, ref: string) => prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: c.id, sourceTicketId: ref } } });
async function raise(c: Creds, extra: object = {}, assigneeId?: string) {
  const ref = `req-${++n}`;
  await receive(c, 'ticket.created', created(ref, extra));
  const t = await ticketOf(c, ref);
  if (assigneeId) expect((await admin.put(`/tickets/${t.id}/assignee`, { assigneeId })).status).toBe(200);
  return { ...t, ref };
}
async function service(body: Record<string, unknown>) {
  const r = await admin.post('/services', body);
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}
const offer = (t: { id: string; customerId: string }, extra: object = {}) => ({ customerId: t.customerId, ticketId: t.id, title: 'Loyalty wallet', description: 'Points on every order, with a page to spend them.', currency: 'INR', estimatedDays: 14, ...extra });
const status = (by: Client, id: string, to: string) => by.put(`/proposals/${id}/status`, { status: to });
const ofType = (type: string) => got.filter((g) => g.type === type);

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  const m = await makeUser('Max Maker', (await makeRole('Quotes', ['customers.view', 'customers.view_all', 'tickets.view', 'tickets.view_all', 'services.view', 'services.create'])).id);
  const v = await makeUser('Vic Viewer', (await makeRole('Looks', ['customers.view', 'customers.view_all', 'tickets.view', 'tickets.view_all', 'tickets.edit', 'services.view'])).id);
  [makerId, viewerId] = [m.id, v.id];
  const role = async (name: string, type: string, permissions: Permission[]) => (await admin.post('/roles', { name, description: '', type, permissions })).body.id as string;
  const d = await makeUser('Dev Dana', await role('Developer', 'DEVELOPER', DEV)); devId = d.id;
  const s = await makeUser('Sana Sales', await role('Sales', 'SALES', ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit']));
  [maker, viewer, dev, sales] = await Promise.all([signIn(m), signIn(v), signIn(d), signIn(s)]);
  ss = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8').on('data', (c: string) => { raw += c; }).on('end', () => {
      const e = JSON.parse(raw) as Omit<Got, 'at'>, code = answer(e.type);
      if (code === 200) got.push({ at: req.url!, ...e });
      res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(e.type.startsWith('service.') ? saved(e) : { received: true }));
    });
  });
  await new Promise<void>((ok) => ss.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(ss.address() as AddressInfo).port}`;
  Object.assign(config.payments, { provider: 'mock', mode: 'test' });
  const connect = async (company: string) => {
    companyId = (await admin.post('/companies', { name: company })).body.id;
    return (await admin.post(`/companies/${companyId}/installations`, { name: 'Main', ratePerMinute: 6000, outboundUrl: `${base}/${company}` })).body as Creds;
  };
  acme = await connect('acme'); globex = await connect('globex');
});
afterAll(async () => { ss.closeAllConnections(); await new Promise((ok) => ss.close(ok)); });
beforeEach(async () => { answer = () => 200; await due(); await deliver(); got = []; });

describe('service catalogue in SocialSell', () => {
  it('sends a new service, each change, a deactivation and a deletion to every connected installation, in order', async () => {
    const id = await service({ name: 'Chatbot setup', category: 'Automation', description: 'A bot for orders', basePrice: 15000, currency: 'INR', estimatedDays: 7 });
    await deliver();
    expect(got.map((g) => g.at).sort()).toEqual(['/acme', '/globex']);
    expect(got[0]).toMatchObject({ type: 'service.updated', data: { service: { id, name: 'Chatbot setup', category: 'Automation', description: 'A bot for orders', basePrice: '15000.00', price: '15000.00', currency: 'INR', estimatedDays: 7, deliveryDays: 7, isActive: true, deletedAt: null } } });
    got = [];
    expect((await admin.patch(`/services/${id}`, { basePrice: 17500.5, estimatedDays: 9 })).status).toBe(200);
    expect((await admin.patch(`/services/${id}`, { isActive: false })).status).toBe(200);
    await deliver();
    const mine = got.filter((g) => g.at === '/acme').map((g) => g.data.service);
    expect(mine).toEqual([expect.objectContaining({ id, price: '17500.50', deliveryDays: 9, isActive: true }), expect.objectContaining({ id, price: '17500.50', isActive: false })]);
    expect(Date.parse(mine[1].updatedAt)).toBeGreaterThanOrEqual(Date.parse(mine[0].updatedAt));
    got = [];
    // Saving without a change sends nothing.
    await admin.patch(`/services/${id}`, { isActive: false, name: 'Chatbot setup', basePrice: 17500.5 });
    await deliver();
    expect(got).toEqual([]);
    expect((await admin.delete(`/services/${id}`)).status).toBe(200);
    await deliver();
    expect(got).toHaveLength(2);
    expect(got[0]).toMatchObject({ type: 'service.deleted', data: { serviceId: id, deletedAt: expect.any(String), service: { id, serviceId: id, isActive: false, deletedAt: expect.any(String) } } });
  });

  it('a deactivation is not held back by an earlier update waiting for a later retry, which it replaces', async () => {
    const id = await service({ name: 'Retry service' });
    answer = () => 503;
    await deliver();
    await prisma.webhookDelivery.updateMany({ where: { event: { serviceId: id } }, data: { nextAttemptAt: new Date(Date.now() + 6 * 3600_000) } });
    answer = () => 200;
    await deliver();
    expect(got).toEqual([]);
    await admin.patch(`/services/${id}`, { isActive: false });
    await deliver();
    expect(got.filter((g) => g.at === '/globex').map((g) => g.data.service.isActive)).toEqual([false]);
    expect(await prisma.webhookDelivery.count({ where: { event: { serviceId: id }, status: 'FAILED', lastError: 'Replaced by a newer copy of this service' } })).toBe(2);
  });

  it('refuses the same name in other capitals or spacing, also when both are saved at once', async () => {
    const id = await service({ name: 'Data import' });
    for (const name of ['data IMPORT', '  Data   import ']) expect((await admin.post('/services', { name })).status, name).toBe(409);
    const other = await service({ name: 'Data export' });
    expect((await admin.patch(`/services/${other}`, { name: 'DATA IMPORT' })).status).toBe(409);
    expect((await admin.patch(`/services/${id}`, { name: 'Data Import' })).status).toBe(200); // its own name
    const r = await Promise.all(['Twin', 'twin', 'TWIN'].map((name) => admin.post('/services', { name })));
    expect(r.map((x) => x.status).sort()).toEqual([201, 409, 409]);
  });

  it('an admin sends the whole catalogue again; what is already waiting is not queued twice', async () => {
    const total = await prisma.service.count();
    for (const c of [maker, viewer, dev, sales]) expect((await c.post('/services/sync-socialsell')).status).toBe(403);
    expect((await admin.post('/services/sync-socialsell')).body).toEqual({ services: total, installations: 2, queued: total * 2 });
    expect((await admin.post('/services/sync-socialsell')).body.queued).toBe(0);
    await deliver();
    expect(new Set(got.filter((g) => g.at === '/acme').map((g) => g.data.service.id)).size).toBe(total);
    expect(got).toHaveLength(total * 2);
  });

  it('a new, reactivated or moved installation gets the whole catalogue; a disabled one gets nothing meanwhile', async () => {
    const total = await prisma.service.count();
    const late = (await admin.post(`/companies/${companyId}/installations`, { name: 'Late' })).body.id as string;
    await deliver();
    expect(got).toEqual([]);
    await admin.patch(`/installations/${late}`, { outboundUrl: `${base}/late` });
    await deliver();
    expect(got.map((g) => g.at)).toEqual(Array(total).fill('/late'));
    got = [];
    await admin.patch(`/installations/${late}`, { isActive: false });
    const id = await service({ name: 'While away' });
    await deliver();
    expect(got.map((g) => g.at).sort()).toEqual(['/acme', '/globex']);
    got = [];
    await admin.patch(`/installations/${late}`, { isActive: true });
    await deliver();
    expect(got.every((g) => g.at === '/late') && got.some((g) => g.data.service.id === id)).toBe(true);
    expect(got).toHaveLength(total + 1);
    await admin.patch(`/installations/${late}`, { outboundUrl: '' });
  });
});

describe('a deleted service in SocialSell', () => {
  it('its deletion waits for an installation that is switched off, and is delivered when it is back', async () => {
    const id = await service({ name: 'Gone meanwhile' });
    await deliver(); got = [];
    expect((await admin.patch(`/installations/${globex.id}`, { isActive: false })).status).toBe(200);
    expect((await admin.delete(`/services/${id}`)).status).toBe(200);
    await deliver();
    expect(got.map((g) => [g.at, g.type])).toEqual([['/acme', 'service.deleted']]);
    got = [];
    expect((await admin.patch(`/installations/${globex.id}`, { isActive: true })).status).toBe(200);
    await deliver();
    expect(got.filter((g) => g.data.service.id === id).map((g) => [g.at, g.type])).toEqual([['/globex', 'service.deleted']]);
  });

  it('a deletion that was given up on is sent again with the catalogue, once', async () => {
    const id = await service({ name: 'Refused deletion' });
    await deliver();
    answer = () => 503;
    await admin.delete(`/services/${id}`);
    await deliver();
    await prisma.webhookDelivery.updateMany({ where: { event: { serviceId: id }, status: 'PENDING' }, data: { status: 'FAILED', attempts: 8 } });
    answer = () => 200; got = [];
    const total = await prisma.service.count();
    expect((await admin.post('/services/sync-socialsell')).body).toEqual({ services: total, installations: 2, queued: total * 2 + 2 });
    await deliver();
    expect(got.filter((g) => g.data.service.id === id).map((g) => [g.at, g.type]).sort()).toEqual([['/acme', 'service.deleted'], ['/globex', 'service.deleted']]);
    expect((await admin.post('/services/sync-socialsell')).body.queued).toBe(total * 2);
  });
});

describe('what a catalogue update may carry', () => {
  it('the database refuses one about a customer, and an event about nobody', async () => {
    const t = await raise(acme), id = (await prisma.service.findFirstOrThrow()).id;
    for (const data of [{ type: 'service.updated', serviceId: id, customerId: t.customerId }, { type: 'ticket.closed', serviceId: id }, { type: 'ticket.closed' }]) await expect(prisma.outboundEvent.create({ data: { ...data, payload: {} } })).rejects.toThrow();
    // A ticket's event still goes only to the installation it came from.
    const e = await prisma.outboundEvent.create({ data: { type: 'ticket.closed', customerId: t.customerId, ticketId: t.id, payload: {} } });
    await expect(prisma.webhookDelivery.create({ data: { eventId: e.id, installationId: globex.id } })).rejects.toThrow(/not about a ticket/);
  });
});

describe('the service a customer asks for', () => {
  const customService = { name: 'Loyalty wallet', description: 'Points on every order. password: hunter2hunter2' };

  it.each([['ticket', ''], ['update request', REQUEST_MODULE]])('shows Other / Custom Service on a %s, without a price', async (_what, module) => {
    const t = await raise(acme, { module, customService });
    const r = (await admin.get(`/tickets/${t.number}`)).body;
    expect(r).toMatchObject({ module, service: null, customServiceName: 'Loyalty wallet', proposals: [], fees: [] });
    expect(r.customServiceDescription).toContain('Points on every order.');
    expect(r.customServiceDescription).not.toContain('hunter2');
  });

  it('keeps a catalogue service, and the ticket even when that service is gone', async () => {
    const id = await service({ name: 'Store audit', basePrice: 900 });
    const t = await raise(acme, { serviceId: id });
    expect((await admin.get(`/tickets/${t.number}`)).body.service).toEqual({ id, name: 'Store audit', isActive: true });
    expect((await admin.delete(`/services/${id}`)).status).toBe(409); // a customer asked for it
    const gone = await raise(acme, { serviceId: 'no-longer-there' });
    expect(gone).toMatchObject({ serviceId: null, customServiceName: '' });
  });

  it('follows an edit, and an edit that does not mention it leaves it alone', async () => {
    const t = await raise(acme, { customService });
    const edit = (extra: object) => receive(acme, 'ticket.updated', { ticketId: t.ref, subject: 'S', description: 'D', category: 'SUPPORT', priority: 'NORMAL', module: '', updatedAt: new Date(Date.now() + ++n * 1000).toISOString(), ...extra });
    await edit({});
    expect(await ticketOf(acme, t.ref)).toMatchObject({ subject: 'S', customServiceName: 'Loyalty wallet' });
    await edit({ customService: { name: 'Gift cards' } });
    expect(await ticketOf(acme, t.ref)).toMatchObject({ customServiceName: 'Gift cards', customServiceDescription: '' });
    await edit({ customService: null, serviceId: null });
    expect(await ticketOf(acme, t.ref)).toMatchObject({ customServiceName: '', serviceId: null });
  });

  it('refuses both at once, a price, and an empty name', async () => {
    const bad = [{ serviceId: 'x', customService }, { customService: { ...customService, price: 10 } }, { customService: { name: ' ' } }];
    for (const extra of bad) expect((await send(acme, 'ticket.created', created(`bad-${++n}`, extra))).status).toBe(400);
  });
});

describe('the final quotation', () => {
  it.each([['ticket', ''], ['update request', REQUEST_MODULE]])('a custom service on a %s: priced by staff, sent, accepted and paid once the provider confirms', async (_what, module) => {
    const t = await raise(acme, { module, customService: { name: 'Loyalty wallet', description: 'Points' } }, devId);
    await deliver(); got = [];
    const made = await maker.post('/proposals', offer(t, { customServiceName: 'Loyalty wallet' }));
    expect(made.status, made.text).toBe(201);
    const p = made.body as { id: string; number: string };
    expect((await maker.get(`/proposals/${p.id}`)).body).toMatchObject({ service: null, customServiceName: 'Loyalty wallet', estimatedPrice: null, status: 'DRAFT' });
    // No price is made up for it: it cannot be sent until someone enters one.
    const early = await status(maker, p.id, 'SENT');
    expect([early.status, early.body.error.code]).toEqual([422, 'PROPOSAL_INCOMPLETE']);
    expect((await maker.patch(`/proposals/${p.id}`, { estimatedPrice: 24000 })).status).toBe(200);
    expect((await status(maker, p.id, 'SENT')).status).toBe(200);
    await deliver();
    // Only to the customer's own installation, for the request they made.
    const sent = ofType('proposal.sent');
    expect(sent.map((g) => g.at)).toEqual(['/acme']);
    expect(sent[0]!.data).toMatchObject({ proposalId: p.id, ticketId: t.id, externalTicketId: t.ref, requesterId: 'shopper-1', service: 'Loyalty wallet', serviceId: null, customService: { name: 'Loyalty wallet' }, title: 'Loyalty wallet', amount: '24000.00', currency: 'INR', delivery: { estimatedDays: 14 } });
    const ids = { proposalId: p.id, requesterId: 'shopper-1' };
    expect((await signed(acme, '/socialsell/payments/order', ids)).status).toBe(409); // not before it is accepted
    await receive(globex, 'proposal.accepted', { proposalId: p.id });
    expect((await prisma.proposal.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('SENT'); // another company cannot
    await receive(acme, 'proposal.accepted', { ...ids, ticketId: t.ref, decision: 'ACCEPTED', amount: '24000.00', currency: 'INR' });
    expect((await admin.get(`/proposals/${p.id}`)).body).toMatchObject({ status: 'ACCEPTED', payments: [] });
    const order = await signed(acme, '/socialsell/payments/order', ids);
    expect(order.status, order.text).toBeLessThan(300);
    const payment = () => prisma.payment.findFirstOrThrow({ where: { proposalId: p.id } });
    expect((await payment()).status).toBe('PENDING');
    // A made-up confirmation changes nothing.
    expect((await signed(acme, '/socialsell/payments/verify', { ...ids, orderId: order.body.orderId, providerPaymentId: 'pay_forged', signature: 'f'.repeat(64) })).status).toBeGreaterThanOrEqual(400);
    expect((await payment()).status).toBe('PENDING');
    const paid = await signed(acme, '/socialsell/payments/mock-checkout', { proposalId: p.id, orderId: order.body.orderId, outcome: 'success' });
    expect((await signed(acme, '/socialsell/payments/verify', { ...ids, orderId: order.body.orderId, providerPaymentId: paid.body.result.paymentId, signature: paid.body.result.signature })).status).toBe(200);
    expect(await payment()).toMatchObject({ status: 'SUCCESSFUL' });
    await deliver();
    expect(ofType('proposal.payment.updated').at(-1)!.data).toMatchObject({ proposalId: p.id, payment: { status: 'SUCCESSFUL', amount: '24000.00' } });
  });

  it('a rejection comes back too, and the new version keeps the custom service', async () => {
    const t = await raise(acme, { customService: { name: 'Gift cards' } });
    const p = (await admin.post('/proposals', offer(t, { customServiceName: 'Gift cards', estimatedPrice: 5000 }))).body;
    await status(admin, p.id, 'SENT'); await deliver();
    await receive(acme, 'proposal.rejected', { proposalId: p.id, ticketId: t.ref, reason: 'Too much' });
    expect((await admin.get(`/proposals/${p.id}`)).body.status).toBe('REJECTED');
    const next = (await status(admin, p.id, 'DRAFT')).body;
    expect(next.created).toBe(true);
    expect((await admin.get(`/proposals/${next.id}`)).body).toMatchObject({ customServiceName: 'Gift cards', status: 'DRAFT' });
  });

  it('a catalogue service or a custom one, never both; changing to custom drops the catalogue price', async () => {
    const id = await service({ name: 'Theme design', basePrice: 8000, currency: 'INR' }), off = await service({ name: 'Old theme', isActive: false });
    const t = await raise(acme);
    const p = (await admin.post('/proposals', offer(t, { serviceId: id, customServiceName: 'Ignored', estimatedPrice: 8000 }))).body;
    const view = async () => (await admin.get(`/proposals/${p.id}`)).body;
    expect(await view()).toMatchObject({ service: { id }, customServiceName: '', estimatedPrice: '8000' });
    expect((await admin.patch(`/proposals/${p.id}`, { serviceId: null, customServiceName: 'Own theme' })).status).toBe(200);
    expect(await view()).toMatchObject({ service: null, customServiceName: 'Own theme', estimatedPrice: null });
    // A deactivated service cannot be newly offered, but stays on the proposals that have it.
    for (const r of [await admin.post('/proposals', offer(t, { serviceId: off })), await admin.patch(`/proposals/${p.id}`, { serviceId: off })]) expect(r.status).toBe(400);
    await admin.patch(`/proposals/${p.id}`, { serviceId: id }); await admin.patch(`/services/${id}`, { isActive: false });
    expect((await admin.patch(`/proposals/${p.id}`, { serviceId: id, title: 'Theme' })).status).toBe(200);
  });

  it('only with permission to make proposals: not by viewers, unassigned Developers or Sales', async () => {
    const t = await raise(acme, { customService: { name: 'Loyalty wallet' } }, viewerId);
    const body = offer(t, { customServiceName: 'Loyalty wallet', estimatedPrice: 100 });
    for (const [who, c] of Object.entries({ viewer, dev, sales })) expect((await c.post('/proposals', body)).status, who).toBeGreaterThanOrEqual(403);
    const p = (await maker.post('/proposals', body)).body;
    expect(await prisma.proposal.count({ where: { ticketId: t.id } })).toBe(1);
    // The viewer sees it, and the ticket is theirs, but that alone allows no change.
    expect((await viewer.get(`/proposals/${p.id}`)).body).toMatchObject({ editable: false, deletable: false, next: [] });
    for (const c of [viewer, dev, sales]) {
      for (const r of [await c.patch(`/proposals/${p.id}`, { estimatedPrice: 1 }), await status(c, p.id, 'SENT'), await c.delete(`/proposals/${p.id}`).send({ confirm: true })]) expect([403, 404]).toContain(r.status);
      for (const r of [await c.post('/services', { name: 'Mine' }), await c.post(`/tickets/${t.number}/fees`, { supportFeeId: 'x' })]) expect([403, 404]).toContain(r.status);
    }
    expect(await prisma.proposal.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: 'DRAFT', createdById: makerId, deletedAt: null });
    expect((await maker.patch(`/services/${await service({ name: 'Priced', basePrice: 5 })}`, { basePrice: 1 })).status).toBe(403);
    // Admin may change and send anyone's.
    expect((await admin.patch(`/proposals/${p.id}`, { estimatedPrice: 150 })).status).toBe(200);
    expect((await status(admin, p.id, 'SENT')).status).toBe(200);
  });
});
