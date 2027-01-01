// The Sales Executive's work beyond the basics in leads.test.ts: the board, deal values and interests, duplicate checks
// on reopening, finishing follow-ups, further sales to customers, customer follow-ups, targets, revenue and reports.
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { LEAD_STAGES, type Permission } from '@sscc/shared';
import { sendDueCustomerFollowUps } from '../src/services/customer-follow-ups.ts';
import { monthNow, monthRange } from '../src/services/sales.ts';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

const SALES: Permission[] = ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert', 'customers.view'];
const DAY = 86_400_000;
const month = monthNow('UTC');
let admin: Client, manager: Client, dev: Client, sam: Client, sara: Client;
let samId = '', saraId = '', managerId = '', devId = '';
let n = 0;
const add = async (c: Client, body: object = {}) => {
  n++;
  const r = await c.post('/leads', { businessName: `Shop ${n}`, contactName: `Owner ${n}`, email: `owner${n}@shop.test`, source: 'REFERRAL', ...body });
  expect(r.status, r.text).toBe(201);
  return r.body.number as string;
};
const convert = async (c: Client, ref: string) => { const r = await c.post(`/leads/${ref}/convert`); expect(r.status, r.text).toBe(200); return r.body.customerId as string; };
const pay = (customerId: string, o: { amount: number; currency?: string; refunded?: number; status?: 'SUCCESSFUL' | 'REFUNDED' | 'PENDING' | 'FAILED'; paidAt?: Date }) => prisma.payment.create({ data: {
  // Every payment is for something; a draft proposal here, which is not counted as sent.
  customer: { connect: { id: customerId } }, proposal: { create: { number: `SP-T-${++n}`, title: 'Work', currency: 'INR', customer: { connect: { id: customerId } }, createdBy: { connect: { id: samId } } } }, orderId: `order_${++n}`, amount: o.amount, currency: o.currency ?? 'INR', status: o.status ?? 'SUCCESSFUL', refundedAmount: o.refunded ?? 0, paidAt: ['PENDING', 'FAILED'].includes(o.status ?? '') ? null : o.paidAt ?? new Date(),
} });

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  const m = await makeUser('Mo Manager', R.manager.id); managerId = m.id; manager = await signIn(m);
  const role = async (name: string, type: 'SALES' | 'DEVELOPER', permissions: Permission[]) => { const r = await admin.post('/roles', { name, description: '', type, permissions }); expect(r.status, r.text).toBe(201); return r.body.id as string; };
  const salesRole = await role('Sales Executive', 'SALES', SALES);
  const devRole = await role('Developer', 'DEVELOPER', ['dashboard.view', 'tickets.view', 'customers.view', 'tickets.reply']);
  const s1 = await makeUser('Sam Sales', salesRole); samId = s1.id; sam = await signIn(s1);
  const s2 = await makeUser('Sara Sales', salesRole); saraId = s2.id; sara = await signIn(s2);
  const d = await makeUser('Dev Dana', devRole); devId = d.id; dev = await signIn(d);
});

describe('lead details', () => {
  it('keep the expected value, its currency and what they are interested in', async () => {
    const ref = await add(sam, { interestedIn: 'Growth plan', expectedValue: '45000.50' });
    expect((await sam.get(`/leads/${ref}`)).body).toMatchObject({ interestedIn: 'Growth plan', expectedValue: '45000.5', currency: 'INR', kind: 'NEW_BUSINESS', forCustomer: null });
    expect((await sam.patch(`/leads/${ref}`, { expectedValue: 900, currency: 'usd', interestedIn: 'AI automation' })).status).toBe(200);
    expect((await sam.get('/leads?q=ai%20autom')).body.items).toEqual([expect.objectContaining({ number: ref, expectedValue: '900', currency: 'USD' })]);
    expect((await sam.patch(`/leads/${ref}`, { expectedValue: '' })).status).toBe(200);
    expect((await sam.get(`/leads/${ref}`)).body.expectedValue).toBeNull();
    const bad = await sam.patch(`/leads/${ref}`, { expectedValue: -5, currency: 'ABC' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details).toMatchObject({ expectedValue: 'Enter 0 or more', currency: expect.stringContaining('valid currency') });
    expect((await sam.patch(`/leads/${ref}`, { expectedValue: 'lots' })).body.error.details.expectedValue).toBe('Enter an amount');
  });

  it('suggest services by name only', async () => {
    await prisma.service.createMany({ data: [{ name: 'WhatsApp integration', basePrice: 4000 }, { name: 'Old thing', isActive: false }] });
    expect((await sam.get('/leads/interests')).body).toEqual(['WhatsApp integration']);
    expect((await manager.get('/leads/interests')).status).toBe(403);
  });

  it('refuse to reopen a lost lead whose contact someone has registered again', async () => {
    const old = await add(sam, { email: 'twice@shop.test' });
    expect((await sam.patch(`/leads/${old}`, { stage: 'LOST', lostReason: 'No budget' })).status).toBe(200);
    const fresh = await add(sam, { email: 'twice@shop.test' });
    const r = await sam.patch(`/leads/${old}`, { stage: 'CONTACTED' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'DUPLICATE_LEAD', message: expect.stringContaining(fresh) });
    expect((await sam.patch(`/leads/${fresh}`, { stage: 'LOST', lostReason: 'no budget' })).status).toBe(200);
    expect((await sam.patch(`/leads/${old}`, { stage: 'CONTACTED' })).status).toBe(200);
  });
});

describe('the board', () => {
  it('shows the same leads as the list, by stage, with their expected value', async () => {
    await add(sam, { stage: 'ignored', expectedValue: 1000 });
    await add(sam, { expectedValue: 250.25 });
    const { columns } = (await sam.get('/leads/board')).body as { columns: { stage: string; total: number; value: object[]; items: { number: string; stage: string }[] }[] };
    expect(columns.map((c) => c.stage)).toEqual(['NEW', 'CONTACTED', 'INTERESTED', 'FOLLOW_UP', 'WON', 'LOST']);
    const list = (await sam.get('/leads?pageSize=100')).body;
    expect(columns.reduce((t, c) => t + c.total, 0)).toBe(list.total);
    for (const c of columns) expect(c.items.every((l) => l.stage === c.stage) && c.items.length === c.total).toBe(true);
    expect(columns[0]!.value).toEqual([{ currency: 'INR', amount: '1250.25' }]);
    const some = (await sam.get('/leads/board?stage=NEW,LOST&q=Shop')).body.columns;
    expect(some.map((c: { stage: string }) => c.stage)).toEqual(['NEW', 'LOST']);
  });

  it('keeps people to their own leads', async () => {
    const count = (b: { columns: { total: number }[] }) => b.columns.reduce((t, c) => t + c.total, 0);
    expect(count((await sara.get('/leads/board')).body)).toBe(0);
    expect(count((await admin.get('/leads/board')).body)).toBe(await prisma.lead.count());
    for (const c of [manager, dev]) expect((await c.get('/leads/board')).status).toBe(403);
    expect((await new Client().get('/leads/board')).status).toBe(401);
  });

  it('sorts the list by the order of the stages', async () => {
    const ref = await add(sam);
    for (const stage of ['FOLLOW_UP', 'INTERESTED']) await add(sam).then((x) => sam.patch(`/leads/${x}`, { stage }));
    const order = (await sam.get('/leads?sort=stage&dir=asc&pageSize=100')).body.items.map((l: { stage: (typeof LEAD_STAGES)[number] }) => LEAD_STAGES.indexOf(l.stage));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const page = (await sam.get('/leads?sort=stage&dir=desc&pageSize=2&page=1')).body;
    expect(page.items).toHaveLength(2);
    expect(page.items[0].stage).toBe('LOST');
    expect(ref).toBeTruthy();
  });
});

describe('finishing a follow-up', () => {
  it('records it, clears it, and can plan the next one', async () => {
    const ref = await add(sam, { nextFollowUpAt: new Date(Date.now() - DAY).toISOString(), followUpNote: 'Call back' });
    expect((await sam.get('/leads?followUp=due')).body.items.map((l: { number: string }) => l.number)).toContain(ref);
    expect((await sam.post(`/leads/${ref}/interactions`, { kind: 'CALL', outcome: 'NOT_ANSWERED', requestId: randomUUID() })).status).toBe(201);
    expect((await sam.get(`/leads/${ref}`)).body.nextFollowUpAt).toBeTruthy(); // only when asked to
    expect((await sam.patch(`/leads/${ref}`, { followUpDone: true })).status).toBe(200);
    let d = (await sam.get(`/leads/${ref}`)).body;
    expect(d).toMatchObject({ nextFollowUpAt: null, followUpNote: '' });
    expect(d.history.map((h: { type: string }) => h.type)).toContain('FOLLOW_UP_DONE');
    expect((await sam.get('/leads?followUp=due')).body.items.map((l: { number: string }) => l.number)).not.toContain(ref);
    const at = new Date(Date.now() + DAY).toISOString();
    await sam.patch(`/leads/${ref}`, { nextFollowUpAt: at });
    const next = new Date(Date.now() + 2 * DAY).toISOString();
    expect((await sam.patch(`/leads/${ref}`, { followUpDone: true, nextFollowUpAt: next, followUpNote: 'Send prices' })).status).toBe(200);
    d = (await sam.get(`/leads/${ref}`)).body;
    expect(d).toMatchObject({ nextFollowUpAt: next, followUpNote: 'Send prices' });
  });
});

describe('customers after the sale', () => {
  let customerId = '', foreign = '', ref = '';
  beforeAll(async () => {
    ref = await add(sam, { businessName: 'Lotus Yoga', contactName: 'Meera', email: 'meera@lotus.test' });
    customerId = await convert(sam, ref);
    foreign = (await admin.post('/customers', { name: 'Someone Else', email: 'else@else.test' })).body.id;
  });

  it('are the sales person\'s own: they plan, reschedule and complete onboarding, renewals and checks', async () => {
    const due = new Date(Date.now() - 60_000).toISOString();
    const a = await sam.post(`/customers/${customerId}/follow-ups`, { kind: 'ONBOARDING', dueAt: due, note: 'Walk through the inbox' });
    expect(a.status, a.text).toBe(201);
    const b = (await sam.post(`/customers/${customerId}/follow-ups`, { kind: 'RENEWAL', dueAt: new Date(Date.now() + 20 * DAY).toISOString() })).body.id;
    expect((await sam.post(`/customers/${customerId}/follow-ups`, { kind: 'RENEWAL', dueAt: '' })).body.error.details.dueAt).toBe('Choose a date and time');
    expect((await sam.get('/customers?followUp=due')).body.items.map((c: { id: string }) => c.id)).toEqual([customerId]);
    expect((await sam.get('/customers?followUp=SATISFACTION')).body.total).toBe(0);
    const dash = (await sam.get('/dashboard/sales')).body.customers;
    expect(dash).toMatchObject({ active: 1, due: 1 });
    expect(dash.next.map((x: { kind: string }) => x.kind)).toEqual(['ONBOARDING', 'RENEWAL']);

    // One reminder to the account manager, and another only for a new date.
    expect([await sendDueCustomerFollowUps(), await sendDueCustomerFollowUps()]).toEqual([1, 0]);
    const notice = await prisma.notification.findFirstOrThrow({ where: { type: 'CUSTOMER_FOLLOW_UP_DUE' } });
    expect(notice).toMatchObject({ userId: samId, customerId, title: 'Onboarding due: Meera', body: 'Walk through the inbox' });
    expect((await sam.patch(`/customers/${customerId}/follow-ups/${a.body.id}`, { dueAt: new Date(Date.now() - 1000).toISOString() })).status).toBe(200);
    expect(await sendDueCustomerFollowUps()).toBe(1);

    expect((await sam.patch(`/customers/${customerId}/follow-ups/${a.body.id}`, { done: true, outcome: 'All set up' })).status).toBe(200);
    expect((await sam.patch(`/customers/${customerId}/follow-ups/${a.body.id}`, { done: true })).body.error.code).toBe('FOLLOW_UP_DONE');
    const c = (await sam.get(`/customers/${customerId}`)).body;
    expect(c.followUps.map((f: { id: string; outcome: string }) => [f.id, f.outcome])).toEqual([[b, ''], [a.body.id, 'All set up']]);
    const timeline = (await sam.get(`/customers/${customerId}/timeline`)).body.items.map((x: { summary: string }) => x.summary);
    expect(timeline).toEqual(expect.arrayContaining(['Onboarding planned', 'Onboarding completed']));
    expect(timeline.join()).not.toContain('All set up');
  });

  it('are closed to anyone else', async () => {
    const body = { kind: 'RENEWAL', dueAt: new Date().toISOString() };
    const id = (await sam.get(`/customers/${customerId}`)).body.followUps[0].id;
    expect((await sam.post(`/customers/${foreign}/follow-ups`, body)).status).toBe(404);
    expect((await sara.post(`/customers/${customerId}/follow-ups`, body)).status).toBe(404);
    expect((await sara.patch(`/customers/${customerId}/follow-ups/${id}`, { done: true })).status).toBe(404);
    expect((await admin.patch(`/customers/${foreign}/follow-ups/${id}`, { done: true })).status).toBe(404); // another customer's
    for (const c of [manager, dev]) expect((await c.post(`/customers/${customerId}/follow-ups`, body)).status).toBe(403);
    expect((await admin.get(`/customers/${customerId}`)).body.followUps).toHaveLength(2);
  });

  it('show a Sales role where requests and proposals stand, and nothing inside them', async () => {
    const t = (await admin.post('/tickets', { customerId, subject: 'Inbox is slow', description: 'secret details' })).body;
    const p = (await admin.post('/proposals', { customerId, title: 'Loyalty scheme', estimatedPrice: 5000, internalNotes: 'margin 40%' })).body;
    let c = (await sam.get(`/customers/${customerId}`)).body;
    expect(c.progress).toEqual({ requests: [expect.objectContaining({ number: t.number, subject: 'Inbox is slow', status: 'NEW' })], proposals: [] }); // a draft is not shown
    await prisma.proposal.update({ where: { id: p.id }, data: { status: 'SENT', sentAt: new Date() } });
    const r = await sam.get(`/customers/${customerId}`);
    c = r.body;
    expect(c.progress.proposals).toEqual([{ number: expect.any(String), title: 'Loyalty scheme', status: 'SENT', sentAt: expect.any(String) }]);
    expect([c.tickets, c.proposals]).toEqual([[], []]);
    expect(r.text).not.toMatch(/secret details|margin 40|5000/);
    for (const url of [`/tickets/${t.number}`, `/proposals/${p.id}`, '/tickets', '/payments']) expect((await sam.get(url)).status, url).toBe(403);
    // Everyone else keeps what they had.
    expect((await admin.get(`/customers/${customerId}`)).body).toMatchObject({ progress: null, tickets: [{ number: t.number }] });
    await prisma.ticket.update({ where: { id: t.id }, data: { assigneeId: devId } });
    expect((await dev.get(`/customers/${customerId}`)).body).toMatchObject({ progress: null, followUps: null, leads: [] });
  });

  it('can be sold more: several opportunities, each once, converted without a new customer', async () => {
    const contact = { businessName: 'Lotus Yoga', contactName: 'Meera', email: 'meera@lotus.test', customerId };
    const a = await sam.post('/leads', { ...contact, kind: 'ADDITIONAL_SERVICE', interestedIn: 'WhatsApp integration', expectedValue: 4000 });
    expect(a.status, a.text).toBe(201);
    const b = await sam.post('/leads', { ...contact, kind: 'CUSTOM_DEVELOPMENT', interestedIn: 'Booking app' });
    expect(b.status, b.text).toBe(201);
    expect((await sam.post('/leads', { ...contact, kind: 'ADDITIONAL_SERVICE', interestedIn: 'whatsapp INTEGRATION' })).body.error.code).toBe('DUPLICATE_LEAD');
    expect((await sam.post('/leads', { ...contact, customerId: undefined })).body.error.code).toBe('DUPLICATE_LEAD'); // the contact is being worked already
    expect((await sam.post('/leads', { ...contact, customerId: foreign, kind: 'CUSTOM_DEVELOPMENT' })).status).toBe(404);
    expect((await sam.post('/leads', contact)).status).toBe(400);
    expect((await sam.post('/leads', { ...contact, customerId: undefined, kind: 'CUSTOM_DEVELOPMENT' })).status).toBe(400);
    expect((await sam.get('/leads?kind=ADDITIONAL_SERVICE,CUSTOM_DEVELOPMENT')).body.total).toBe(2);
    expect((await sam.get(`/leads/${a.body.number}`)).body.forCustomer).toEqual({ id: customerId, name: 'Meera', visible: true });

    const before = await prisma.customer.count();
    expect((await sam.post(`/leads/${a.body.number}/convert`)).body).toMatchObject({ customerId, reused: true });
    expect(await prisma.customer.count()).toBe(before);
    expect((await sam.get(`/leads/${a.body.number}`)).body).toMatchObject({ stage: 'WON', customer: { id: customerId } });
    expect((await sam.get(`/customers/${customerId}`)).body.leads.map((l: { kind: string; stage: string }) => [l.kind, l.stage])).toEqual([['NEW_BUSINESS', 'WON'], ['ADDITIONAL_SERVICE', 'WON'], ['CUSTOM_DEVELOPMENT', 'NEW']]);
  });
});

describe('targets and performance', () => {
  let mine = '', hers = '';
  beforeAll(async () => {
    mine = (await prisma.lead.findFirstOrThrow({ where: { ownerId: samId, stage: 'WON', kind: 'NEW_BUSINESS' } })).customerId!;
    hers = await convert(sara, await add(sara, { businessName: 'Sunrise', expectedValue: 700 }));
    await pay(mine, { amount: 1000 }); // Sam's customer, after the sale
    await pay(mine, { amount: 500, refunded: 200 });
    await pay(mine, { amount: 300, refunded: 300, status: 'REFUNDED' });
    await pay(mine, { amount: 20, currency: 'USD' });
    await pay(mine, { amount: 9999, paidAt: new Date(Date.now() - 400 * DAY) }); // before the sale
    await pay(mine, { amount: 8888, status: 'PENDING' });
    await pay(mine, { amount: 7777, status: 'FAILED' });
    await pay(hers, { amount: 60 });
    const other = (await admin.post('/customers', { name: 'No lead', email: 'nolead@x.test' })).body.id;
    await pay(other, { amount: 5555 }); // never a lead, so nobody's sale
  });

  it('only the Admin sets targets', async () => {
    const body = { month, revenue: 2600, conversions: 4 };
    for (const c of [sam, manager, dev]) expect((await c.put(`/leads/targets/${samId}`, body)).status).toBe(403);
    expect((await admin.put(`/leads/targets/${samId}`, body)).status).toBe(200);
    expect((await admin.put(`/leads/targets/${saraId}`, { month, revenue: 400 })).status).toBe(200);
    const adminId = (await prisma.user.findFirstOrThrow({ where: { role: { key: 'ADMIN' } } })).id;
    for (const id of [managerId, devId, adminId, 'nobody']) expect((await admin.put(`/leads/targets/${id}`, body)).body.error.message).toBe('Only an active Sales Executive can have a sales target.');
    expect((await admin.put(`/leads/targets/${samId}`, { month: '2026-13', revenue: 1 })).status).toBe(400);
    expect((await admin.put(`/leads/targets/${samId}`, { month })).status).toBe(400); // forgetting the amount does not remove it
    expect((await admin.put(`/leads/targets/${samId}`, { month, revenue: 1, conversions: 1.5 })).body.error.details.conversions).toBe('Enter a whole number');
    expect(await prisma.salesTarget.count()).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: 'sales.target' } })).toBe(2);
  });

  it('count revenue from payments only: after the sale, less refunds, per currency, for the right person', async () => {
    const r = (await sam.get(`/leads/performance?month=${month}`)).body;
    expect(r).toMatchObject({ all: false, includesTest: true });
    expect(r.people.map((p: { id: string }) => p.id)).toEqual([samId]);
    expect(r.people[0]).toMatchObject({
      revenue: [{ currency: 'INR', amount: '1300.00' }, { currency: 'USD', amount: '20.00' }], target: { currency: 'INR', revenue: '2600.00', conversions: 4 },
      won: await prisma.lead.count({ where: { ownerId: samId, stage: 'WON' } }), customers: 1, // the further sale is not another customer open: await prisma.lead.count({ where: { ownerId: samId, stage: { notIn: ['WON', 'LOST'] } } }),
      proposals: { sent: 1, accepted: 0, rejected: 0 }, wonValue: [{ currency: 'INR', amount: '4000.00' }],
    });
    expect(r.lostReasons).toEqual([{ reason: 'no budget', count: 1 }]);
    expect(r.trend).toHaveLength(6);
    expect(r.trend.at(-1)).toMatchObject({ month, won: r.totals.won, revenue: r.totals.revenue, target: [{ currency: 'INR', amount: '2600.00' }] });
    const d = (await sam.get('/dashboard/sales')).body;
    expect(d.money).toMatchObject({ month, revenue: r.totals.revenue, target: [{ currency: 'INR', amount: '2600.00' }] });
    expect(d.money.mine).toEqual({ target: { currency: 'INR', revenue: '2600.00', conversions: 4 }, revenue: r.totals.revenue, customers: 1 });
    expect((await sam.get(`/leads?stage=WON&kind=NEW_BUSINESS&owner=${samId}`)).body.total).toBe(1);
  });

  it('keep colleagues\' targets and results from a Sales role, even one that sees every lead', async () => {
    const role = await admin.post('/roles', { name: 'Sales lead', description: '', type: 'SALES', permissions: [...SALES, 'leads.view_all'] });
    const u = await makeUser('Lee Lead', role.body.id), lee = await signIn(u);
    expect((await lee.get('/dashboard/sales')).body.money).toMatchObject({ target: [], revenue: [], mine: { target: null, revenue: [], customers: 0 } });
    const own = await lee.get(`/leads/performance?month=${month}`);
    expect(own.body).toMatchObject({ all: false, people: [{ id: u.id, target: null }], totals: { revenue: [], target: [] } });
    for (const r of [own, await lee.get(`/leads/performance/export?month=${month}`)]) expect(r.text).not.toMatch(/Sam Sales|2600/);
    expect((await lee.get('/leads')).body.total).toBe(await prisma.lead.count()); // the leads themselves stay open to them
    expect((await lee.put(`/leads/targets/${u.id}`, { month, revenue: 1 })).status).toBe(403); // not even their own
    expect((await admin.put(`/leads/targets/${u.id}`, { month, revenue: 0, conversions: 2 })).status).toBe(200);
    expect((await lee.get('/dashboard/sales')).body.money).toMatchObject({ target: [], mine: { target: { revenue: '0.00', conversions: 2 }, revenue: [], customers: 0 } });
    expect((await admin.put(`/leads/targets/${u.id}`, { month, revenue: null })).status).toBe(200);
    await prisma.user.update({ where: { id: u.id }, data: { isActive: false } });
  });

  it('give the Admin the whole team, and nobody else more than their own', async () => {
    const r = (await admin.get(`/leads/performance?month=${month}`)).body;
    expect(r.all).toBe(true);
    const of = (id: string) => r.people.find((p: { id: string }) => p.id === id);
    expect(of(saraId)).toMatchObject({ won: 1, revenue: [{ currency: 'INR', amount: '60.00' }], target: { revenue: '400.00', conversions: null } });
    expect(r.totals).toMatchObject({ revenue: [{ currency: 'INR', amount: '1360.00' }, { currency: 'USD', amount: '20.00' }], target: [{ currency: 'INR', amount: '3000.00' }], targetConversions: 4 });
    // Who can be given a target, and no row for the Admin, even one who sold something.
    expect([of(samId), of(saraId)].map((p) => p.salesExecutive)).toEqual([true, true]);
    await convert(admin, await add(admin));
    const after = (await admin.get(`/leads/performance?month=${month}`)).body;
    expect(after.people.map((p: { name: string }) => p.name)).not.toContain('Ada Admin');
    expect(after.totals.won).toBe(r.totals.won + 1);
    expect((await sara.get('/leads/performance')).text).not.toContain(samId);
    for (const c of [manager, dev]) for (const url of ['/leads/performance', '/leads/performance/export']) expect((await c.get(url)).status).toBe(403);
    const csv = await sara.get(`/leads/performance/export?month=${month}`);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain('Sara Sales');
    expect(csv.text).not.toContain('Sam Sales');
    expect((await admin.put(`/leads/targets/${saraId}`, { month, revenue: null })).status).toBe(200);
    expect(await prisma.salesTarget.count({ where: { userId: saraId } })).toBe(0);
  });

  it('one common target for every Sales Executive, kept as a target each', async () => {
    const [y, m] = month.split('-').map(Number) as [number, number], on = (n: number) => new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7), next = on(1), last = on(-1);
    const all = async (mo: string) => (await prisma.salesTarget.findMany({ where: { month: mo }, orderBy: { userId: 'asc' } })).map((t) => [t.userId, t.revenue.toFixed(2), t.currency, t.conversions]);
    const each = (...v: unknown[]) => [samId, saraId].sort().map((id) => [id, ...v]);
    await admin.put(`/leads/targets/${samId}`, { month: last, revenue: 111, conversions: 1 }); // a past record, and one this month
    const before = [await all(last), await all(month)];
    await admin.put(`/leads/targets/${samId}`, { month: next, revenue: 50, conversions: 9 }); // replaced by the common one
    const logged = await prisma.auditLog.count({ where: { action: 'sales.target' } });

    for (const c of [sam, manager, dev]) expect((await c.put('/leads/targets', { month: next, revenue: 5000 })).status).toBe(403);
    expect((await new Client().put('/leads/targets', { month: next, revenue: 5000 })).status).toBe(401);
    for (const [body, field] of [[{ month: next }, 'revenue'], [{ month: next, revenue: null }, 'revenue'], [{ month: next, revenue: '' }, 'revenue'], [{ month: next, revenue: -1 }, 'revenue'], [{ month: '2026-13', revenue: 1 }, 'month'], [{ month: next, revenue: 1, conversions: 1.5 }, 'conversions']] as const) {
      const r = await admin.put('/leads/targets', body);
      expect([r.status, !!r.body.error.details[field]], JSON.stringify(body)).toEqual([400, true]);
    }
    expect(await all(next)).toEqual([[samId, '50.00', 'INR', 9]]);

    // The Admin, Manager, Developer and the inactive Sales person get none.
    const r = await admin.put('/leads/targets', { month: next, revenue: '5000', currency: 'INR', conversions: '3' });
    expect([r.status, r.body]).toEqual([200, { updated: 2 }]);
    expect(await all(next)).toEqual(each('5000.00', 'INR', 3));
    expect(await prisma.auditLog.count({ where: { action: 'sales.target' } })).toBe(logged + 2);
    expect([await all(last), await all(month)]).toEqual(before);
    const people = (await admin.get(`/leads/performance?month=${next}`)).body;
    expect(people.totals).toMatchObject({ target: [{ currency: 'INR', amount: '10000.00' }], targetConversions: 6 });
    expect((await sara.get(`/leads/performance?month=${next}`)).body.people[0].target).toEqual({ currency: 'INR', revenue: '5000.00', conversions: 3 });

    // Changing or removing one person's afterwards leaves the other's alone.
    expect((await admin.put(`/leads/targets/${samId}`, { month: next, revenue: 8000 })).status).toBe(200);
    expect((await all(next)).sort()).toEqual([[samId, '8000.00', 'INR', null], [saraId, '5000.00', 'INR', 3]].sort());
    expect((await admin.put(`/leads/targets/${samId}`, { month: next, revenue: null })).status).toBe(200);
    expect(await all(next)).toEqual([[saraId, '5000.00', 'INR', 3]]);

    // All or none: the database refuses one person's, so nobody's changes.
    const blocked = [samId, saraId].sort()[1]!;
    await prisma.$executeRawUnsafe(`ALTER TABLE "SalesTarget" ADD CONSTRAINT test_block CHECK (NOT ("userId" = '${blocked}' AND "revenue" = 7777))`);
    try { expect((await admin.put('/leads/targets', { month: next, revenue: 7777 })).status).toBeGreaterThanOrEqual(400); } finally { await prisma.$executeRawUnsafe('ALTER TABLE "SalesTarget" DROP CONSTRAINT test_block'); }
    expect(await all(next)).toEqual([[saraId, '5000.00', 'INR', 3]]);
    await prisma.salesTarget.deleteMany({ where: { month: { in: [last, next] } } });
  });

  it('let a role add, update or delete targets, each only with its own permission', async () => {
    const SEES: Permission[] = ['leads.view', 'leads.view_all'], A = 'leads.targets_create', E = 'leads.targets_edit', D = 'leads.targets_delete', mo = '2031-05';
    const who = async (name: string, ...p: Permission[]) => signIn(await makeUser(name, (await makeRole(name, [...SEES, ...p])).id));
    const [adder, editor, deleter, viewer] = [await who('Target Adder', A), await who('Target Editor', E), await who('Target Deleter', D), await who('Target Viewer')];
    const put = async (c: Client, id: string, revenue: number | null) => (await c.put(`/leads/targets/${id}`, { month: mo, revenue })).status;
    const all = async (c: Client, revenue: number) => c.put('/leads/targets', { month: mo, revenue });
    const now = async () => Object.fromEntries((await prisma.salesTarget.findMany({ where: { month: mo } })).map((t) => [t.userId, Number(t.revenue)]));

    for (const c of [viewer, editor, deleter, manager, sam, dev]) expect(await put(c, samId, 100)).toBe(403);
    expect(await now()).toEqual({});
    expect(await put(adder, samId, 100)).toBe(200);
    for (const c of [viewer, adder, deleter, sam]) expect(await put(c, samId, 200)).toBe(403);
    expect(await put(editor, samId, 200)).toBe(200);
    for (const c of [viewer, adder, editor, sam]) expect(await put(c, samId, null)).toBe(403);
    expect(await now()).toEqual({ [samId]: 200 });
    const last = await prisma.auditLog.findFirstOrThrow({ where: { action: 'sales.target' }, orderBy: { createdAt: 'desc' } });
    expect(last).toMatchObject({ actorName: 'Target Editor', details: { revenue: '200.00', before: 'INR 100.00' } });

    // For everyone at once: one has a target and one has none, so it takes both rights, and nothing is half done.
    const mixed = await all(adder, 300);
    expect([mixed.status, mixed.body.error.message]).toEqual([403, '1 of 2 already have a target for that month. You do not have permission to change sales targets.']);
    for (const c of [editor, deleter, viewer]) expect((await all(c, 300)).status).toBe(403);
    expect(await now()).toEqual({ [samId]: 200 });
    expect(await put(deleter, samId, null)).toBe(200);
    expect(await put(deleter, samId, null)).toBe(200); // already gone
    expect(await now()).toEqual({});
    expect((await all(editor, 300)).status).toBe(403);
    expect((await all(adder, 300)).body).toEqual({ updated: 2 });
    expect((await all(editor, 400)).body).toEqual({ updated: 2 });
    expect(await now()).toEqual({ [samId]: 400, [saraId]: 400 });
    // At the same moment, an "add" never overwrites what the other one just set.
    await prisma.salesTarget.deleteMany({ where: { month: mo } });
    expect((await Promise.all([put(adder, samId, 1), put(adder, samId, 2)])).sort()).toEqual([200, 403]);

    // It opens the team's page, and a Sales role can hold none of them.
    expect((await editor.get(`/leads/performance?month=${mo}`)).body).toMatchObject({ all: true });
    const sales = (await prisma.user.findUniqueOrThrow({ where: { id: samId } })).roleId;
    for (const p of [A, E, D] as Permission[]) expect((await admin.patch(`/roles/${sales}`, { permissions: [...SALES, ...SEES, p] })).status).toBe(400);
    // Taken from the role, it stops at once.
    const role = (await prisma.role.findFirstOrThrow({ where: { name: 'Target Adder' } })).id;
    expect((await admin.patch(`/roles/${role}`, { permissions: SEES })).status).toBe(200);
    expect(await put(adder, saraId, 5)).toBe(403);
    await prisma.salesTarget.deleteMany({ where: { month: mo } });
  });

  it('match every dashboard figure to the list its card opens', async () => {
    const { from, to } = await monthRange(month, 'UTC');
    const closed = `closedFrom=${from.toISOString()}&closedTo=${to.toISOString()}`;
    for (const c of [sam, sara, admin]) {
      const d = (await c.get('/dashboard/sales')).body;
      const total = async (query: string) => (await c.get(`/leads?${query}`)).body.total;
      const l = d.leads;
      expect([l.total, l.new, l.interested, l.followUp, l.converted, l.lost, l.followUpsDue, l.open, d.performance.wonThisMonth, d.performance.lostThisMonth]).toEqual([
        await total(''), await total('stage=NEW'), await total('stage=INTERESTED'), await total('stage=FOLLOW_UP'), await total('stage=WON'), await total('stage=LOST'), await total('followUp=due'),
        await total('stage=NEW,CONTACTED,INTERESTED,FOLLOW_UP'), await total(`stage=WON&${closed}`), await total(`stage=LOST&${closed}`),
      ]);
    }
  });

  it('follow the month where the person is', async () => {
    const { from, to } = await monthRange('2026-12', 'Asia/Kolkata');
    expect([from.toISOString(), to.toISOString()]).toEqual(['2026-11-30T18:30:00.000Z', '2026-12-31T18:30:00.000Z']);
    expect(monthNow('Asia/Kolkata', new Date('2026-11-30T19:00:00Z'))).toBe('2026-12');
    expect((await sam.get('/leads/performance?tz=Nowhere/Land')).status).toBe(400);
  });
});
