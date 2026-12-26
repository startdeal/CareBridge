// Fixes from the December 2026 review: replies and reminders that reached nobody, customers and leads of people who left,
// sales figures, workload figures, failures nobody was told about, and corrected resolutions.
import { beforeAll, describe, expect, it } from 'vitest';
import { deliverPending, MAX_ATTEMPTS } from '../src/integration/worker.ts';
import { sendDueFollowUps } from '../src/services/leads.ts';
import { sendSlaReminders } from '../src/services/sla.ts';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

const H = 3_600_000, DAY = 24 * H;
type U = { id: string; email: string };
let admin: Client, sam: Client;
let ada: U, mo: U, dina: U, samU: U, sara: U, gus: U;
let customerId = '', n = 0;

const off = (u: U) => admin.patch(`/users/${u.id}`, { isActive: false });
const on = (u: U) => admin.patch(`/users/${u.id}`, { isActive: true });
async function ticket(o: object = {}) {
  const r = await admin.post('/tickets', { customerId, subject: `Ticket ${++n}`, description: 'Details', ...o });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; number: string };
}
const told = async (type: string, ticketId: string) => (await prisma.notification.findMany({ where: { type, ticketId } })).map((x) => x.userId).sort();
const customerWrites = async (id: string) => { const r = await admin.post(`/tickets/${id}/replies`, { body: 'Any news?', fromCustomer: true }); expect(r.status, r.text).toBe(201); };

beforeAll(async () => {
  const R = await reset();
  ada = await makeUser('Ada Admin', R.admin.id); admin = await signIn(ada);
  mo = await makeUser('Mo Manager', R.manager.id);
  dina = await makeUser('Dina Dev', (await makeRole('Developer', ['dashboard.view', 'tickets.view', 'tickets.reply'])).id);
  const sales = (await admin.post('/roles', { name: 'Sales', description: '', type: 'SALES', permissions: ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert', 'customers.view'] })).body.id as string;
  samU = await makeUser('Sam Sales', sales); sam = await signIn(samU);
  sara = await makeUser('Sara Sales', sales);
  gus = await makeUser('Gus Gone', R.manager.id);
  customerId = (await admin.post('/customers', { name: 'Acme Owner', company: 'Acme', email: 'owner@acme.test' })).body.id;
});

describe('tickets of someone who can no longer work on them', () => {
  it('tell the people who can assign when the customer replies or the deadline is near', async () => {
    const t = await ticket({ assigneeId: dina.id });
    const root = await makeUser('Root Admin', (await prisma.user.findUniqueOrThrow({ where: { id: ada.id } })).roleId); // the one who logs a reply is not told of it
    await customerWrites(t.id);
    expect(await told('CUSTOMER_REPLIED', t.id)).toEqual([dina.id]); // at work: only the person on it
    expect((await off(dina)).status).toBe(200);
    await customerWrites(t.id);
    expect(await told('CUSTOMER_REPLIED', t.id)).toEqual(expect.arrayContaining([root.id]));
    // Due soon: the same people, not the one who left.
    await prisma.ticket.update({ where: { id: t.id }, data: { priority: 'NORMAL', createdAt: new Date(Date.now() - H) } });
    const s = (await admin.get(`/tickets/${t.number}`)).body.sla;
    await sendSlaReminders(new Date(Date.parse(s.dueAt) - H / 2));
    const due = await told('TICKET_DUE_SOON', t.id);
    expect(due).toContain(ada.id);
    expect(due).not.toContain(dina.id);
    expect((await on(dina)).status).toBe(200);
  });
});

describe('customers of an account manager who left', () => {
  it('can still be edited, keeping that manager; choosing someone who left is refused', async () => {
    const c = (await admin.post('/customers', { name: 'Old Friend', email: 'old@friend.test', accountManagerId: gus.id })).body.id as string;
    await off(gus);
    const r = await admin.patch(`/customers/${c}`, { name: 'Old Friend Ltd', phone: '+91 90000 22222', accountManagerId: gus.id });
    expect(r.status, r.text).toBe(200);
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: c } })).toMatchObject({ name: 'Old Friend Ltd', accountManagerId: gus.id });
    expect((await admin.patch(`/customers/${customerId}`, { accountManagerId: gus.id })).status).toBe(400);
    expect((await admin.patch(`/customers/${c}`, { accountManagerId: mo.id })).status).toBe(200);
  });
});

describe('leads', () => {
  const lead = async (o: object) => { const r = await sam.post('/leads', { businessName: `Biz ${++n}`, contactName: 'Con', email: `con${n}@biz.test`, phone: '', source: 'WEBSITE', ...o }); expect(r.status, r.text).toBe(201); return r.body as { id: string; number: string }; };
  const month = new Date().toISOString().slice(0, 7);
  const mine = async () => (await admin.get(`/leads/performance?month=${month}&tz=UTC`)).body;
  const row = async () => { const b = await mine(); return (b.people ?? b.rows ?? b.team).find((x: { id: string }) => x.id === samU.id); };

  it('count a new customer only when the conversion made one', async () => {
    const fresh = await lead({});
    expect((await sam.post(`/leads/${fresh.number}/convert`)).body.reused).toBe(false);
    expect(await row()).toMatchObject({ won: 1, customers: 1 });
    const known = await lead({ email: 'owner@acme.test' }); // Acme was a customer already
    expect((await sam.post(`/leads/${known.number}/convert`)).body.reused).toBe(true);
    expect(await row()).toMatchObject({ won: 2, customers: 1 });
    expect((await sam.get('/dashboard/sales?tz=UTC')).text).toContain('"customers":1');
  });

  it('stay with whoever converted them, singly as in bulk', async () => {
    const l = await lead({});
    expect((await admin.patch(`/leads/${l.number}`, { ownerId: sara.id })).status).toBe(200);
    expect((await admin.patch(`/leads/${l.number}`, { ownerId: samU.id })).status).toBe(200);
    await sam.post(`/leads/${l.number}/convert`);
    const r = await admin.patch(`/leads/${l.number}`, { ownerId: sara.id });
    expect([r.status, r.body.error.code]).toEqual([409, 'LEAD_CONVERTED']);
    expect((await admin.patch(`/leads/${l.number}`, { ownerId: samU.id, requirements: 'More detail' })).status).toBe(200); // no change of owner
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: l.id } })).ownerId).toBe(samU.id);
  });

  it('remind the new owner of a follow-up that came due while the old one was away', async () => {
    const l = await lead({ nextFollowUpAt: new Date(Date.now() - 60_000).toISOString() });
    await off(samU);
    await sendDueFollowUps();
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: l.id } })).followUpRemindedAt).toBeNull();
    expect((await admin.patch(`/leads/${l.number}`, { ownerId: sara.id })).status).toBe(200);
    expect(await sendDueFollowUps()).toBe(1);
    expect(await prisma.notification.count({ where: { type: 'LEAD_FOLLOW_UP_DUE', leadId: l.id, userId: sara.id } })).toBe(1);
    // Reminded, then handed over: the next owner has not heard of it yet.
    await on(samU);
    await admin.patch(`/leads/${l.number}`, { ownerId: samU.id });
    expect(await sendDueFollowUps()).toBe(1);
    expect(await prisma.notification.count({ where: { type: 'LEAD_FOLLOW_UP_DUE', leadId: l.id, userId: samU.id } })).toBe(1);
  });
});

describe('workload in reports', () => {
  it('shows what is open, urgent and overdue now, whatever the period, and agrees with the headline', async () => {
    const old = await ticket({ assigneeId: dina.id, priority: 'URGENT' });
    await prisma.ticket.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 200 * DAY) } });
    const sla = await prisma.setting.findUniqueOrThrow({ where: { key: 'sla' } });
    await prisma.setting.update({ where: { key: 'sla' }, data: { value: { ...(sla.value as object), startedAt: new Date(Date.now() - 300 * DAY).toISOString() } } });
    const q = `from=${new Date(Date.now() - 7 * DAY).toISOString()}&to=${new Date(Date.now() + H).toISOString()}`;
    const r = (await admin.get(`/reports?${q}`)).body;
    const d = r.managers.find((m: { id: string }) => m.id === dina.id);
    expect(d).toMatchObject({ urgent: 1, overdue: 1, assigned: 1, completed: 0 }); // one of the two was created in the period
    expect(r.managers.reduce((s: number, m: { overdue: number }) => s + m.overdue, 0)).toBe(r.deadlines.overdue);
    // Resolved in the period, though created long before it: counted with the deadlines, not with the tickets created.
    await admin.put(`/tickets/${old.number}/status`, { status: 'COMPLETED', resolution: 'Done' });
    const after = (await admin.get(`/reports?${q}`)).body.managers.find((m: { id: string }) => m.id === dina.id);
    expect(after).toMatchObject({ urgent: 0, overdue: 0, slaMissed: 1, assigned: 1, completed: 0 });
  });
});

describe('tickets from SocialSell', () => {
  let installationId = '', t: { id: string; number: string };
  const queued = () => prisma.webhookDelivery.findMany({ where: { installationId, event: { ticketId: t.id, type: 'ticket.closed' } }, include: { event: true }, orderBy: { createdAt: 'asc' } });
  beforeAll(async () => {
    const company = (await admin.post('/companies', { name: 'Shop' })).body.id;
    installationId = (await admin.post(`/companies/${company}/installations`, { name: 'Main', ratePerMinute: 600 })).body.id;
    expect((await admin.patch(`/installations/${installationId}`, { outboundUrl: 'http://127.0.0.1:9/updates' })).status).toBe(200); // nothing listens there
    const c = await prisma.customer.create({ data: { name: 'Shopper', email: 'shopper@shop.test', installationId, sourceUserId: 'u-1', source: 'SOCIALSELL' } });
    t = await prisma.ticket.create({ data: { number: 'SS-TEST-1', customerId: c.id, subject: 'Login', description: 'Fails', status: 'IN_PROGRESS', installationId, sourceTicketId: 'SS-1' } });
  });

  it('send a corrected resolution of a finished ticket, once per change', async () => {
    expect((await admin.patch(`/tickets/${t.number}`, { resolution: 'Draft wording' })).status).toBe(200);
    expect(await queued()).toHaveLength(0); // still open: it goes out when the ticket is finished
    await admin.put(`/tickets/${t.number}/status`, { status: 'COMPLETED', resolution: 'Fixed the wrong thing' });
    expect(await queued()).toHaveLength(1);
    await admin.patch(`/tickets/${t.number}`, { resolution: 'Fixed the login' });
    await admin.patch(`/tickets/${t.number}`, { resolution: 'Fixed the login' });
    await admin.patch(`/tickets/${t.number}`, { subject: 'Another subject' });
    const [first, second, ...more] = await queued();
    expect(more).toEqual([]);
    const a = first!.event.payload as Record<string, unknown>, b = second!.event.payload as Record<string, unknown>;
    expect(b).toMatchObject({ externalTicketId: 'SS-1', status: a.status, resolution: { outcome: 'COMPLETED', summary: 'Fixed the login' }, closedBy: { type: 'agent', name: 'Ada Admin' } });
    expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
    expect(Math.abs(Date.parse(b.closedAt as string) - Date.parse(a.closedAt as string))).toBeLessThan(5_000);
  });

  it('tell Admins when an update could not be delivered', async () => {
    await prisma.webhookDelivery.updateMany({ where: { installationId, status: 'PENDING' }, data: { attempts: MAX_ATTEMPTS - 1, nextAttemptAt: new Date(Date.now() - 1000) } });
    for (let i = 0; i < 20 && await deliverPending(10, 2_000); i++);
    expect(await prisma.webhookDelivery.count({ where: { installationId, status: 'FAILED' } })).toBeGreaterThan(0);
    const notices = await prisma.notification.findMany({ where: { type: 'INTEGRATION_FAILED' }, include: { user: { include: { role: true } } } });
    expect(notices.length).toBeGreaterThan(0);
    expect(notices.every((x) => x.user.role.key === 'ADMIN' && x.title === 'An update could not be delivered')).toBe(true);
    // The same failure again does not pile up while it is unread.
    const keys = notices.map((x) => `${x.userId} ${x.body}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
