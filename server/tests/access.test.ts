import { beforeAll, describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS } from '@sscc/shared';
import { assertAnotherAdmin } from '../src/services/roles.ts';
import { Client, makeRole, makeUser, PASSWORD, prisma, reset, signIn } from './helpers.ts';

let admin: Client, manager: Client;
let U: Record<'admin' | 'manager', { id: string; email: string }>;
let R: Awaited<ReturnType<typeof reset>>;
let customerId: string, hiddenCustomerId: string;

const newTicket = async (c: Client, body: object = {}) => {
  const r = await c.post('/tickets', { customerId, subject: 'Cannot log in', description: 'Details', ...body });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; number: string };
};

beforeAll(async () => {
  R = await reset();
  U = { admin: await makeUser('Ada Admin', R.admin.id), manager: await makeUser('Max Manager', R.manager.id) };
  [admin, manager] = await Promise.all([signIn(U.admin), signIn(U.manager)]);
  customerId = (await admin.post('/customers', { name: 'Acme Owner', company: 'Acme', email: 'owner@acme.test' })).body.id;
  hiddenCustomerId = (await admin.post('/customers', { name: 'Hidden Co', email: 'x@hidden.test' })).body.id;
});

describe('authentication', () => {
  it('signs in admin and manager, and reports their permissions', async () => {
    const a = await admin.get('/auth/me'), m = await manager.get('/auth/me');
    expect(a.body.permissions.sort()).toEqual([...ALL_PERMISSIONS].sort());
    expect(m.body.role).toBe('Manager');
    expect(m.body.permissions).not.toContain('users.view');
  });
  it('sets an HttpOnly cookie and stores neither password nor session token in plain form', async () => {
    const r = await new Client().login(U.admin.email);
    const cookie = String(r.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i); expect(cookie).toMatch(/SameSite=Lax/i);
    const token = /sscc_session_[0-9]+=([^;]+)/.exec(cookie)![1]!;
    expect(await prisma.session.findUnique({ where: { id: token } })).toBeNull();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: U.admin.id } })).passwordHash).toMatch(/^scrypt\$/);
  });
  it('rejects wrong passwords and unknown emails with the same answer', async () => {
    const a = await new Client().login(U.admin.email, 'wrong'), b = await new Client().login('nobody@test.local', 'wrong');
    expect([a.status, b.status]).toEqual([401, 401]);
    expect(a.body).toEqual(b.body);
  });
  it('locks an account after repeated failures', async () => {
    const u = await makeUser('Locky', R.manager.id);
    for (let i = 0; i < 8; i++) await new Client().login(u.email, 'wrong');
    expect((await new Client().login(u.email)).status).toBe(401);
  });
  it('ends the session on logout', async () => {
    const c = await signIn(U.manager);
    expect((await c.get('/auth/me')).status).toBe(200);
    await c.post('/auth/logout');
    expect((await c.get('/auth/me')).status).toBe(401);
  });
  it('makes a copied session cookie useless after logout, and lets no browser store what the API returned', async () => {
    const cookie = (await new Client().login(U.manager.email)).headers['set-cookie']![0]!.split(';')[0]!;
    const as = (m: 'get' | 'post', url: string) => new Client()[m](url).set('Cookie', cookie);
    const r = await as('get', '/dashboard');
    expect([r.status, r.headers['cache-control']]).toEqual([200, 'no-store']);
    const out = await as('post', '/auth/logout');
    expect(out.status).toBe(200);
    expect(out.headers['set-cookie']![0]).toMatch(/Expires=Thu, 01 Jan 1970/);
    for (const url of ['/auth/me', '/dashboard', '/tickets', '/notifications/unread-count']) expect((await as('get', url)).status, url).toBe(401);
    expect((await as('post', '/auth/logout')).status).toBe(401); // the web app treats this as already signed out
  });
  it('blocks requests from other sites', async () => {
    const c = await signIn(U.admin);
    expect((await c.agent.post('/api/tickets').send({})).body.error.code).toBe('CSRF');
    expect((await c.post('/tickets', {}).set('Origin', 'https://evil.test')).body.error.code).toBe('CSRF');
  });
  it('forces a new password before anything else, then signs out other devices', async () => {
    await admin.post('/users', { name: 'Fresh', email: 'fresh@test.local', roleId: R.manager.id, password: PASSWORD });
    const c = await signIn({ email: 'fresh@test.local' }), second = await signIn({ email: 'fresh@test.local' });
    expect((await c.get('/tickets')).body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await c.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'short' })).status).toBe(400);
    expect((await c.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'Another-passw0rd' })).status).toBe(200);
    expect((await c.get('/tickets')).status).toBe(200);
    expect((await second.get('/auth/me')).status).toBe(401);
  });
  it('signs a deactivated user out immediately and refuses a new sign-in', async () => {
    const u = await makeUser('Gone', R.manager.id);
    const c = await signIn(u);
    expect((await admin.patch(`/users/${u.id}`, { isActive: false })).status).toBe(200);
    expect((await c.get('/auth/me')).status).toBe(401);
    expect((await new Client().login(u.email)).status).toBe(403);
    await admin.patch(`/users/${u.id}`, { isActive: true });
    expect((await new Client().login(u.email)).status).toBe(200);
  });
});

describe('unauthorised access', () => {
  const routes: [string, string][] = [['get', '/dashboard'], ['get', '/customers'], ['post', '/customers'], ['get', '/tickets'], ['post', '/tickets'], ['get', '/services'], ['get', '/proposals'], ['get', '/notifications'], ['get', '/reports'], ['get', '/reports/export?kind=tickets'], ['get', '/users'], ['get', '/roles'], ['get', '/audit'], ['get', '/settings'], ['get', '/settings/api-keys'], ['post', '/settings/webhooks']];
  it.each(routes)('needs a session: %s %s', async (m, url) => { expect((await (new Client()[m as 'get'](url))).status).toBe(401); });

  it('gives a role with no permissions nothing at all', async () => {
    const c = await signIn(await makeUser('Nobody', (await makeRole('Nothing', [])).id));
    for (const [m, url] of routes.filter(([, u]) => u !== '/notifications')) expect((await c[m as 'get'](url)).status, `${m} ${url}`).toBe(403);
  });
  it('checks each action permission on the server, not only the menu', async () => {
    const t = await newTicket(admin);
    const c = await signIn(await makeUser('Viewer', (await makeRole('Viewer', ['tickets.view', 'tickets.view_all', 'customers.view', 'customers.view_all', 'services.view'])).id));
    expect((await c.get(`/tickets/${t.id}`)).status).toBe(200);
    const denied = [
      () => c.post('/tickets', { customerId, subject: 'x', description: 'x' }), () => c.patch(`/tickets/${t.id}`, { subject: 'x' }), () => c.put(`/tickets/${t.id}/assignee`, { assigneeId: U.manager.id }),
      () => c.put(`/tickets/${t.id}/priority`, { priority: 'HIGH' }), () => c.put(`/tickets/${t.id}/status`, { status: 'CLOSED' }), () => c.post(`/tickets/${t.id}/reopen`), () => c.post(`/tickets/${t.id}/replies`, { body: 'x' }),
      () => c.post(`/tickets/${t.id}/notes`, { body: 'x' }), () => c.post(`/tickets/${t.id}/attachments`), () => c.post('/customers', { name: 'x', email: 'x@x.test' }), () => c.patch(`/customers/${customerId}`, { name: 'x' }), () => c.delete(`/customers/${customerId}`),
      () => c.get(`/customers/${customerId}/notes`), () => c.post('/proposals', { customerId, title: 'x' }), () => c.post('/services', { name: 'x' }), () => c.get('/dashboard'), () => c.get('/reports'),
    ];
    for (const [i, f] of denied.entries()) expect((await f()).status, `#${i}`).toBe(403);
  });
  it('hides records outside a manager\'s scope', async () => {
    const t = await newTicket(admin, { customerId: hiddenCustomerId, subject: 'Secret ticket' });
    expect((await manager.get(`/tickets/${t.id}`)).status).toBe(404);
    expect((await manager.put(`/tickets/${t.number}/priority`, { priority: 'LOW' })).status).toBe(404);
    expect((await manager.get(`/customers/${hiddenCustomerId}`)).status).toBe(404);
    expect((await manager.get('/tickets?q=Secret')).body.total).toBe(0);
    expect((await manager.get('/customers')).body.items.map((c: { id: string }) => c.id)).not.toContain(hiddenCustomerId);
    expect((await manager.post('/tickets', { customerId: hiddenCustomerId, subject: 'x', description: 'x' })).status).toBe(404);
    expect((await manager.get('/reports/export?kind=tickets')).text).not.toContain('Secret ticket');
    await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: U.manager.id });
    expect((await manager.get(`/tickets/${t.id}`)).status).toBe(200);
    expect((await manager.get(`/customers/${hiddenCustomerId}`)).status).toBe(200);
    await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: null });
    expect((await manager.get(`/tickets/${t.id}`)).status).toBe(404);
  });
});

describe('roles and users', () => {
  it('lets an admin create a custom role whose permissions apply, and change at once', async () => {
    const r = await admin.post('/roles', { name: 'Support Agent', description: 'Front line', permissions: ['tickets.view_all', 'tickets.reply'] });
    expect(r.status).toBe(201);
    const c = await signIn(await makeUser('Sam Support', r.body.id));
    expect((await c.get('/auth/me')).body.permissions.sort()).toEqual(['tickets.reply', 'tickets.view', 'tickets.view_all']); // tickets.view is implied
    expect((await c.get('/customers')).status).toBe(403);
    await admin.patch(`/roles/${r.body.id}`, { permissions: ['customers.view'] });
    expect((await c.get('/customers')).status).toBe(200);
    expect((await c.get('/tickets')).status).toBe(403);
    expect((await admin.delete(`/roles/${r.body.id}`)).status).toBe(409); // still in use
    expect((await admin.post('/roles', { name: 'Bad', description: '', permissions: ['nope.nope'] })).status).toBe(400);
  });
  it('protects the last active administrator and the Admin role', async () => {
    const second = await makeUser('Second Admin', R.admin.id);
    const c2 = await signIn(second);
    expect((await c2.patch(`/users/${U.admin.id}`, { isActive: false })).status).toBe(200);
    expect((await c2.patch(`/users/${second.id}`, { isActive: false })).status).toBe(400); // not yourself
    const ops = await signIn(await makeUser('Ops', (await makeRole('Everything', ALL_PERMISSIONS)).id));
    // However many permissions a custom role holds, it cannot touch an Admin.
    for (const body of [{ isActive: false }, { roleId: R.manager.id }]) expect((await ops.patch(`/users/${second.id}`, body)).status).toBe(403);
    await expect(prisma.$transaction((tx) => assertAnotherAdmin(tx, second.id))).rejects.toMatchObject({ code: 'LAST_ADMIN' });
    expect((await c2.patch(`/users/${U.admin.id}`, { isActive: true })).status).toBe(200);
    admin = await signIn(U.admin);
    expect((await admin.patch(`/users/${second.id}`, { isActive: false })).status).toBe(200);
    expect((await admin.patch(`/roles/${R.admin.id}`, { permissions: [] })).status).toBe(409);
    expect((await admin.delete(`/roles/${R.admin.id}`)).status).toBe(409);
    expect((await ops.delete(`/roles/${R.admin.id}`)).status).toBe(403);
  });
  it('keeps one admin even when two demotions race', async () => {
    const [a, b] = [await makeUser('Race A', R.admin.id), await makeUser('Race B', R.admin.id)];
    const [ca, cb] = [await signIn(a), await signIn(b)];
    expect((await ca.patch(`/users/${U.admin.id}`, { roleId: R.manager.id })).status).toBe(200);
    // Each deactivates the other at the same moment. The loser is refused as the last admin, or was already signed out.
    const rs = (await Promise.all([ca.patch(`/users/${b.id}`, { isActive: false }), cb.patch(`/users/${a.id}`, { isActive: false })])).map((r) => r.status).sort();
    expect(rs[0]).toBe(200);
    expect([401, 409]).toContain(rs[1]);
    expect(await prisma.user.count({ where: { isActive: true, role: { key: 'ADMIN' } } })).toBe(1);
    await prisma.user.update({ where: { id: U.admin.id }, data: { roleId: R.admin.id } });
  });
  it('prevents privilege escalation', async () => {
    const role = await makeRole('HR', ['users.view', 'users.create', 'users.manage', 'roles.manage']);
    const hr = await signIn(await makeUser('Harry HR', role.id));
    expect((await hr.post('/users', { name: 'x', email: 'esc@test.local', roleId: R.admin.id, password: PASSWORD })).status).toBe(403);
    expect((await hr.patch(`/users/${U.manager.id}`, { roleId: R.admin.id })).status).toBe(403);
    expect((await hr.post(`/users/${U.admin.id}/reset-password`, { password: 'Hijacked-pass1' })).status).toBe(403);
    expect((await hr.patch(`/users/${U.admin.id}`, { email: 'mine@test.local' })).status).toBe(403);
    expect((await hr.post('/roles', { name: 'Sneaky', description: '', permissions: ['settings.manage'] })).status).toBe(403);
    expect((await hr.patch(`/roles/${role.id}`, { permissions: ['users.view'] })).status).toBe(403); // roles are Admin's alone
  });
});
