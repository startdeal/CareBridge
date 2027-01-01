// Admin, Developer and Sales Executive as separate roles: role types, what each may and may not do through the API,
// their dashboards, the Fixed and Reopened statuses, and the role-type migration's data step.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MANAGER_PERMISSIONS, type Permission } from '@sscc/shared';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

const sqlFrom = (file: string, marker: string) => {
  const s = readFileSync(path.join(import.meta.dirname, '../prisma/migrations', file, 'migration.sql'), 'utf8');
  return s.slice(s.indexOf(marker)).split(/;\s*\n/).map((x) => x.trim()).filter((x) => x.replace(/--.*$/gm, '').trim());
};
const run = async (statements: string[]) => { for (const s of statements) await prisma.$executeRawUnsafe(s); };
const leadRoleSql = sqlFrom('20261220090000_leads', '-- Developer:');
const roleTypeSql = [...sqlFrom('20261221090000_role_types', '-- Sales Executive: leads and sales only.'), ...sqlFrom('20261221093000_role_types_utc_times', 'UPDATE')];
const permsOf = async (id: string) => (await prisma.rolePermission.findMany({ where: { roleId: id } })).map((p) => p.permission).sort();

const DEV: Permission[] = ['dashboard.view', 'customers.view', 'tickets.view', 'tickets.view_all', 'tickets.reply', 'tickets.internal_notes', 'tickets.change_status', 'tickets.change_priority'];

describe('role-type migration (data step)', () => {
  it('makes Sales Executive a Sales role with only dashboard and lead permissions, and removes the unused automatic Developer role', async () => {
    await reset();
    // As in the owner's database: Sales Executive existed with ticket and customer access; the lead update added
    // lead permissions and created Developer.
    const se = await makeRole('Sales Executive', ['customers.view', 'customers.view_all', 'dashboard.view', 'reports.view', 'services.view', 'tickets.view']);
    await run(leadRoleSql);
    expect(await prisma.role.count({ where: { name: 'Developer' } })).toBe(1);
    const sana = await makeUser('Sana Sales', se.id);
    await run(roleTypeSql);
    expect(await prisma.role.findUniqueOrThrow({ where: { id: se.id } })).toMatchObject({ type: 'SALES' });
    expect(await permsOf(se.id)).toEqual(['dashboard.view', 'leads.convert', 'leads.create', 'leads.edit', 'leads.view']);
    expect(await prisma.role.count({ where: { name: 'Developer' } })).toBe(0);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: sana.id } })).toMatchObject({ roleId: se.id, isActive: true });
    const log = await prisma.auditLog.findMany({ where: { actorType: 'SYSTEM', entityType: 'Role' }, orderBy: { action: 'asc' } });
    expect(log.map((x) => [x.action, x.entityName])).toEqual([['role.delete', 'Developer'], ['role.update', 'Sales Executive']]);
    expect(log[1]!.details).toMatchObject({ removed: ['customers.view', 'customers.view_all', 'reports.view', 'services.view', 'tickets.view'] });
    // Stored in UTC like every other time, whatever the database's own time zone.
    for (const x of log) expect(Math.abs(x.createdAt.getTime() - Date.now())).toBeLessThan(60_000);
    expect(Math.abs((await prisma.role.findUniqueOrThrow({ where: { id: se.id } })).updatedAt.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it('keeps a Developer role that someone uses or has changed, and leaves Admin and Manager alone', async () => {
    const R = await reset();
    await run(leadRoleSql);
    const dev = await prisma.role.findFirstOrThrow({ where: { name: 'Developer' } });
    await makeUser('Dev Dana', dev.id);
    const manager = await permsOf(R.manager.id);
    await run(roleTypeSql);
    expect(await prisma.role.count({ where: { id: dev.id } })).toBe(1);
    expect(await permsOf(R.manager.id)).toEqual(manager);
    expect((await prisma.role.findMany({ where: { key: { not: null } } })).map((r) => r.type)).toEqual(['GENERAL', 'GENERAL']);

    await reset();
    await run(leadRoleSql);
    await prisma.role.updateMany({ where: { name: 'Developer' }, data: { description: 'Our developers' } });
    await run(roleTypeSql);
    expect(await prisma.role.count({ where: { name: 'Developer' } })).toBe(1);
  });
});

describe('three separate roles', () => {
  let admin: Client, dev: Client, sales: Client, manager: Client;
  let adminId = '', devId = '', salesId = '', devRoleId = '', salesRoleId = '', customerId = '';
  const ticket = async (body: object = {}) => {
    const r = await admin.post('/tickets', { customerId, subject: 'Checkout fails', description: 'Card payments fail at the last step', category: 'BUG', ...body });
    expect(r.status, r.text).toBe(201);
    return r.body as { id: string; number: string };
  };

  beforeAll(async () => {
    const R = await reset();
    const a = await makeUser('Ada Admin', R.admin.id); adminId = a.id; admin = await signIn(a);
    manager = await signIn(await makeUser('Mo Manager', R.manager.id));
    // The roles are created by the Admin, as the owner will do.
    const d = await admin.post('/roles', { name: 'Developer', description: 'Technical tickets', type: 'DEVELOPER', permissions: DEV });
    expect(d.status, d.text).toBe(201); devRoleId = d.body.id;
    const s = await admin.post('/roles', { name: 'Sales Executive', description: 'Leads and sales', type: 'SALES', permissions: ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert'] });
    expect(s.status, s.text).toBe(201); salesRoleId = s.body.id;
    for (const [name, roleId, set] of [['Dev Dana', devRoleId, (id: string) => (devId = id)], ['Sana Sales', salesRoleId, (id: string) => (salesId = id)]] as const) {
      const r = await admin.post('/users', { name, email: `${name.toLowerCase().replace(' ', '.')}@test.local`, roleId, password: 'Temp-passw0rd!' });
      expect(r.status, r.text).toBe(201);
      set(r.body.id);
    }
    // Newly added users choose their own password first; done here directly.
    await prisma.user.updateMany({ where: { id: { in: [devId, salesId] } }, data: { mustChangePassword: false } });
    const login = async (email: string) => { const c = new Client(); expect((await c.login(email, 'Temp-passw0rd!')).status).toBe(200); return c; };
    dev = await login('dev.dana@test.local');
    sales = await login('sana.sales@test.local');
    customerId = (await admin.post('/customers', { name: 'Riya Shopper', email: 'riya@shop.test' })).body.id;
  });

  describe('Admin', () => {
    it('creates typed roles, and the server refuses permissions a type may not hold', async () => {
      const bad = await admin.post('/roles', { name: 'Dev with admin', description: '', type: 'DEVELOPER', permissions: ['tickets.view', 'users.manage', 'settings.manage'] });
      expect(bad.status).toBe(400);
      expect(bad.body.error.message).toMatch(/Developer role cannot have: Manage users, Manage settings/);
      expect((await admin.post('/roles', { name: 'Sales with tickets', description: '', type: 'SALES', permissions: ['leads.view', 'tickets.view'] })).status).toBe(400);
      expect((await admin.post('/roles', { name: 'Dev with leads', description: '', type: 'DEVELOPER', permissions: ['leads.view'] })).status).toBe(400);
      expect((await admin.post('/roles', { name: 'Dev with payments', description: '', type: 'DEVELOPER', permissions: ['services.manage'] })).status).toBe(400);
      // Retyping a role checks the permissions it already has.
      expect((await admin.patch(`/roles/${devRoleId}`, { type: 'SALES' })).status).toBe(400);
      const roles = (await admin.get('/roles')).body as { name: string; type: string; permissions: string[] }[];
      expect(roles.find((r) => r.name === 'Developer')).toMatchObject({ type: 'DEVELOPER' });
      expect(roles.find((r) => r.name === 'Manager')).toMatchObject({ type: 'GENERAL', permissions: expect.arrayContaining(DEFAULT_MANAGER_PERMISSIONS) });
      const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'role.create', entityName: 'Developer' } });
      expect(log.details).toMatchObject({ type: 'Developer' });
    });

    it('cannot retype a built-in role, and nobody changes their own role', async () => {
      const managerRole = await prisma.role.findFirstOrThrow({ where: { key: 'MANAGER' } });
      expect((await admin.patch(`/roles/${managerRole.id}`, { type: 'DEVELOPER' })).status).toBe(400);
      const adminRole = await prisma.role.findFirstOrThrow({ where: { key: 'ADMIN' } });
      expect((await admin.patch(`/roles/${adminRole.id}`, { permissions: [] })).status).toBe(409);
      expect((await admin.patch(`/users/${adminId}`, { roleId: devRoleId })).status).toBe(400);
      expect((await admin.patch(`/users/${adminId}`, { isActive: false })).status).toBe(400);
    });

    it('assigns roles, deactivates users, manages tickets and reaches settings and payments', async () => {
      const extra = (await admin.post('/users', { name: 'Temp Dev', email: 'temp.dev@test.local', roleId: devRoleId, password: 'Temp-passw0rd!' })).body.id;
      expect((await admin.patch(`/users/${extra}`, { roleId: salesRoleId })).status).toBe(200);
      expect((await admin.patch(`/users/${extra}`, { isActive: false })).status).toBe(200);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: extra }, include: { role: true } })).toMatchObject({ isActive: false, role: { name: 'Sales Executive' } });
      expect((await admin.get(`/users/${devId}/activity`)).status).toBe(200);
      const t = await ticket();
      expect((await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: devId })).status).toBe(200);
      expect((await admin.post(`/tickets/${t.id}/replies`, { body: 'We are on it.' })).status).toBe(201);
      expect((await admin.put(`/tickets/${t.id}/status`, { status: 'IN_PROGRESS' })).status).toBe(200);
      for (const url of ['/settings', '/payments/settings', '/payments', '/audit', '/users', '/roles', '/companies']) expect((await admin.get(url)).status, url).toBe(200);
      const me = (await admin.get('/auth/me')).body;
      expect(me).toMatchObject({ roleType: 'GENERAL', isAdmin: true });
    });
  });

  describe('Developer', () => {
    it('signs in to the Developer dashboard and sees every raised ticket', async () => {
      expect((await dev.get('/auth/me')).body).toMatchObject({ role: 'Developer', roleType: 'DEVELOPER', isAdmin: false });
      const mine = await ticket({ priority: 'URGENT' });
      await ticket(); // raised, nobody on it
      await admin.put(`/tickets/${mine.id}/assignee`, { assigneeId: devId });
      const d = await dev.get('/dashboard/developer');
      expect(d.status).toBe(200);
      const open = await prisma.ticket.count({ where: { assigneeId: devId, status: { notIn: ['COMPLETED', 'REJECTED', 'CLOSED'] } } });
      expect(d.body.counts).toMatchObject({ open, urgent: 1 });
      expect(d.body.queue.unassigned).toBe(await prisma.ticket.count({ where: { assigneeId: null, status: { notIn: ['COMPLETED', 'REJECTED', 'CLOSED'] } } }));
      expect(d.body.queue.unassigned).toBeGreaterThan(0);
      expect((await dev.get('/tickets?view=all')).body.total).toBe(await prisma.ticket.count());
      // Notified of the assignment.
      expect(await prisma.notification.count({ where: { userId: devId, type: 'TICKET_ASSIGNED', ticketId: mine.id } })).toBe(1);
    });

    it('reads the requester, replies, keeps notes private, marks fixed, completes and reopens', async () => {
      const t = await ticket();
      await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: devId });
      const view = (await dev.get(`/tickets/${t.id}`)).body;
      expect(view.customer).toMatchObject({ name: 'Riya Shopper', email: 'riya@shop.test' });
      expect(view.description).toBe('Card payments fail at the last step');
      // The requester writes (logged by the admin): the developer is told, and owes a reply.
      expect((await admin.post(`/tickets/${t.id}/replies`, { body: 'Still failing for me', fromCustomer: true })).status).toBe(201);
      expect(await prisma.notification.count({ where: { userId: devId, type: 'CUSTOMER_REPLIED', ticketId: t.id } })).toBe(1);
      expect((await dev.get('/dashboard/developer')).body.needsReply.map((x: { id: string }) => x.id)).toContain(t.id);
      expect((await dev.post(`/tickets/${t.id}/replies`, { body: 'Found it: the gateway key had expired.' })).status).toBe(201);
      expect((await dev.get('/dashboard/developer')).body.needsReply.map((x: { id: string }) => x.id)).not.toContain(t.id);
      expect((await dev.post(`/tickets/${t.id}/notes`, { body: 'Rotated the gateway key in the vault.' })).status).toBe(201);
      const after = (await dev.get(`/tickets/${t.id}`)).body;
      expect(after.replies.map((r: { body: string }) => r.body)).not.toContain('Rotated the gateway key in the vault.');
      expect(after.notes.map((n: { body: string }) => n.body)).toContain('Rotated the gateway key in the vault.');
      expect(after.activity.length).toBeGreaterThan(0);

      expect((await dev.put(`/tickets/${t.id}/status`, { status: 'IN_PROGRESS' })).status).toBe(200);
      const events = () => prisma.outboundEvent.findMany({ where: { ticketId: t.id, type: 'ticket.status_changed' }, orderBy: { seq: 'asc' } });
      const before = (await events()).length;
      expect((await dev.put(`/tickets/${t.id}/status`, { status: 'FIXED' })).status).toBe(200);
      expect((await dev.get('/dashboard/developer')).body.counts.fixed).toBe(await prisma.ticket.count({ where: { assigneeId: devId, status: 'FIXED' } }));
      // Outside CareBridge a fixed ticket still reads as In Progress, so this change is not published at all.
      expect((await events()).length).toBe(before);
      expect((await dev.put(`/tickets/${t.id}/status`, { status: 'COMPLETED', resolution: 'Gateway key renewed' })).status).toBe(200);
      expect((await dev.post(`/tickets/${t.id}/reopen`)).status).toBe(200);
      expect(await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ status: 'REOPENED', reopenCount: 1 });
      const sent = (await events()).slice(before).map((e) => [(e.payload as { previousStatus: string }).previousStatus, (e.payload as { ticket: { status: string } }).ticket.status]);
      expect(sent).toEqual([['IN_PROGRESS', 'COMPLETED'], ['COMPLETED', 'IN_PROGRESS']]);
    });

    it('is refused every admin, payment, settings and sales function by the API', async () => {
      const t = await ticket();
      const refused = [
        () => dev.post('/users', { name: 'X', email: 'x@test.local', roleId: devRoleId, password: 'Temp-passw0rd!' }), () => dev.get('/users'),
        () => dev.patch(`/users/${devId}`, { roleId: salesRoleId }), () => dev.post('/roles', { name: 'Mine', description: '', permissions: ['tickets.view'] }),
        () => dev.patch(`/roles/${devRoleId}`, { permissions: [...DEV, 'tickets.assign'] }), () => dev.get('/settings'), () => dev.patch('/settings', { companyName: 'X' }),
        () => dev.get('/payments'), () => dev.get('/payments/settings'), () => dev.post('/payments/fees', { name: 'Fee', amount: 100 }), () => dev.get('/audit'),
        () => dev.get('/companies'), () => dev.get('/leads'), () => dev.get('/dashboard/sales'), () => dev.put(`/tickets/${t.id}/assignee`, { assigneeId: devId }),
        () => dev.post(`/tickets/${t.id}/fees`, { supportFeeId: 'x' }),
      ];
      for (const [i, call] of refused.entries()) expect((await call()).status, `call #${i}: ${call}`).toBe(403);
      // There is no way to delete a ticket or its history at all.
      expect((await dev.delete(`/tickets/${t.id}`)).status).toBe(404);
      expect((await admin.delete(`/tickets/${t.id}`)).status).toBe(404);
    });
  });

  describe('Sales Executive', () => {
    it('signs in to the Sales dashboard and has only dashboard and lead permissions', async () => {
      const me = (await sales.get('/auth/me')).body;
      expect(me).toMatchObject({ role: 'Sales Executive', roleType: 'SALES' });
      expect([...me.permissions].sort()).toEqual(['dashboard.view', 'leads.convert', 'leads.create', 'leads.edit', 'leads.view']);
    });

    it('cannot see or touch tickets, customers, admin, payments or the Developer dashboard', async () => {
      const t = await ticket();
      const refused = [
        () => sales.get('/tickets'), () => sales.get(`/tickets/${t.id}`), () => sales.post('/tickets', { customerId, subject: 'x', description: 'y' }),
        () => sales.post(`/tickets/${t.id}/replies`, { body: 'hi' }), () => sales.put(`/tickets/${t.id}/status`, { status: 'IN_PROGRESS' }), () => sales.get('/tickets/queues'),
        () => sales.get('/customers'), () => sales.get(`/customers/${customerId}`), () => sales.get('/services'), () => sales.get('/proposals'), () => sales.get('/reports/overview'),
        () => sales.get('/payments'), () => sales.get('/users'), () => sales.get('/roles'), () => sales.post('/roles', { name: 'Mine', description: '', permissions: ['leads.view'] }),
        () => sales.patch(`/roles/${salesRoleId}`, { permissions: ['leads.view', 'leads.view_all'] }), () => sales.patch(`/users/${salesId}`, { roleId: devRoleId }),
        () => sales.get('/settings'), () => sales.get('/audit'), () => sales.get('/dashboard/developer'),
      ];
      for (const [i, call] of refused.entries()) expect((await call()).status, `call #${i}: ${call}`).toBe(403);
      const general = (await sales.get('/dashboard')).body;
      expect([general.tickets, general.recent, general.customers, general.proposals, general.mine]).toEqual([null, null, null, null, null]);
    });

    it('works leads and sees personal performance from the records', async () => {
      const lead = (await sales.post('/leads', { businessName: 'Lotus Yoga', contactName: 'Meera Iyer', email: 'meera@lotus.test', source: 'REFERRAL' })).body;
      expect((await sales.post(`/leads/${lead.number}/interactions`, { kind: 'CALL', outcome: 'CONNECTED', body: 'Wants a demo', requestId: randomUUID() })).status).toBe(201);
      expect((await sales.patch(`/leads/${lead.number}`, { stage: 'FOLLOW_UP', nextFollowUpAt: new Date(Date.now() + 2 * 86_400_000).toISOString() })).status).toBe(200);
      let d = (await sales.get('/dashboard/sales')).body;
      expect(d.performance).toMatchObject({ interactionsThisWeek: 1, wonThisMonth: 0, winRate: null });
      expect(d.leads).toMatchObject({ total: 1, open: 1, followUp: 1, all: false });
      expect(d.upcoming.map((x: { number: string }) => x.number)).toEqual([lead.number]);
      expect(d.team).toBeNull();
      const conv = await sales.post(`/leads/${lead.number}/convert`, {});
      expect(conv.status, conv.text).toBe(200);
      expect(conv.body.visible).toBe(false); // no customer access: converting does not open the customer to them
      d = (await sales.get('/dashboard/sales')).body;
      expect(d.performance).toMatchObject({ wonThisMonth: 1, winRate: 100 });
      expect(d.activity[0]).toMatchObject({ lead: { number: lead.number } });
    });

    it('gets leads assigned by the Admin, who monitors the whole team', async () => {
      const l = (await admin.post('/leads', { businessName: 'Sunrise Salon', contactName: 'Kavya Rao', phone: '9811122334', ownerId: salesId })).body;
      expect((await sales.get(`/leads/${l.number}`)).status).toBe(200);
      expect(await prisma.notification.count({ where: { userId: salesId, type: 'LEAD_ASSIGNED' } })).toBe(1);
      const d = (await admin.get('/dashboard/sales')).body;
      expect(d.team.find((r: { id: string }) => r.id === salesId)).toMatchObject({ leads: 2, open: 1, won: 1 });
      expect((await admin.get('/dashboard')).body.sales.length).toBe(1);
    });
  });

  it('leaves the Manager exactly as before: General type, same permissions, standard dashboard', async () => {
    const me = (await manager.get('/auth/me')).body;
    expect(me).toMatchObject({ role: 'Manager', roleType: 'GENERAL' });
    expect([...me.permissions].sort()).toEqual([...DEFAULT_MANAGER_PERMISSIONS].sort());
    expect((await manager.get('/dashboard')).status).toBe(200);
    expect((await manager.get('/leads')).status).toBe(403);
  });
});
