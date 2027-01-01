// The permission registry: its declarations, how the database follows them, role editing around them, and that every API
// route has a permission check.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_ONLY_PERMISSIONS, ALL_PERMISSIONS, allowedForRoleType, DEFAULT_MANAGER_PERMISSIONS, PERMISSIONS, permissionProblems, withRequired, type Permission, type PermissionDef } from '@sscc/shared';
import { syncPermissions } from '../src/services/permissions.ts';
import { type Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

const def = (key: string, o: Partial<PermissionDef> = {}): PermissionDef => ({ key, module: 'Expenses', feature: 'Claims', action: 'View', label: `Label of ${key}`, description: 'What it does', requires: null, roleTypes: ['GENERAL'], adminOnly: false, ...o });
const links = async () => (await prisma.rolePermission.findMany({ orderBy: [{ roleId: 'asc' }, { permission: 'asc' }] })).map((x) => `${x.roleId}:${x.permission}`);
const held = async (roleId: string) => (await prisma.rolePermission.findMany({ where: { roleId } })).map((x) => x.permission).sort();
const forget = (key: string) => prisma.permission.delete({ where: { key } }); // as if this version had just introduced it

let R: Awaited<ReturnType<typeof reset>>, admin: Client, manager: Client;
beforeAll(async () => {
  R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  manager = await signIn(await makeUser('Mo Manager', R.manager.id));
});
beforeEach(async () => { await prisma.permission.deleteMany({}); await prisma.auditLog.deleteMany({}); await syncPermissions(); });

describe('the registry', () => {
  it('is sound, and mistakes in declarations are found', async () => {
    expect(permissionProblems()).toEqual([]);
    expect(new Set(ALL_PERMISSIONS).size).toBe(PERMISSIONS.length);
    expect(permissionProblems([def('a.view'), def('a.view'), def('Bad Key'), def('a.edit', { requires: 'a.gone' }), def('b.view', { requires: 'b.edit' }), def('b.edit', { requires: 'b.view' }), def('c.view'), def('c.edit', { requires: 'c.view', roleTypes: ['GENERAL', 'SALES'] }), def('d.view', { label: ' ' })]))
      .toEqual(['a.view is declared twice', 'Bad Key is not a key like "module.action"', 'a.edit needs a.gone, which is not declared', 'b.view needs itself', 'b.edit needs itself', 'c.edit is for SALES roles, but c.view, which it needs, is not', 'd.view needs a label and a description']);
    await expect(syncPermissions([def('a.view'), def('a.view')])).rejects.toThrow('declared twice');
    expect(await prisma.permission.count({ where: { retiredAt: { not: null } } })).toBe(0); // nothing was stored
  });

  it('keeps the keys, limits and needs roles already rely on', () => {
    // Keys are stored with roles: never rename or reuse one. A new one is added to the registry only, not here.
    const was: Record<string, string> = {
      dashboard: 'view:DS', customers: 'view:DS view_all create edit delete internal_notes', leads: 'view:S view_all:S create:S edit:S assign:S convert:S',
      tickets: 'view:D view_all:D create:D edit:D assign:D change_priority:D change_status:D reply:D internal_notes:D propose:D', services: 'view create manage', reports: 'view:D', users: 'view create manage', audit: 'view',
    };
    for (const [m, list] of Object.entries(was)) for (const x of list.split(' ')) {
      const [name, types = ''] = x.split(':'), key = `${m}.${name}` as Permission;
      expect(ALL_PERMISSIONS).toContain(key);
      expect([key, allowedForRoleType('GENERAL', key), allowedForRoleType('DEVELOPER', key), allowedForRoleType('SALES', key)]).toEqual([key, true, types.includes('D'), types.includes('S')]);
      expect(withRequired([key]).sort()).toEqual([...new Set([key, ...(name === 'view' || ['dashboard', 'reports', 'audit'].includes(m) ? [] : [`${m}.view`])])].sort());
    }
    expect([...ADMIN_ONLY_PERMISSIONS].sort()).toEqual(['attendance.approve', 'attendance.manage', 'attendance.view_all', 'customers.assign_manager', 'leads.bulk_assign', 'leads.import_history', 'payments.export', 'payments.refund', 'roles.manage', 'services.sync', 'settings.manage']);
    // Sales targets: for General roles that see the whole team, never a Sales role, which would set its own.
    for (const k of ['leads.targets_create', 'leads.targets_edit', 'leads.targets_delete'] as const) {
      expect([allowedForRoleType('GENERAL', k), allowedForRoleType('DEVELOPER', k), allowedForRoleType('SALES', k)], k).toEqual([true, false, false]);
      expect(withRequired([k]).sort()).toEqual([k, 'leads.view', 'leads.view_all'].sort());
    }
    for (const k of ADMIN_ONLY_PERMISSIONS) for (const t of ['GENERAL', 'DEVELOPER', 'SALES'] as const) expect(allowedForRoleType(t, k), k).toBe(false);
  });
});

describe('synchronization', () => {
  it('starts with nothing new, and changes nothing when run again', async () => {
    expect(await prisma.permission.count()).toBe(PERMISSIONS.length);
    expect(await prisma.permission.count({ where: { reviewedAt: null } })).toBe(0);
    const before = await prisma.permission.findMany({ orderBy: { key: 'asc' } });
    expect(await syncPermissions()).toEqual({ added: [], retired: [], returned: [], updated: [] });
    expect(await prisma.permission.findMany({ orderBy: { key: 'asc' } })).toEqual(before);
    expect(await prisma.auditLog.count()).toBe(0);
  });

  it('adds a new permission once, marked new, recorded, and given to no role', async () => {
    const before = await links();
    // Several servers starting together.
    const rs = await Promise.all([1, 2, 3].map(() => syncPermissions([...PERMISSIONS, def('expenses.approve', { action: 'Approve' })])));
    expect(rs.map((r) => r.added.length).sort()).toEqual([0, 0, 1]);
    expect(await prisma.permission.findUniqueOrThrow({ where: { key: 'expenses.approve' } })).toMatchObject({ module: 'Expenses', feature: 'Claims', action: 'Approve', reviewedAt: null, retiredAt: null });
    expect(await links()).toEqual(before);
    expect(await prisma.auditLog.findMany()).toEqual([expect.objectContaining({ action: 'permission.sync', actorType: 'SYSTEM', entityType: 'Role', details: { added: ['expenses.approve'] } })]);
    expect((await syncPermissions([...PERMISSIONS, def('expenses.approve', { action: 'Approve', label: 'Approve claims' })])).updated).toEqual(['expenses.approve']);
    expect(await prisma.permission.findUniqueOrThrow({ where: { key: 'expenses.approve' } })).toMatchObject({ label: 'Approve claims', reviewedAt: null });
  });

  it('retires a removed permission without deleting it or what roles hold, and brings it back', async () => {
    const role = await makeRole('Reporter', ['reports.view', 'dashboard.view']), before = await links();
    expect((await syncPermissions(PERMISSIONS.filter((p) => p.key !== 'reports.view'))).retired).toEqual(['reports.view']);
    expect((await prisma.permission.findUniqueOrThrow({ where: { key: 'reports.view' } })).retiredAt).not.toBeNull();
    expect(await links()).toEqual(before);
    expect((await syncPermissions()).returned).toEqual(['reports.view']);
    expect(await prisma.permission.findUniqueOrThrow({ where: { key: 'reports.view' } })).toMatchObject({ retiredAt: null, reviewedAt: null }); // Admin is shown it again
    expect(await held(role.id)).toEqual(['dashboard.view', 'reports.view']);
  });
});

describe('managing roles', () => {
  it('shows Admin every permission, marks new ones until seen, and leaves giving them to Admin', async () => {
    await forget('audit.view');
    const list = async () => (await admin.get('/roles/permissions')).body as { permissions: (PermissionDef & { isNew: boolean })[]; retired: unknown[] };
    const got = await list(); // the page synchronizes by itself if the start-up run had failed
    expect(got.permissions.map((p) => p.key)).toEqual(PERMISSIONS.map((p) => p.key));
    expect(got.permissions.filter((p) => p.isNew)).toEqual([expect.objectContaining({ key: 'audit.view', module: 'Audit', action: 'View', label: 'View audit log' })]);
    expect((await admin.get('/auth/me')).body.permissions).toContain('audit.view'); // Admin has it at once
    expect((await manager.get('/audit')).status).toBe(403); // nobody else does

    const perms = [...DEFAULT_MANAGER_PERMISSIONS];
    expect((await admin.patch(`/roles/${R.manager.id}`, { permissions: [...perms, 'audit.view'] })).status).toBe(200);
    expect((await manager.get('/audit')).status).toBe(200); // the same session, no signing in again
    expect((await manager.get('/auth/me')).body.permissions).toContain('audit.view');
    expect((await admin.patch(`/roles/${R.manager.id}`, { permissions: perms })).status).toBe(200);
    expect((await manager.get('/audit')).status).toBe(403);
    const log = await prisma.auditLog.findMany({ where: { action: 'role.update' }, orderBy: { createdAt: 'asc' } });
    expect(log.map((x) => [x.actorName, x.entityName, x.details])).toEqual([['Ada Admin', 'Manager', { added: ['audit.view'], removed: [] }], ['Ada Admin', 'Manager', { added: [], removed: ['audit.view'] }]]);

    expect((await manager.post('/roles/permissions/review', { keys: ['audit.view'] })).status).toBe(403);
    for (let i = 0; i < 2; i++) expect((await admin.post('/roles/permissions/review', { keys: ['audit.view', 'no.such'] })).status).toBe(200);
    expect((await list()).permissions.filter((p) => p.isNew)).toEqual([]);
    expect(await prisma.auditLog.count({ where: { action: 'permission.review' } })).toBe(1);
  });

  it('is for Admin alone, even for a role that has the permission stored', async () => {
    const old = await makeRole('Role Keeper', ['roles.manage', 'users.view']), c = await signIn(await makeUser('Rae Roles', old.id));
    const target = await makeRole('Target', ['tickets.view']), before = await links();
    expect((await c.get('/auth/me')).body.permissions).toEqual(['users.view']);
    const tries = [() => c.get('/roles/permissions'), () => c.post('/roles', { name: 'Mine', description: '', permissions: ['tickets.view'] }), () => c.patch(`/roles/${target.id}`, { permissions: [] }), () => c.patch(`/roles/${old.id}`, { permissions: ['audit.view'] }), () => c.delete(`/roles/${target.id}`)];
    for (const t of tries) expect((await t()).status).toBe(403);
    expect((await c.get('/roles')).status).toBe(200); // still needed to choose a role for a team member
    expect((await admin.patch(`/roles/${target.id}`, { permissions: ['roles.manage'] })).status).toBe(400);
    expect((await admin.patch(`/roles/${R.admin.id}`, { permissions: ['tickets.view'] })).status).toBe(409);
    expect(await links()).toEqual(before);
  });

  it('keeps stored permissions this version does not know, and never doubles one', async () => {
    const role = await prisma.role.create({ data: { name: 'Legacy', permissions: { create: ['tickets.view', 'tickets.reply', 'expenses.view', 'settings.manage'].map((permission) => ({ permission })) } } });
    const shown = async () => (await admin.get('/roles')).body.find((r: { id: string }) => r.id === role.id);
    expect(await shown()).toMatchObject({ kept: expect.arrayContaining(['expenses.view', 'settings.manage']) });
    expect((await shown()).permissions.sort()).toEqual(['tickets.reply', 'tickets.view']);
    expect((await admin.patch(`/roles/${role.id}`, { permissions: ['tickets.view', 'tickets.view', 'tickets.edit'] })).status).toBe(200);
    expect(await held(role.id)).toEqual(['expenses.view', 'settings.manage', 'tickets.edit', 'tickets.view']);
    expect((await admin.patch(`/roles/${role.id}`, { description: 'Only the text' })).status).toBe(200);
    expect(await held(role.id)).toHaveLength(4);
    const c = await signIn(await makeUser('Lee Legacy', role.id));
    expect((await c.get('/settings')).status).toBe(403);
    // Unknown ones cannot be handed out.
    expect((await admin.patch(`/roles/${role.id}`, { permissions: ['expenses.view'] })).status).toBe(400);
  });

  it('refuses to save over a change made meanwhile', async () => {
    const role = await makeRole('Shared', ['tickets.view']), seen = role.updatedAt.toISOString();
    const rs = await Promise.all([admin.patch(`/roles/${role.id}`, { permissions: ['tickets.view', 'tickets.reply'], seen }), admin.patch(`/roles/${role.id}`, { permissions: ['tickets.view', 'tickets.edit'], seen })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)!.body.error.code).toBe('ROLE_CHANGED');
    expect(await held(role.id)).toHaveLength(2);
  });

  it('gives a Developer or Sales role no new permission by accident', () => {
    const d = def('leads.score', { module: 'Leads' }); // declared without role types
    expect([d.roleTypes.includes('SALES'), d.roleTypes.includes('DEVELOPER')]).toEqual([false, false]);
  });
});

describe('every API route', () => {
  const dir = path.join(import.meta.dirname, '../src');
  const files = readdirSync(path.join(dir, 'routes')).map((f) => [f, readFileSync(path.join(dir, 'routes', f), 'utf8')] as const);
  /** Routes that decide inside, or are for everyone signed in, each looked at. A new route needs a guard or a reason here. */
  const REVIEWED: Record<string, string> = {
    'auth.ts': 'signing in and out, and one\'s own name and password', 'notifications.ts': 'one\'s own notifications',
    'attendance.ts get /map': 'employees and attendance.view_all', 'attendance.ts get /punches/:id/photo': 'one\'s own, or attendance.view_all',
    'leads.ts put /targets': 'leads.targets_create, _edit or _delete, by what is stored', 'leads.ts put /targets/:userId': 'the same',
    'services.ts post /sync-socialsell': 'services.sync', 'services.ts patch /:id': 'by proposal', 'services.ts post /:id/resend': 'by proposal', 'services.ts delete /:id': 'by proposal', 'services.ts put /:id/status': 'by proposal',
    'services.ts get /': 'payments: Admin or services.manage', 'services.ts get /export': 'payments.export', 'services.ts get /fees': 'settings.manage or services.create', 'services.ts get /settings': 'settings.manage',
    'services.ts post /:id/simulate-refund': 'payments.refund', 'services.ts post /:id/refund': 'payments.refund',
    ...Object.fromEntries(['get /unread-count', 'get /people', 'get /search', 'get /files/:id', 'get /conversations', 'get /conversations/:id', 'get /conversations/:id/messages', 'get /conversations/:id/messages/:messageId/readers', 'post /conversations/:id/read', 'post /conversations/:id/messages', 'post /direct'].map((r) => [`messages.ts ${r}`, 'one\'s own conversations'])),
    ...Object.fromEntries(['patch', 'delete'].map((m) => [`messages.ts ${m} /conversations/:id/messages/:messageId`, 'one\'s own messages; see message-changes.test.ts'])),
    'users.ts get /': 'roles: roles.manage or users.view',
  };
  it('checks a permission, or is on the reviewed list', () => {
    const unguarded: string[] = []; let n = 0;
    for (const [file, src] of files) {
      const guarded = new Map([...src.matchAll(/^(\w+Router)\.use\((requirePermission|requireAnyPermission)\(([^)]*)\)/gm)].map((m) => [m[1]!, m[3]!]));
      for (const m of src.matchAll(/^\s*(\w+Router)\.(get|post|put|patch|delete)\((?:'([^']+)'|(\w+)),(.*)$/gm)) {
        n++;
        const [, router, method, quoted, name, rest] = m, url = quoted ?? name!, own = /require(Any)?Permission\(|employeeOnly|^ bulk,/.test(rest!);
        // Reading may rest on the router's guard. Changing something needs its own, unless the router's is a managing one.
        const byRouter = guarded.has(router!) && (method === 'get' || guarded.get(router!)!.includes('.manage'));
        if (!own && !byRouter && !REVIEWED[file] && !REVIEWED[`${file} ${method} ${url}`]) unguarded.push(`${file} ${method} ${url}`);
      }
    }
    expect(unguarded).toEqual([]);
    expect(n).toBeGreaterThan(120);
  });

  it('uses every permission that is declared, so none is offered that does nothing', () => {
    const src = [...files.map(([, s]) => s), ...readdirSync(path.join(dir, 'services')).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(path.join(dir, 'services', f), 'utf8'))].join('\n');
    expect(ALL_PERMISSIONS.filter((k) => !src.includes(`'${k}'`))).toEqual([]);
  });
});
