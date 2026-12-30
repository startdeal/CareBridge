import { Router } from 'express';
import { z } from 'zod';
import { ADMIN_ROLE_KEY, ALL_PERMISSIONS, allowedForRoleType, isPermission, permissionLabel, ROLE_TYPE_LABEL, ROLE_TYPES, withRequired, type Permission, type RoleType } from '@sscc/shared';
import { hashPassword } from '../lib/crypto.ts';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { emailField, idField, pageFields, paged, paging, param, parse, required, text } from '../lib/http.ts';
import { isUniqueViolation, prisma, transaction, type Tx } from '../lib/prisma.ts';
import { requirePermission } from '../middleware/auth.ts';
import { auditScope } from '../services/access.ts';
import { actorOf, can, type Auth } from '../services/context.ts';
import { audit, diff } from '../services/records.ts';
import { permissionList, reviewPermissions } from '../services/permissions.ts';
import { assertAnotherAdmin, assertWithinOwnAccess, effectivePermissions, personPermissions } from '../services/roles.ts';
import { passwordField } from './auth.ts';
import { describeAudit } from '../services/audit-text.ts';
import { signalAccess, signalSessions } from '../services/live.ts';

// ---------- Users ----------
export const usersRouter = Router();
usersRouter.use(requirePermission('users.view'));

const select = { id: true, name: true, email: true, isActive: true, bulkMessaging: true, mustChangePassword: true, lastLoginAt: true, createdAt: true, role: { select: { id: true, name: true, key: true, permissions: { select: { permission: true } } } }, _count: { select: { assignedTickets: true } } } as const;
/** `bulkMessaging` is the person's own permission; `role.bulkMessaging` says whether their role gives it as well. */
const shown = <U extends { role: { id: string; name: string; key: string | null; permissions: { permission: string }[] } }>({ role: { permissions, ...role }, ...u }: U) =>
  ({ ...u, role: { ...role, bulkMessaging: effectivePermissions({ key: role.key, permissions }).includes('messages.bulk') } });
const uniqueEmail = async <T>(fn: () => Promise<T>) => { try { return await fn(); } catch (e) { if (isUniqueViolation(e)) throw conflict('Someone already uses this email address.', 'DUPLICATE_EMAIL'); throw e; } };

async function loadRole(tx: Tx, auth: Auth, roleId: string) {
  const role = await tx.role.findUnique({ where: { id: roleId }, include: { permissions: true } });
  if (!role) throw badRequest('Choose a valid role.');
  assertWithinOwnAccess(auth, effectivePermissions(role), 'You cannot assign a role with more access than your own.');
  return role;
}
/** People with more access than you are off limits: you could otherwise reset their password and become them. */
async function loadTarget(tx: Tx, auth: Auth, id: string) {
  const user = await tx.user.findUnique({ where: { id }, include: { role: { include: { permissions: true } } } });
  if (!user) throw notFound('User');
  assertWithinOwnAccess(auth, personPermissions(user), 'You cannot change someone who has more access than you.');
  return user;
}

usersRouter.get('/', async (req, res) => {
  const q = parse(z.object({ q: text(200).optional() }), req.query);
  const contains = q.q ? { contains: q.q, mode: 'insensitive' as const } : undefined;
  res.json((await prisma.user.findMany({ where: contains ? { OR: [{ name: contains }, { email: contains }] } : {}, orderBy: [{ isActive: 'desc' }, { name: 'asc' }], select })).map(shown));
});

usersRouter.post('/', requirePermission('users.create'), async (req, res) => {
  const body = parse(z.object({ name: required(120, 'Name'), email: emailField, roleId: idField, password: passwordField }), req.body);
  const passwordHash = await hashPassword(body.password);
  const u = await uniqueEmail(() => transaction(async (tx) => {
    const role = await loadRole(tx, req.auth, body.roleId);
    const x = await tx.user.create({ data: { name: body.name, email: body.email, roleId: role.id, passwordHash, mustChangePassword: true } });
    await audit(tx, actorOf(req.auth), 'user.create', 'User', x, { role: role.name });
    return x;
  }));
  res.status(201).json({ id: u.id });
});

usersRouter.patch('/:id', requirePermission('users.manage'), async (req, res) => {
  const body = parse(z.object({ name: required(120, 'Name'), email: emailField, roleId: idField, isActive: z.boolean() }).partial(), req.body);
  const id = param(req, 'id');
  await uniqueEmail(() => transaction(async (tx) => {
    const before = await loadTarget(tx, req.auth, id);
    const role = body.roleId && body.roleId !== before.roleId ? await loadRole(tx, req.auth, body.roleId) : null;
    if (id === req.auth.userId && (body.isActive === false || role)) throw badRequest('You cannot deactivate yourself or change your own role.');
    const losesAdmin = before.role.key === ADMIN_ROLE_KEY && before.isActive && (body.isActive === false || (role && role.key !== ADMIN_ROLE_KEY));
    if (losesAdmin) await assertAnotherAdmin(tx, id);
    const after = await tx.user.update({ where: { id }, data: { ...body, ...(body.isActive && { failedLogins: 0, lockedUntil: null }) } });
    if (body.isActive === false) { await tx.session.deleteMany({ where: { userId: id } }); await signalSessions(tx, [id]); }
    const changes = diff(before, { name: body.name, email: body.email, isActive: body.isActive });
    if (role) { changes.role = { from: before.role.name, to: role.name }; await signalAccess(tx, [id]); }
    if (Object.keys(changes).length) await audit(tx, actorOf(req.auth), body.isActive === false ? 'user.deactivate' : body.isActive && !before.isActive ? 'user.activate' : 'user.update', 'User', after, changes);
  }));
  res.json({ ok: true });
});

usersRouter.post('/:id/reset-password', requirePermission('users.manage'), async (req, res) => {
  const { password } = parse(z.object({ password: passwordField }), req.body);
  const id = param(req, 'id');
  if (id === req.auth.userId) throw badRequest('Use "Change password" in your account instead.');
  const passwordHash = await hashPassword(password);
  await transaction(async (tx) => {
    const u = await loadTarget(tx, req.auth, id);
    await tx.user.update({ where: { id }, data: { passwordHash, mustChangePassword: true, failedLogins: 0, lockedUntil: null } });
    await tx.session.deleteMany({ where: { userId: id } });
    await signalSessions(tx, [id]);
    await audit(tx, actorOf(req.auth), 'user.reset_password', 'User', { id, name: u.name });
  });
  res.json({ ok: true });
});

/**
 * Lets one person create message groups and message many people at once, or takes that away. Admin only. A role can give
 * the same (messages.bulk); this changes only the person's own.
 */
usersRouter.put('/:id/bulk-messaging', requirePermission('roles.manage'), async (req, res) => {
  const { allowed } = parse(z.object({ allowed: z.boolean() }), req.body);
  const id = param(req, 'id');
  await transaction(async (tx) => {
    const u = await loadTarget(tx, req.auth, id);
    if (u.role.key === ADMIN_ROLE_KEY) throw conflict('Admins can always send bulk messages.');
    if (u.bulkMessaging === allowed) return;
    await tx.user.update({ where: { id }, data: { bulkMessaging: allowed } });
    await signalAccess(tx, [id]);
    await audit(tx, actorOf(req.auth), 'user.bulk_messaging', 'User', u, { bulkMessaging: { from: u.bulkMessaging, to: allowed } });
  });
  res.json({ ok: true });
});

usersRouter.get('/:id', async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: param(req, 'id') }, select });
  if (!u) throw notFound('User');
  // The rule loadTarget applies to a change, so the page offers only what will be accepted.
  res.json({ ...shown(u), editable: can(req.auth, 'users.manage') && personPermissions(u).every((p) => can(req.auth, p)) });
});

usersRouter.get('/:id/activity', async (req, res) => {
  const q = parse(z.object(pageFields), req.query);
  const where = { AND: [auditScope(req.auth), { actorId: param(req, 'id') }] };
  const [items, total] = await Promise.all([prisma.auditLog.findMany({ where, ...paging(q), orderBy: { createdAt: 'desc' }, select: { id: true, action: true, entityType: true, entityName: true, actorName: true, details: true, createdAt: true } }), prisma.auditLog.count({ where })]);
  // Details only to name what happened (e.g. who a lead was assigned to): the stored fields are not sent.
  res.json(paged((await describeAudit(items)).map(({ details: _, people: __, ...x }) => x), total, q));
});

// ---------- Roles ----------
export const rolesRouter = Router();

rolesRouter.get('/', async (req, res) => {
  if (!can(req.auth, 'roles.manage') && !can(req.auth, 'users.view')) throw forbidden();
  const roles = await prisma.role.findMany({ orderBy: [{ isSystem: 'desc' }, { name: 'asc' }], include: { permissions: true, _count: { select: { users: true } } } });
  res.json(roles.map(({ permissions, ...r }) => {
    const perms = effectivePermissions({ key: r.key, permissions });
    // Stored but without effect (the feature is gone, or only Admin may have it): kept, and shown to whoever edits the role.
    const kept = r.key === ADMIN_ROLE_KEY ? [] : permissions.map((x) => x.permission).filter((k) => !(perms as string[]).includes(k));
    return { ...r, permissions: perms, kept, assignable: perms.every((p) => req.auth.permissions.has(p)) };
  }));
});

/** Every permission there is, for the role editor, with the new ones marked. */
rolesRouter.get('/permissions', requirePermission('roles.manage'), async (_req, res) => { res.json(await permissionList()); });
rolesRouter.post('/permissions/review', requirePermission('roles.manage'), async (req, res) => {
  const { keys } = parse(z.object({ keys: z.array(z.string().max(100)).min(1).max(1000) }), req.body);
  await transaction((tx) => reviewPermissions(tx, req.auth, keys));
  res.json({ ok: true });
});

const roleSchema = z.object({ name: required(60, 'Role name'), description: text(300), type: z.enum(ROLE_TYPES).optional(), permissions: z.array(z.string()).max(ALL_PERMISSIONS.length).refine((l) => l.every(isPermission), 'Unknown permission').transform((l) => withRequired(l as Permission[])) });
const uniqueRole = async <T>(fn: () => Promise<T>) => { try { return await fn(); } catch (e) { if (isUniqueViolation(e)) throw conflict('A role with this name already exists.'); throw e; } };

/** A Developer or Sales role may only hold the permissions of its type; anything else is refused by name. */
function assertFitsType(type: RoleType, perms: Permission[]) {
  const extra = perms.filter((p) => !allowedForRoleType(type, p));
  if (extra.length) {
    const names = extra.map(permissionLabel);
    throw badRequest(`A ${ROLE_TYPE_LABEL[type]} role cannot have: ${names.join(', ')}.`, { permissions: `Not allowed for a ${ROLE_TYPE_LABEL[type]} role: ${names.join(', ')}` });
  }
}

rolesRouter.post('/', requirePermission('roles.manage'), async (req, res) => {
  const body = parse(roleSchema, req.body);
  const type = body.type ?? 'GENERAL';
  assertWithinOwnAccess(req.auth, body.permissions);
  assertFitsType(type, body.permissions);
  const r = await uniqueRole(() => transaction(async (tx) => {
    const x = await tx.role.create({ data: { name: body.name, description: body.description, type, permissions: { create: body.permissions.map((permission) => ({ permission })) } } });
    await audit(tx, actorOf(req.auth), 'role.create', 'Role', x, { type: ROLE_TYPE_LABEL[type], permissions: body.permissions });
    return x;
  }));
  res.status(201).json({ id: r.id });
});

rolesRouter.patch('/:id', requirePermission('roles.manage'), async (req, res) => {
  // `seen` is the updatedAt the editor was opened with, so nobody undoes another Admin's change without seeing it.
  const body = parse(roleSchema.partial().extend({ seen: z.iso.datetime().transform((s) => new Date(s)).optional() }), req.body);
  const id = param(req, 'id');
  await uniqueRole(() => transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Role" WHERE "id" = ${id} FOR UPDATE`; // one change at a time
    const role = await tx.role.findUnique({ where: { id }, include: { permissions: true } });
    if (!role) throw notFound('Role');
    if (role.key === ADMIN_ROLE_KEY) throw conflict('The Admin role always has full access and cannot be changed.');
    if (body.seen && body.seen.getTime() !== role.updatedAt.getTime()) throw conflict('This role has been changed since you opened it. Close this and open it again to see the current permissions.', 'ROLE_CHANGED');
    const was = effectivePermissions(role);
    assertWithinOwnAccess(req.auth, was, 'You cannot change a role with more access than your own.');
    const retyped = body.type !== undefined && body.type !== role.type;
    if (role.id === req.auth.roleId && (body.permissions || retyped)) throw badRequest('You cannot change the permissions of your own role.');
    if (retyped && role.isSystem) throw badRequest('Built-in roles keep their type.');
    const type = body.type ?? role.type;
    assertFitsType(type, body.permissions ?? was);
    if (body.permissions) {
      assertWithinOwnAccess(req.auth, body.permissions);
      // Only what was taken away goes, by name: stored permissions this version does not know stay as they are.
      const next = body.permissions, held = new Set(role.permissions.map((x) => x.permission));
      await tx.rolePermission.deleteMany({ where: { roleId: role.id, permission: { in: was.filter((p) => !next.includes(p)) } } });
      await tx.rolePermission.createMany({ data: next.filter((p) => !held.has(p)).map((permission) => ({ roleId: role.id, permission })) });
    }
    await tx.role.update({ where: { id: role.id }, data: { name: role.isSystem ? undefined : body.name, description: body.description, type } });
    const changes: Record<string, unknown> = body.permissions ? { added: body.permissions.filter((p) => !was.includes(p)), removed: was.filter((p) => !body.permissions!.includes(p)) } : {};
    if (retyped) changes.type = { from: ROLE_TYPE_LABEL[role.type], to: ROLE_TYPE_LABEL[type] };
    await audit(tx, actorOf(req.auth), 'role.update', 'Role', { id: role.id, name: body.name ?? role.name }, Object.keys(changes).length ? changes : undefined);
    if (body.permissions || retyped || body.name) await signalAccess(tx, (await tx.user.findMany({ where: { roleId: role.id, isActive: true }, select: { id: true } })).map((u) => u.id));
  }));
  res.json({ ok: true });
});

rolesRouter.delete('/:id', requirePermission('roles.manage'), async (req, res) => {
  const id = param(req, 'id');
  const removed = await transaction(async (tx) => {
    // Locked first: anyone being given this role meanwhile waits, then is either counted below or refused by the database.
    await tx.$queryRaw`SELECT "id" FROM "Role" WHERE "id" = ${id} FOR UPDATE`;
    const role = await tx.role.findUnique({ where: { id }, include: { permissions: true } });
    if (!role) throw notFound('Role');
    if (role.isSystem || role.key) throw conflict('Built-in roles cannot be deleted.', 'SYSTEM_ROLE');
    assertWithinOwnAccess(req.auth, effectivePermissions(role), 'You cannot delete a role with more access than your own.');
    // Deactivated people keep their role too, so they count: nobody is ever left without one.
    const [people, inactive] = await Promise.all([tx.user.count({ where: { roleId: id } }), tx.user.count({ where: { roleId: id, isActive: false } })]);
    if (people) {
      const who = `${people} ${people === 1 ? 'person has' : 'people have'} this role${inactive ? ` (${inactive} deactivated)` : ''}`;
      throw new AppError(409, 'ROLE_IN_USE', `${who}. Move them to another role on the Team page first.`, { people, inactive });
    }
    // Only this role's own permission rows go; the permissions themselves are shared names, not records.
    const { count } = await tx.rolePermission.deleteMany({ where: { roleId: id } });
    await tx.role.delete({ where: { id } });
    await audit(tx, actorOf(req.auth), 'role.delete', 'Role', { id, name: role.name }, {
      type: ROLE_TYPE_LABEL[role.type], description: role.description, permissions: role.permissions.map((p) => p.permission).sort(), permissionLinksRemoved: count,
    });
    return role.name;
  });
  res.json({ ok: true, name: removed });
});
