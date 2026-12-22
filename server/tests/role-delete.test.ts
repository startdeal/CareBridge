// Deleting a custom role: who may, which roles never, people still holding it, and that nothing else is touched.
import { beforeEach, describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, type Permission } from '@sscc/shared';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

let R: Awaited<ReturnType<typeof reset>>;
let admin: Client;
let adminId = '';
const SUPPORT: Permission[] = ['dashboard.view', 'tickets.view', 'tickets.reply'];

/** Everything a role deletion must leave alone. */
const snapshot = async () => ({
  users: await prisma.user.findMany({ orderBy: { id: 'asc' }, select: { id: true, roleId: true, isActive: true } }),
  others: await prisma.rolePermission.findMany({ where: { role: { name: { not: 'Support Agent' } } }, orderBy: [{ roleId: 'asc' }, { permission: 'asc' }] }),
  tickets: await prisma.ticket.findMany({ orderBy: { id: 'asc' }, select: { id: true, assigneeId: true, status: true } }),
  replies: await prisma.ticketReply.count(), customers: await prisma.customer.count(), leads: await prisma.lead.count(),
});

beforeEach(async () => {
  R = await reset();
  const a = await makeUser('Ada Admin', R.admin.id);
  adminId = a.id;
  admin = await signIn(a);
});

describe('deleting a role', () => {
  it('removes an unused custom role and only its own permission links, and records it', async () => {
    const role = await makeRole('Support Agent', SUPPORT);
    // Business records made by someone who used to have the role and has since moved on.
    const former = await makeUser('Former Agent', role.id);
    const customerId = (await admin.post('/customers', { name: 'Riya Shopper', email: 'riya@shop.test' })).body.id;
    const t = (await admin.post('/tickets', { customerId, subject: 'Login fails', description: 'Since today', assigneeId: former.id })).body;
    expect(t.id).toBeTruthy();
    expect((await admin.post(`/tickets/${t.id}/replies`, { body: 'Looking into it' })).status).toBe(201);
    expect((await admin.patch(`/users/${former.id}`, { roleId: R.manager.id })).status).toBe(200);
    const before = await snapshot();

    const r = await admin.delete(`/roles/${role.id}`);
    expect(r.status, r.text).toBe(200);
    expect(r.body).toEqual({ ok: true, name: 'Support Agent' });
    expect(await prisma.role.count({ where: { id: role.id } })).toBe(0);
    expect(await prisma.rolePermission.count({ where: { roleId: role.id } })).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect((await admin.get('/roles')).body.map((x: { name: string }) => x.name)).toEqual(['Admin', 'Manager']);

    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'role.delete' } });
    expect(log).toMatchObject({ actorId: adminId, entityType: 'Role', entityId: role.id, entityName: 'Support Agent' });
    expect(log.details).toEqual({ type: 'General', description: '', permissions: [...SUPPORT].sort(), permissionLinksRemoved: 3 });
    expect((await admin.delete(`/roles/${role.id}`)).status).toBe(404);
  });

  it('refuses while anyone has the role, deactivated people included, and changes nothing', async () => {
    const role = await makeRole('Support Agent', SUPPORT);
    const [active, gone] = [await makeUser('Active Agent', role.id), await makeUser('Gone Agent', role.id)];
    await prisma.user.update({ where: { id: gone.id }, data: { isActive: false } });
    const before = await snapshot();
    let r = await admin.delete(`/roles/${role.id}`);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'ROLE_IN_USE', message: '2 people have this role (1 deactivated). Move them to another role on the Team page first.', details: { people: 2, inactive: 1 } });
    expect(await snapshot()).toEqual(before);
    expect(await prisma.rolePermission.count({ where: { roleId: role.id } })).toBe(3);

    await admin.patch(`/users/${active.id}`, { roleId: R.manager.id });
    r = await admin.delete(`/roles/${role.id}`);
    expect(r.body.error).toMatchObject({ code: 'ROLE_IN_USE', message: '1 person has this role (1 deactivated). Move them to another role on the Team page first.' });
    await admin.patch(`/users/${gone.id}`, { roleId: R.manager.id });
    expect((await admin.delete(`/roles/${role.id}`)).status).toBe(200);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: gone.id } })).toMatchObject({ isActive: false, roleId: R.manager.id });
    expect(await prisma.auditLog.count({ where: { action: 'role.delete' } })).toBe(1);
  });

  it('never deletes a built-in role, whoever asks', async () => {
    const ops = await signIn(await makeUser('Ops', (await makeRole('Everything', ALL_PERMISSIONS)).id));
    for (const c of [admin, ops]) for (const id of [R.admin.id, R.manager.id]) {
      const r = await c.delete(`/roles/${id}`);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('SYSTEM_ROLE');
    }
    expect(await prisma.role.count({ where: { key: { not: null } } })).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: 'role.delete' } })).toBe(0);
  });

  it('is refused to anyone without role management, or with less access than the role', async () => {
    const role = await makeRole('Support Agent', SUPPORT);
    const big = await makeRole('Big Role', ['roles.manage', 'audit.view', 'users.view']);
    const manager = await signIn(await makeUser('Mo Manager', R.manager.id));
    const dev = await signIn(await makeUser('Dev Dana', (await makeRole('Developer', ['dashboard.view', 'tickets.view', 'tickets.reply'])).id));
    const sales = await signIn(await makeUser('Sana Sales', (await makeRole('Sales Executive', ['dashboard.view', 'leads.view'])).id));
    for (const c of [manager, dev, sales]) expect((await c.delete(`/roles/${role.id}`)).status).toBe(403);
    expect((await new Client().delete(`/roles/${role.id}`)).status).toBe(401);
    // Holds role management, but deleting a role with more access than their own is not theirs to do.
    const roleAdmin = await signIn(await makeUser('Rae Roles', (await makeRole('Role Keeper', ['roles.manage', 'users.view'])).id));
    const r = await roleAdmin.delete(`/roles/${big.id}`);
    expect([r.status, r.body.error.message]).toEqual([403, 'You cannot delete a role with more access than your own.']);
    expect((await roleAdmin.delete(`/roles/${role.id}`)).status).toBe(403); // SUPPORT has ticket access Rae lacks
    expect(await prisma.role.count({ where: { id: { in: [role.id, big.id] } } })).toBe(2);
    // Their own role has a holder (them), so it cannot go either.
    const own = await prisma.user.findFirstOrThrow({ where: { name: 'Rae Roles' } });
    expect((await roleAdmin.delete(`/roles/${own.roleId}`)).body.error.code).toBe('ROLE_IN_USE');
  });

  it('stays consistent when someone is given the role at the same moment', async () => {
    for (let i = 0; i < 5; i++) {
      const role = await makeRole(`Racing ${i}`, SUPPORT);
      const u = await makeUser(`Racer ${i}`, R.manager.id);
      const [del, move] = await Promise.all([admin.delete(`/roles/${role.id}`), admin.patch(`/users/${u.id}`, { roleId: role.id })]);
      const user = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
      const exists = (await prisma.role.count({ where: { id: role.id } })) === 1;
      if (exists) {
        // The move won: the person has the role and the delete was refused.
        expect([del.status, del.body.error.code, move.status, user.roleId]).toEqual([409, 'ROLE_IN_USE', 200, role.id]);
      } else {
        // The delete won: the move failed cleanly and the person kept their old role.
        expect(del.status).toBe(200);
        expect([400, 409]).toContain(move.status);
        expect(user.roleId).toBe(R.manager.id);
      }
    }
  });
});
