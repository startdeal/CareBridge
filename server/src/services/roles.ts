import { ADMIN_ONLY_PERMISSIONS, ADMIN_ROLE_KEY, ALL_PERMISSIONS, PERMISSION_REQUIRES, isPermission, type Permission } from '@sscc/shared';
import { conflict, forbidden } from '../lib/errors.ts';
import type { Tx } from '../lib/prisma.ts';
import type { Auth } from './context.ts';

/**
 * The built-in Admin role always holds every permission, including ones added in later versions. Any other role never
 * holds an Admin-only one, even if an older version stored it, so every check in the API refuses it.
 */
export const effectivePermissions = (role: { key: string | null; permissions: { permission: string }[] }): Permission[] =>
  role.key === ADMIN_ROLE_KEY ? ALL_PERMISSIONS : role.permissions.map((x) => x.permission).filter(isPermission).filter((p) => !ADMIN_ONLY_PERMISSIONS.includes(p));

export function withRequired(perms: Permission[]): Permission[] {
  const out = new Set(perms);
  for (const p of perms) { const r = PERMISSION_REQUIRES[p]; if (r) out.add(r); }
  return [...out];
}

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
