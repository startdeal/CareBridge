import { ADMIN_ONLY_PERMISSIONS, ADMIN_ROLE_KEY, ALL_PERMISSIONS, isPermission, type Permission } from '@sscc/shared';
import { conflict, forbidden } from '../lib/errors.ts';
import type { Tx } from '../lib/prisma.ts';
import type { Auth } from './context.ts';

/**
 * The built-in Admin role always holds every permission, including ones added in later versions. Any other role never
 * holds an Admin-only one, even if an older version stored it, so every check in the API refuses it.
 */
export const effectivePermissions = (role: { key: string | null; permissions: { permission: string }[] }): Permission[] =>
  role.key === ADMIN_ROLE_KEY ? ALL_PERMISSIONS : role.permissions.map((x) => x.permission).filter(isPermission).filter((p) => !ADMIN_ONLY_PERMISSIONS.includes(p));

/**
 * What a person may do: their role's permissions, and groups and bulk messages when Admin allowed those for them. Either
 * one is enough and neither can take away the other: the person's own stays when their role changes, and the role's stays
 * when their own is taken away.
 */
export const personPermissions = (u: { bulkMessaging: boolean; role: Parameters<typeof effectivePermissions>[0] }): Permission[] =>
  [...new Set([...effectivePermissions(u.role), ...(u.bulkMessaging ? ['messages.bulk' as const] : [])])];

/** Nobody may hand out, or take control of, more access than they have themselves. */
export function assertWithinOwnAccess(auth: Auth, perms: Permission[], message = 'You cannot grant permissions you do not have yourself.') {
  if (perms.some((p) => !auth.permissions.has(p))) throw forbidden(message);
}

/** Serialises admin changes, then refuses the one that would leave no active administrator. */
export async function assertAnotherAdmin(tx: Tx, excludingUserId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Role" WHERE "key" = ${ADMIN_ROLE_KEY} FOR UPDATE`;
  const others = await tx.user.count({ where: { isActive: true, role: { key: ADMIN_ROLE_KEY }, id: { not: excludingUserId } } });
  if (others === 0) throw conflict('This is the last active administrator. Make someone else an administrator first.', 'LAST_ADMIN');
}

/** Active users holding all of the given permissions. */
export const usersWith = (tx: Tx, ...perms: Permission[]) =>
  tx.user.findMany({
    where: { isActive: true, OR: [{ role: { key: ADMIN_ROLE_KEY } }, { role: { AND: perms.map((permission) => ({ permissions: { some: { permission } } })) } }] },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });
