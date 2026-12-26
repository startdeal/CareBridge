import type { Permission, RoleType } from '@sscc/shared';
import { forbidden } from '../lib/errors.ts';

export interface Auth {
  sessionId: string;
  userId: string;
  name: string;
  email: string;
  roleId: string;
  roleKey: string | null;
  roleName: string;
  /** The role's type, which picks the dashboard. Always GENERAL for the Admin role. */
  roleType: RoleType;
  mustChangePassword: boolean;
  permissions: Set<Permission>;
  ip?: string;
}
/** Who performed an action. Recorded in timelines and the audit log. */
export interface Actor { type: 'USER' | 'CUSTOMER' | 'SYSTEM'; id: string | null; name: string; ip?: string }

export const actorOf = (a: Auth): Actor => ({ type: 'USER', id: a.userId, name: a.name, ip: a.ip });
export const can = (a: Pick<Auth, 'permissions'>, p: Permission) => a.permissions.has(p);
export function need(a: Auth, ...perms: Permission[]) { for (const p of perms) if (!can(a, p)) throw forbidden(); }

declare global { namespace Express { interface Request { auth: Auth } } }
