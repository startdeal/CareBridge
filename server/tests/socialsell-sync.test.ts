// Keeping SocialSell in step: a catalogue update counts as delivered only when SocialSell says it saved the service, failed
// updates can be sent again without replaying old values, payment records are re-sent without a new order, and
// SocialSell's `service` field and support replies are taken in. SocialSell is played by a local HTTP receiver that
// answers as its docs/carebridge-services.md says.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Permission } from '@sscc/shared';
import { config } from '../src/config.ts';
import { sign } from '../src/lib/crypto.ts';
import { deliverPending, MAX_ATTEMPTS } from '../src/integration/worker.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

interface Creds { id: string; key: string; signingSecret: string }
interface Got { id: string; type: string; sequence: string; data: Record<string, any> }
type Answer = [number, unknown];
const saved = (e: Got, outcome = 'service_updated'): Answer => [200, { received: true, duplicate: false, saved: outcome !== 'service_not_found', outcome, serviceId: e.data.serviceId ?? e.data.service.id }];
const normal = (e: Got): Answer => (e.type.startsWith('service.') ? saved(e) : [200, { received: true }]);

let admin: Client, others: Record<string, Client>, c: Creds, ss: http.Server;
let got: Got[] = [], answer = normal, n = 0;

const signed = (path: string, data: object) => {
  const body = JSON.stringify(data), ts = String(Math.floor(Date.now() / 1000));
  return request(app).post(`/api/webhooks${path}`).set({ 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(c.signingSecret, ts, body) }).send(body);
};
const send = (type: string, data: object, id = `evt-sync-${++n}`) => signed('/socialsell', { id, type, data });
const process = async () => { for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return; };
async function receive(type: string, data: object, id?: string) { const r = await send(type, data, id); expect(r.status, r.text).toBe(202); await process(); return r.body as { duplicate: boolean }; }
const deliver = async () => { for (let i = 0; i < 50; i++) if (!(await deliverPending(10, 5_000))) return; };
const due = () => prisma.webhookDelivery.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
const later = (where: object) => prisma.webhookDelivery.updateMany({ where, data: { nextAttemptAt: new Date(Date.now() + 6 * 3600_000) } });
const ticketOf = (ref: string) => prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: c.id, sourceTicketId: ref } } });
const created = (ref: string, extra: object = {}) => ({ ticketId: ref, requester: { id: 'shopper-1', name: 'Kasun Perera', email: 'kasun@shop.test' }, subject: `Help with ${ref}`, description: 'Please help', ...extra });
async function raise(extra: object = {}) { const ref = `sync-${++n}`; await receive('ticket.created', created(ref, extra)); return { ...(await ticketOf(ref)), ref }; }
async function service(body: object) { const r = await admin.post('/services', body); expect(r.status, r.text).toBe(201); return r.body.id as string; }
const deliveriesOf = (serviceId: string) => prisma.webhookDelivery.findMany({ where: { event: { serviceId } }, orderBy: { event: { seq: 'asc' } }, include: { event: true } });
const listed = async (status: string) => (await admin.get(`/webhook-monitor/deliveries?pageSize=100${status && `&status=${status}`}`)).body.items as { id: string; status: string; superseded: boolean; confirmed: boolean; event: { type: string; about: string | null } }[];
/** An accepted proposal the customer paid for in SocialSell, through the mock provider. */
async function paidProposal() {
  const t = await raise();
  const p = (await admin.post('/proposals', { customerId: t.customerId, ticketId: t.id, title: 'Work', description: 'Do it', estimatedPrice: 5000, currency: 'INR' })).body as { id: string; number: string };
  await admin.put(`/proposals/${p.id}/status`, { status: 'SENT' });
  await receive('proposal.accepted', { proposalId: p.id });
  const ids = { proposalId: p.id, requesterId: 'shopper-1' };
  const order = await signed('/socialsell/payments/order', ids);
  const paid = await signed('/socialsell/payments/mock-checkout', { proposalId: p.id, orderId: order.body.orderId, outcome: 'success' });
  expect((await signed('/socialsell/payments/verify', { ...ids, orderId: order.body.orderId, providerPaymentId: paid.body.result.paymentId, signature: paid.body.result.signature })).status).toBe(200);
  return { ...p, ids };
}

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  const role = async (name: string, type: string, permissions: Permission[]) => (await admin.post('/roles', { name, description: '', type, permissions })).body.id as string;
  const [manager, dev, sales] = await Promise.all([
    makeRole('Manager-like', ['customers.view', 'customers.view_all', 'tickets.view', 'tickets.view_all', 'services.view', 'services.create', 'services.manage']).then((r) => makeUser('Mia Manager', r.id)),
    role('Developer', 'DEVELOPER', ['tickets.view', 'tickets.reply', 'tickets.change_status', 'tickets.propose']).then((id) => makeUser('Dev Dana', id)),
    role('Sales Executive', 'SALES', ['dashboard.view', 'leads.view']).then((id) => makeUser('Sana Sales', id)),
  ]);
  others = { manager: await signIn(manager), developer: await signIn(dev), sales: await signIn(sales) };
  ss = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8').on('data', (x: string) => { raw += x; }).on('end', () => {
      const e = JSON.parse(raw) as Got, [status, body] = answer(e);
      got.push(e);
      res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise<void>((ok) => ss.listen(0, '127.0.0.1', ok));
  Object.assign(config.payments, { provider: 'mock', mode: 'test' });
  const companyId = (await admin.post('/companies', { name: 'Acme' })).body.id;
  c = (await admin.post(`/companies/${companyId}/installations`, { name: 'Main', ratePerMinute: 6000, outboundUrl: `http://127.0.0.1:${(ss.address() as AddressInfo).port}/events` })).body;
});
afterAll(async () => { ss.closeAllConnections(); await new Promise((ok) => ss.close(ok)); });
beforeEach(async () => { answer = normal; await due(); await deliver(); got = []; });

describe('a catalogue update is delivered only when SocialSell saved the service', () => {
  it('has the field names SocialSell reads and the earlier ones, with equal values', async () => {
    const id = await service({ name: 'Names', basePrice: 1300, currency: 'LKR', estimatedDays: 7 }), free = await service({ name: 'No price' });
    await deliver();
    const of = (x: string) => got.find((g) => g.data.service.id === x)!.data.service;
    expect(of(id)).toMatchObject({ basePrice: '1300.00', price: '1300.00', estimatedDays: 7, deliveryDays: 7, currency: 'LKR', isActive: true });
    expect(of(free)).toMatchObject({ basePrice: null, price: null, estimatedDays: null, deliveryDays: null });
    got = [];
    await admin.delete(`/services/${id}`); await deliver();
    expect(got[0]).toMatchObject({ type: 'service.deleted', data: { serviceId: id, service: { id, serviceId: id, isActive: false } } });
    expect(got[0]!.data.deletedAt).toBe(got[0]!.data.service.deletedAt);
  });

  it.each<[string, Answer]>([
    ['an older SocialSell that only says received', [200, { received: true, duplicate: false }]], ['an empty answer', [204, '']], ['something that is not JSON', [200, 'OK']], ['JSON null', [200, 'null']],
    ['not saved', [200, { received: true, saved: false, outcome: 'something_else' }]], ['another service', [200, { saved: true, outcome: 'service_updated', serviceId: 'other' }]],
    ['503 service_not_saved', [503, { error: { code: 'service_not_saved', message: 'The service was not saved. Send it again.' } }]],
  ])('keeps trying after %s, then takes the confirmation', async (what, a) => {
    const id = await service({ name: `Unsure: ${what}` });
    answer = () => a;
    await deliver();
    const [d] = await deliveriesOf(id);
    expect(d).toMatchObject({ status: 'PENDING', attempts: 1, deliveredAt: null, lastError: expect.stringMatching(/SocialSell|answered 503/) });
    expect((await listed('RETRYING')).map((x) => x.id)).toContain(d!.id);
    answer = normal; await due(); await deliver();
    expect((await deliveriesOf(id))[0]).toMatchObject({ status: 'DELIVERED', attempts: 2, lastError: null });
    // The same event, so SocialSell can recognise it.
    expect(new Set(got.filter((g) => g.data.service.id === id).map((g) => g.id)).size).toBe(1);
    expect((await listed('DELIVERED')).find((x) => x.id === d!.id)).toMatchObject({ confirmed: true, event: { about: `Unsure: ${what}` } });
  });

  it('a refused service fails at once, tells the admins, and does not hold back the next change', async () => {
    const id = await service({ name: 'Refused' });
    answer = () => [400, { error: { code: 'service_event_invalid', message: 'The service is not valid: data.service.name' } }];
    await deliver();
    expect(await deliveriesOf(id)).toMatchObject([{ status: 'FAILED', attempts: 1, responseStatus: 400, lastError: expect.stringContaining('data.service.name') }]);
    expect(await prisma.notification.count({ where: { type: 'INTEGRATION_FAILED', body: { contains: 'data.service.name' } } })).toBe(1);
    answer = normal;
    await admin.patch(`/services/${id}`, { description: 'Better' }); await deliver();
    expect(await deliveriesOf(id)).toMatchObject([{ status: 'FAILED', lastError: 'Replaced by a newer copy of this service' }, { status: 'DELIVERED' }]);
    expect((await listed('FAILED')).filter((x) => x.event.about === 'Refused')).toEqual([]);
  });

  it('one SocialSell has a newer version of is not reported as applied, or sent over and over', async () => {
    const id = await service({ name: 'Outrun' });
    answer = (e) => saved(e, 'older_update');
    await deliver();
    expect(await deliveriesOf(id)).toMatchObject([{ status: 'FAILED', attempts: 1, lastError: expect.stringContaining('newer version') }]);
  });

  it('deleting a service SocialSell never had is done', async () => {
    const id = await service({ name: 'Never there' });
    answer = (e) => saved(e, e.type === 'service.deleted' ? 'service_not_found' : 'service_updated');
    await admin.delete(`/services/${id}`); await deliver();
    expect((await deliveriesOf(id)).at(-1)).toMatchObject({ status: 'DELIVERED', event: { type: 'service.deleted' } });
  });

  it('other updates still count as delivered with any 2xx', async () => {
    const t = await raise(); answer = () => [204, ''];
    await admin.post(`/tickets/${t.id}/replies`, { body: 'Hello' }); await deliver();
    expect(await prisma.webhookDelivery.findMany({ where: { event: { ticketId: t.id } }, select: { status: true } })).toEqual(expect.arrayContaining([{ status: 'DELIVERED' }]));
    expect(await prisma.webhookDelivery.count({ where: { event: { ticketId: t.id }, status: { not: 'DELIVERED' } } })).toBe(0);
  });
});

describe('sending the catalogue again', () => {
  const state = async () => (await admin.get('/services/sync-socialsell')).body;

  it('counts only what SocialSell confirmed, and names what failed', async () => {
    const total = await prisma.service.count();
    await admin.post('/services/sync-socialsell'); await deliver();
    expect(await state()).toMatchObject({ services: total, installations: [{ confirmed: total, waiting: 0, failed: [], notSent: 0 }] });
    const id = await service({ name: 'Being refused' });
    expect((await state()).installations[0]).toMatchObject({ confirmed: total, waiting: 1 });
    answer = () => [422, { error: { message: 'No' } }]; await deliver();
    expect((await state()).installations[0]).toMatchObject({ confirmed: total, waiting: 0, failed: [{ name: 'Being refused', error: 'The server answered 422: No' }] });
    // One marked delivered before confirmations were read (no basePrice in it) is not counted.
    const e = (await deliveriesOf(id))[0]!.event, { basePrice: _, ...old } = (e.payload as { service: Record<string, string> }).service;
    await prisma.outboundEvent.update({ where: { id: e.id }, data: { payload: { service: old } } });
    await prisma.webhookDelivery.updateMany({ where: { eventId: e.id }, data: { status: 'DELIVERED', lastError: null } });
    expect((await state()).installations[0]).toMatchObject({ confirmed: total, notSent: 1 });
  });

  it('sends every service once with its current values and never the failed old copies', async () => {
    const id = await service({ name: 'Price moved', basePrice: 100 });
    answer = () => [400, { error: { message: 'No' } }]; await deliver();
    await prisma.service.update({ where: { id }, data: { basePrice: 250 } });
    answer = normal; got = [];
    const total = await prisma.service.count(), before = await prisma.service.findMany({ orderBy: { id: 'asc' } });
    expect((await admin.post('/services/sync-socialsell')).body).toEqual({ services: total, installations: 1, queued: total });
    expect((await admin.post('/services/sync-socialsell')).body.queued).toBe(0);
    await deliver();
    expect(got).toHaveLength(total);
    expect(got.filter((g) => g.data.service.id === id).map((g) => g.data.service.basePrice)).toEqual(['250.00']);
    expect((await listed('FAILED')).filter((x) => x.event.type === 'service.updated')).toEqual([]);
    got = []; expect((await admin.post('/webhook-monitor/deliveries/retry-failed')).body.count).toBe(0); await deliver();
    expect(got).toEqual([]);
    expect(await prisma.service.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('is for admins only', async () => {
    for (const [who, x] of Object.entries(others)) {
      for (const r of [await x.get('/services/sync-socialsell'), await x.post('/services/sync-socialsell'), await x.post('/payments/sync-socialsell', { dryRun: true }), await x.post('/webhook-monitor/deliveries/retry-failed')]) expect(r.status, who).toBe(403);
    }
  });
});

describe('the delivery log', () => {
  it('retries a failed service with its current values, and refuses one that was replaced', async () => {
    const id = await service({ name: 'Second try', basePrice: 10 });
    answer = () => [400, { error: { message: 'No' } }]; await deliver();
    await prisma.service.update({ where: { id }, data: { basePrice: 20 } });
    const [failed] = await deliveriesOf(id); answer = normal; got = [];
    expect((await admin.get('/webhook-monitor')).body.outbound).toMatchObject({ failed: expect.any(Number), retrying: expect.any(Number) });
    expect((await admin.post(`/webhook-monitor/deliveries/${failed!.id}/retry`)).status).toBe(200);
    await deliver();
    expect(got.map((g) => g.data.service.basePrice)).toEqual(['20.00']);
    const again = await admin.post(`/webhook-monitor/deliveries/${failed!.id}/retry`);
    expect([again.status, again.body.error.code]).toEqual([409, 'DELIVERY_REPLACED']);
    expect((await listed('')).find((x) => x.id === failed!.id)).toMatchObject({ status: 'FAILED', superseded: true });
  });

  it('a failed update of a service deleted since is not sent', async () => {
    const id = await service({ name: 'Gone since' });
    answer = () => [400, {}]; await deliver();
    const [failed] = await deliveriesOf(id);
    await prisma.service.delete({ where: { id } });
    answer = normal; got = [];
    expect((await admin.post(`/webhook-monitor/deliveries/${failed!.id}/retry`)).status).toBe(200);
    await deliver();
    expect(got).toEqual([]);
    expect((await deliveriesOf(id))[0]).toMatchObject({ status: 'FAILED', lastError: 'Not sent: the service was deleted' });
  });

  it('sends a failed reply again unchanged, with the same event ID; a waiting one can be tried now', async () => {
    const t = await raise(); await deliver(); got = [];
    answer = () => [500, {}];
    await admin.post(`/tickets/${t.id}/replies`, { body: 'Try me' }); await deliver();
    const d = await prisma.webhookDelivery.findFirstOrThrow({ where: { event: { ticketId: t.id, type: 'ticket.reply.created' } } });
    await later({ id: d.id }); answer = normal;
    await deliver(); expect(got).toHaveLength(1);
    expect((await admin.post(`/webhook-monitor/deliveries/${d.id}/retry`)).status).toBe(200);
    await deliver(); expect(got).toHaveLength(2);
    await prisma.webhookDelivery.update({ where: { id: d.id }, data: { status: 'FAILED', attempts: MAX_ATTEMPTS, lastError: 'The server answered 500' } });
    expect((await listed('FAILED')).find((x) => x.id === d.id)?.event.about).toBe(t.number);
    await admin.post(`/webhook-monitor/deliveries/${d.id}/retry`); await deliver();
    expect(got).toHaveLength(3);
    expect(got.map((g) => [g.id, g.sequence, JSON.stringify(g.data)])).toEqual(Array(3).fill([got[0]!.id, got[0]!.sequence, JSON.stringify(got[0]!.data)]));
    expect((await admin.post(`/webhook-monitor/deliveries/${d.id}/retry`)).status).toBe(404); // delivered
  });
});

describe('payment records', () => {
  const sync = (dryRun: boolean) => admin.post('/payments/sync-socialsell', { dryRun });
  const snapshot = () => prisma.payment.findMany({ orderBy: { id: 'asc' } });

  it('are sent again as they are, without an order, a charge or a change', async () => {
    const p = await paidProposal(); await deliver();
    const before = await snapshot(), status = (await prisma.proposal.findUniqueOrThrow({ where: { id: p.id } })).status; got = [];
    const list = (await sync(true)).body;
    expect(list.queued).toContainEqual({ number: p.number, status: 'SUCCESSFUL', amount: '5000.00', currency: 'INR' });
    await deliver(); expect(got).toEqual([]); // only listed
    expect((await sync(false)).body.queued).toEqual(list.queued);
    // Pressed twice: what is on its way is not queued again.
    expect((await sync(false)).body).toMatchObject({ queued: [], waiting: list.queued.map((x: { number: string }) => x.number) });
    await deliver();
    const pay = before.find((x) => x.proposalId === p.id)!, mine = got.filter((g) => g.data.proposalId === p.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ type: 'proposal.payment.updated', data: { requesterId: 'shopper-1', payment: { id: pay.id, status: 'SUCCESSFUL', amount: '5000.00', orderId: pay.orderId, paymentId: pay.providerPaymentId, updatedAt: pay.updatedAt.toISOString() } } });
    expect(await snapshot()).toEqual(before);
    expect((await prisma.proposal.findUniqueOrThrow({ where: { id: p.id } })).status).toBe(status);
    // SocialSell reading or paying again gets the same payment, never a new order.
    expect((await signed('/socialsell/payments/status', p.ids)).body.payment).toMatchObject({ paymentId: pay.id, status: 'SUCCESSFUL', kind: 'proposal', updatedAt: pay.updatedAt.toISOString() });
    const order = await signed('/socialsell/payments/order', p.ids);
    expect([order.status, order.body.error.code]).toEqual([409, 'ALREADY_PAID']);
    expect(await snapshot()).toEqual(before);
  });

  it('a copy that failed is replaced, and an unpaid order is left out', async () => {
    const p = await paidProposal(); answer = () => [500, {}]; await deliver();
    await prisma.webhookDelivery.updateMany({ where: { event: { proposalId: p.id }, status: 'PENDING' }, data: { status: 'FAILED', attempts: MAX_ATTEMPTS } });
    answer = normal; got = [];
    await sync(false); await deliver();
    expect(got.filter((g) => g.data.proposalId === p.id && g.type === 'proposal.payment.updated').map((g) => g.data.payment.status)).toEqual(['SUCCESSFUL']);
    expect(await prisma.webhookDelivery.count({ where: { event: { proposalId: p.id, type: 'proposal.payment.updated' }, status: 'FAILED', NOT: { lastError: { startsWith: 'Replaced by' } } } })).toBe(0);
    await prisma.payment.updateMany({ where: { proposalId: p.id }, data: { status: 'PENDING' } });
    expect((await sync(true)).body.queued.map((x: { number: string }) => x.number)).not.toContain(p.number);
  });

  it('sending a proposal again does not lose a payment update that is still waiting', async () => {
    const p = await paidProposal(); answer = () => [500, {}]; await deliver(); await later({ event: { proposalId: p.id }, status: 'PENDING' });
    answer = normal; got = [];
    expect((await admin.post('/proposals/sync-socialsell', { dryRun: false })).body.queued.map((x: { number: string }) => x.number)).toContain(p.number);
    await deliver();
    expect(got.filter((g) => g.data.proposalId === p.id).map((g) => g.data.payment?.status ?? g.type)).toEqual(['proposal.sent', 'proposal.status.updated', 'SUCCESSFUL']);
  });
});

describe('the service SocialSell names on a ticket or request', () => {
  it('a catalogue service by its ID, or a custom one with its description', async () => {
    const id = await service({ name: 'Shop set-up' });
    expect(await raise({ service: { kind: 'catalogue', id, name: 'Shop set-up' } })).toMatchObject({ serviceId: id, customServiceName: '' });
    expect(await raise({ service: { kind: 'custom', name: 'Order flow', description: 'For repeat customers. password: hunter2hunter2' } }))
      .toMatchObject({ serviceId: null, customServiceName: 'Order flow', customServiceDescription: expect.stringMatching(/^For repeat customers\.(?!.*hunter2)/) });
    // One CareBridge does not have never costs the request.
    expect(await raise({ service: { kind: 'catalogue', name: 'Unknown' } })).toMatchObject({ serviceId: null, customServiceName: '' });
    expect(await raise({ service: { kind: 'catalogue', id: 'gone', name: 'Gone' } })).toMatchObject({ serviceId: null });
  });

  it('follows an edit; one without a service leaves it alone', async () => {
    const id = await service({ name: 'Audit of shop' }), t = await raise({ service: { kind: 'custom', name: 'Order flow', description: 'x' } });
    const edit = (extra: object) => receive('ticket.updated', { ticketId: t.ref, subject: 'S', description: 'D', category: 'SUPPORT', priority: 'NORMAL', module: '', updatedAt: new Date(Date.now() + ++n * 1000).toISOString(), ...extra });
    await edit({}); expect(await ticketOf(t.ref)).toMatchObject({ customServiceName: 'Order flow' });
    await edit({ service: { kind: 'catalogue', id, name: 'Audit of shop' } }); expect(await ticketOf(t.ref)).toMatchObject({ serviceId: id, customServiceName: '' });
    await edit({ service: null }); expect(await ticketOf(t.ref)).toMatchObject({ serviceId: null, customServiceName: '' });
  });

  it('refuses an unknown kind, a price, or two choices', async () => {
    for (const extra of [{ service: { kind: 'other', name: 'x' } }, { service: { kind: 'custom', name: 'x', price: 1 } }, { service: { kind: 'custom', name: 'x' }, serviceId: 'y' }]) expect((await send('ticket.created', created(`bad-${++n}`, extra))).status).toBe(400);
  });

  it('goes back as data with the proposal', async () => {
    const id = await service({ name: 'Theme' }), t = await raise(); await deliver(); got = [];
    for (const extra of [{ serviceId: id }, { customServiceName: 'Own theme' }]) {
      const p = (await admin.post('/proposals', { customerId: t.customerId, ticketId: t.id, title: 'T', description: 'D', estimatedPrice: 10, currency: 'INR', ...extra })).body;
      await admin.put(`/proposals/${p.id}/status`, { status: 'SENT' });
    }
    await deliver();
    expect(got.filter((g) => g.type === 'proposal.sent').map((g) => [g.data.service, g.data.serviceId, g.data.customService]).sort()).toEqual([['Own theme', null, { name: 'Own theme' }], ['Theme', id, null]]);
  });
});

describe('a support reply SocialSell sends again', () => {
  it('is kept once, word for word, with its author and time, and the files stay', async () => {
    const t = await raise(), message = '  Hello,\n\nplease see "the note" <b>below</b> – ඔව්.', event = '5b2f2d5e-3f0e-4f6b-9c39-0d5f2b0d3a11';
    const file = { id: 'file-1', fileName: 'note.txt', contentType: 'text/plain', size: 5, sha256: '', content: Buffer.from('notes').toString('base64') };
    file.sha256 = (await import('node:crypto')).createHash('sha256').update('notes').digest('hex');
    expect((await signed('/socialsell/attachments', { ticketId: t.ref, requesterId: 'shopper-1', attachment: file })).status).toBeLessThan(300);
    const files = await prisma.attachment.findMany({ where: { ticketId: t.id } }), status = t.status;
    const data = { ticketId: t.ref, reply: { id: 'reply-1', message, createdAt: '2026-12-28T06:55:58.223Z', author: { id: 'admin-1', name: 'SocialSell support', email: '' }, authorRole: 'support' } };
    await receive('ticket.reply.created', data, event);
    expect((await receive('ticket.reply.created', data, event)).duplicate).toBe(true); // the same event again
    await receive('ticket.reply.created', data); // or as a new event about the same reply
    const kept = await prisma.ticketReply.findMany({ where: { ticketId: t.id } });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ externalRef: 'reply-1', authorName: 'SocialSell support', createdAt: new Date('2026-12-28T06:55:58.223Z') });
    expect(kept[0]!.body.trim()).toBe(message.trim());
    expect(await prisma.attachment.findMany({ where: { ticketId: t.id } })).toEqual(files);
    expect((await ticketOf(t.ref)).status).toBe(status);
    await deliver(); expect(got.filter((g) => g.type === 'ticket.reply.created')).toEqual([]); // not sent back
  });
});
