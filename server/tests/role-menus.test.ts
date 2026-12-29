// What each role is offered matches what the API allows: no names, prices or links a Developer or Sales person has no
// permission for, and the same checks behind the menus, filters and buttons the app hides.
import { beforeAll, describe, expect, it } from 'vitest';
import { seesTeamTickets, type Permission } from '@sscc/shared';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

// The owner's own role set-ups: a Developer with only their tickets, and a Sales role that sees every lead.
const DEV: Permission[] = ['dashboard.view', 'reports.view', 'tickets.assign', 'tickets.change_priority', 'tickets.change_status', 'tickets.edit', 'tickets.internal_notes', 'tickets.reply', 'tickets.view'];
const SALES: Permission[] = ['dashboard.view', 'leads.assign', 'leads.convert', 'leads.create', 'leads.edit', 'leads.view', 'leads.view_all'];

describe('menus and API agree for each role', () => {
  let admin: Client, manager: Client, dev: Client, sales: Client;
  let devId = '', managerId = '', salesRoleId = '', customerId = '', mine = '', other = '';
  const typed = async (name: string, type: 'DEVELOPER' | 'SALES', permissions: Permission[]) => {
    const r = await admin.post('/roles', { name, description: '', type, permissions });
    expect(r.status, r.text).toBe(201);
    return r.body.id as string;
  };

  beforeAll(async () => {
    const R = await reset();
    admin = await signIn(await makeUser('Ada Admin', R.admin.id));
    const m = await makeUser('Mo Manager', R.manager.id); managerId = m.id; manager = await signIn(m);
    const d = await makeUser('Dev Dana', await typed('Developer', 'DEVELOPER', DEV)); devId = d.id; dev = await signIn(d);
    salesRoleId = await typed('Sales', 'SALES', SALES);
    sales = await signIn(await makeUser('Sana Sales', salesRoleId));
    customerId = (await admin.post('/customers', { name: 'Riya Shopper', email: 'riya@shop.test', accountManagerId: managerId })).body.id;
    const raise = async (assigneeId: string) => (await admin.post('/tickets', { customerId, subject: 'Checkout fails', description: 'Card payments fail', category: 'BUG', assigneeId })).body.id as string;
    mine = await raise(devId); other = await raise(managerId);
    // Pricing on the Developer's ticket: an estimate, and a fee with a payment.
    // (made before proposals became the only quotation).
    await prisma.ticket.update({ where: { id: mine }, data: { estimateAmount: 4321, estimateCurrency: 'INR', estimateNote: 'Rough', estimateUpdatedAt: new Date(), estimateUpdatedBy: 'Ada Admin' } });
    await prisma.activity.create({ data: { customerId, ticketId: mine, type: 'TICKET_ESTIMATE', summary: 'Indicative cost estimate set to INR 4321.00', actorType: 'USER', actorName: 'Ada Admin' } });
    const fee = await prisma.ticketFee.create({ data: { number: 'SF-2026-90001', ticketId: mine, name: 'Priority support', amount: 999, currency: 'INR', createdByName: 'Ada Admin' } });
    await prisma.activity.create({ data: { customerId, ticketId: mine, type: 'TICKET_FEE', summary: `${fee.number} applied (INR 999.00)`, actorType: 'SYSTEM', actorName: 'Test' } });
    await prisma.activity.create({ data: { customerId, ticketId: mine, type: 'PAYMENT_RECEIVED', summary: 'Payment of INR 999.00 received', actorType: 'SYSTEM', actorName: 'Test' } });
  });

  it('a Developer works their own tickets without prices, payments, customers or leads', async () => {
    const list = (await dev.get('/tickets')).body;
    expect(list.items.map((t: { id: string }) => t.id)).toEqual([mine]);
    expect((await dev.get(`/tickets/${other}`)).status).toBe(404);
    const r = await dev.get(`/tickets/${mine}`);
    expect(r.body).toMatchObject({ fees: [], feesAllowed: false, proposals: null, estimateAmount: null, estimateNote: '', estimateUpdatedBy: null, customer: { name: 'Riya Shopper', visible: false } });
    expect(r.text).not.toMatch(/INR|Priority support|Rough/);
    expect((await dev.get('/dashboard')).text).not.toMatch(/INR|Priority support|Rough/);
    expect((await dev.put(`/tickets/${mine}/estimate`, { amount: 1, currency: 'INR' })).status).toBe(403);
    for (const status of ['PROPOSAL_SENT', 'AWAITING_APPROVAL']) expect((await dev.put(`/tickets/${mine}/status`, { status })).status).toBe(403);
    for (const status of ['IN_PROGRESS', 'FIXED']) expect((await dev.put(`/tickets/${mine}/status`, { status })).status).toBe(200);
    for (const url of ['/customers', `/customers/${customerId}`, '/leads', '/leads/owners', '/dashboard/sales', '/services', '/proposals', '/payments', '/users', '/roles', '/audit', '/settings']) expect((await dev.get(url)).status, url).toBe(403);
    expect((await manager.get('/tickets/bulk-assign/options')).status).toBe(403);
    for (const url of ['/dashboard/developer', '/reports', '/notifications', '/tickets/queues', '/tickets/assignees', '/tickets/bulk-assign/options']) expect((await dev.get(url)).status, url).toBe(200);
  });

  it('reports leave out customers for someone who cannot see them', async () => {
    const r = (await dev.get('/reports')).body;
    expect(r).toMatchObject({ customers: null, byCustomer: null, tickets: expect.anything() });
    expect(r.managers.map((m: { id: string }) => m.id)).toEqual([devId]);
    for (const kind of ['customers', 'customer-requests']) expect((await dev.get(`/reports/export?kind=${kind}`)).status, kind).toBe(403);
    for (const kind of ['tickets', 'managers']) expect((await dev.get(`/reports/export?kind=${kind}`)).status, kind).toBe(200);
    expect((await manager.get('/reports')).body.byCustomer[0]).toMatchObject({ id: customerId, visible: true });
    expect((await manager.get('/reports/export?kind=customer-requests')).status).toBe(200);
  });

  it('the list of colleagues is only for those who assign or meet other people\'s tickets', async () => {
    const own: Permission[] = ['dashboard.view', 'tickets.view', 'tickets.reply'];
    expect(seesTeamTickets((p) => own.includes(p))).toBe(false);
    const c = await signIn(await makeUser('Own Only', (await makeRole('Own tickets', own)).id));
    expect((await c.get('/tickets')).status).toBe(200);
    expect((await c.get('/tickets/assignees')).status).toBe(403);
    expect((await manager.get('/tickets/assignees')).status).toBe(200);
    const leadsOnly = await signIn(await makeUser('Own Leads', (await makeRole('Own leads', ['leads.view', 'leads.edit'])).id));
    expect((await leadsOnly.get('/leads/owners')).status).toBe(403);
    expect((await sales.get('/leads/owners')).status).toBe(200);
  });

  it('Sales works leads, and is never pointed at a customer it cannot open', async () => {
    for (const url of ['/tickets', `/tickets/${mine}`, '/tickets/queues', '/tickets/assignees', '/customers', `/customers/${customerId}`, '/dashboard/developer', '/services', '/proposals', '/payments', '/reports', '/users', '/roles', '/audit', '/settings']) expect((await sales.get(url)).status, url).toBe(403);
    const lead = (await sales.post('/leads', { businessName: 'Bright Bakery', contactName: 'Bina', email: 'bina@bakery.test', source: 'WEBSITE' })).body;
    expect((await sales.post(`/leads/${lead.number}/convert`)).body).toMatchObject({ reused: false, visible: false });
    expect((await sales.get('/dashboard/sales')).body.leads.conversions[0]).toMatchObject({ number: lead.number, customer: { name: null, visible: false } }); // a customer they cannot open is not named
    expect((await admin.get('/dashboard')).body.leads.conversions[0]).toMatchObject({ customer: { visible: true } });
  });

  it('an Admin may let a Sales role view the customers linked to it, and nothing more about customers', async () => {
    for (const p of ['customers.view_all', 'customers.create', 'customers.edit', 'customers.delete', 'customers.internal_notes'] as const)
      expect((await admin.patch(`/roles/${salesRoleId}`, { permissions: [...SALES, 'customers.view', p] })).status, p).toBe(400);
    expect((await admin.patch(`/roles/${salesRoleId}`, { permissions: [...SALES, 'customers.view'] })).status).toBe(200);
    const lead = (await sales.post('/leads', { businessName: 'Corner Cafe', contactName: 'Cara', email: 'cara@cafe.test', source: 'WEBSITE' })).body;
    const done = (await sales.post(`/leads/${lead.number}/convert`)).body;
    expect(done).toMatchObject({ visible: true });
    const list = (await sales.get('/customers')).body;
    expect(list.items.map((c: { name: string }) => c.name).sort()).toEqual(['Bina', 'Cara']); // the two they converted, not everyone's
    expect((await sales.get(`/customers/${customerId}`)).status).toBe(404);
    expect((await sales.get(`/customers/${done.customerId}`)).body).toMatchObject({ tickets: [], proposals: [] });
    // Being their account manager opens no tickets, and shows no ticket counts.
    await admin.post('/tickets', { customerId: done.customerId, subject: 'Help', description: 'Help' });
    expect((await sales.get('/customers')).body.items[0]._count.tickets).toBe(0);
    expect((await sales.get('/tickets')).status).toBe(403);
    expect((await sales.patch(`/customers/${done.customerId}`, { name: 'X' })).status).toBe(403);
    expect((await sales.get(`/customers/${done.customerId}/notes`)).status).toBe(403);
    expect((await sales.delete(`/customers/${done.customerId}`)).status).toBe(403);
  });

  it('a link to a customer is offered only where that customer opens', async () => {
    // Sees every ticket, but only the customers linked to them.
    const c = await signIn(await makeUser('All Tickets', (await makeRole('All tickets', ['dashboard.view', 'reports.view', 'tickets.view', 'tickets.view_all', 'customers.view'])).id));
    expect((await c.get(`/customers/${customerId}`)).status).toBe(404);
    expect((await c.get(`/tickets/${other}`)).body.customer.visible).toBe(false);
    for (const a of (await c.get('/dashboard')).body.activity) expect(a.customer.visible).toBe(false);
    for (const x of (await c.get('/reports')).body.byCustomer) expect(x.visible).toBe(false);
  });

  it('Admin and Manager keep what they had', async () => {
    for (const url of ['/dashboard', '/tickets', '/tickets/assignees', '/customers', '/leads', '/leads/owners', '/services', '/proposals', '/payments', '/reports', '/users', '/roles', '/audit', '/settings', '/tickets/bulk-assign/options']) expect((await admin.get(url)).status, url).toBe(200);
    for (const c of [admin, manager]) {
      const t = (await c.get(`/tickets/${mine}`)).body;
      expect(t).toMatchObject({ estimateAmount: '4321', customer: { visible: true } });
      expect(t.fees).toHaveLength(1);
      expect(t.activity.map((x: { type: string }) => x.type)).toEqual(expect.arrayContaining(['TICKET_ESTIMATE', 'TICKET_FEE', 'PAYMENT_RECEIVED']));
      expect((await c.put(`/tickets/${mine}/status`, { status: 'AWAITING_APPROVAL' })).status).toBe(200);
      expect((await c.put(`/tickets/${mine}/status`, { status: 'PROPOSAL_SENT' })).status).toBe(200);
    }
    expect((await manager.put(`/tickets/${mine}/estimate`, { amount: 5000, currency: 'INR' })).status).toBe(410);
  });
});
