// Keeps the Permission table in step with the registry in shared/src/permissions.ts. The registry decides what each
// permission does and who may hold it; the table remembers which ones are new to Admins and which have gone. This never
// deletes anything and never touches RolePermission: no role gains or loses a permission here.
import { PERMISSIONS, permissionProblems, type PermissionDef } from '@sscc/shared';
import { prisma, transaction, type Tx } from '../lib/prisma.ts';
import { actorOf, type Actor, type Auth } from './context.ts';
import { audit } from './records.ts';

const SYSTEM: Actor = { type: 'SYSTEM', id: null, name: 'CareBridge' };
const FIELDS = ['module', 'feature', 'action', 'label', 'description', 'adminOnly'] as const;
const stored = (d: PermissionDef) => ({ module: d.module, feature: d.feature, action: d.action as string, label: d.label, description: d.description, adminOnly: d.adminOnly });

export interface SyncResult { added: string[]; retired: string[]; returned: string[]; updated: string[] }

/**
 * Adds permissions the table lacks, updates changed names and descriptions, and marks ones no longer declared as
 * retired. Runs when the server starts; safe to run any number of times, and in several processes at once. The first
 * run on an empty table is the starting point, so nothing is marked new then.
 */
export async function syncPermissions(declared: readonly PermissionDef[] = PERMISSIONS, now = new Date()): Promise<SyncResult> {
  const problems = permissionProblems(declared);
  if (problems.length) throw new Error(`The permission registry has mistakes: ${problems.join('; ')}`);
  return transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('permissions:sync'))`;
    const rows = new Map((await tx.permission.findMany()).map((r) => [r.key, r]));
    const first = rows.size === 0, keys = new Set(declared.map((d) => d.key));
    const missing = declared.filter((d) => !rows.has(d.key));
    const returned = declared.filter((d) => rows.get(d.key)?.retiredAt);
    const updated = declared.filter((d) => { const r = rows.get(d.key); return r && FIELDS.some((f) => r[f] !== stored(d)[f]); });
    const retired = [...rows.values()].filter((r) => !r.retiredAt && !keys.has(r.key));
    if (missing.length) await tx.permission.createMany({ data: missing.map((d) => ({ key: d.key, ...stored(d), addedAt: now, reviewedAt: first ? now : null })) });
    for (const d of updated) await tx.permission.update({ where: { key: d.key }, data: stored(d) });
    // Back again: roles that kept it hold it once more, so Admin is shown it like a new one.
    if (returned.length) await tx.permission.updateMany({ where: { key: { in: returned.map((d) => d.key) } }, data: { retiredAt: null, reviewedAt: null } });
    if (retired.length) await tx.permission.updateMany({ where: { key: { in: retired.map((r) => r.key) } }, data: { retiredAt: now } });
    const result = { added: missing.map((d) => d.key), retired: retired.map((r) => r.key), returned: returned.map((d) => d.key), updated: updated.map((d) => d.key) };
    const noted = Object.fromEntries((['added', 'returned', 'retired'] as const).filter((k) => result[k].length).map((k) => [k, result[k]]));
    if (!first && Object.keys(noted).length) await audit(tx, SYSTEM, 'permission.sync', 'Role', { name: 'permission list' }, noted);
    return result;
  });
}

/** Every permission in the app's order, whether it is new to Admins, and the ones that have gone but roles may still hold. */
export async function permissionList() {
  let rows = await prisma.permission.findMany();
  const has = (k: string) => rows.some((r) => r.key === k && !r.retiredAt);
  if (!PERMISSIONS.every((d) => has(d.key))) { await syncPermissions(); rows = await prisma.permission.findMany(); } // the start-up run failed
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return {
    permissions: PERMISSIONS.map((d) => ({ ...d, isNew: !byKey.get(d.key)?.reviewedAt, addedAt: byKey.get(d.key)?.addedAt ?? null })),
    retired: rows.filter((r) => !PERMISSIONS.some((d) => d.key === r.key)).map((r) => ({ key: r.key, module: r.module, label: r.label, retiredAt: r.retiredAt })),
  };
}

/** Takes the New mark off these permissions, for every Admin. It changes no role. */
export async function reviewPermissions(tx: Tx, a: Auth, keys: string[], now = new Date()) {
  const fresh = await tx.permission.findMany({ where: { key: { in: keys }, reviewedAt: null }, select: { key: true } });
  if (!fresh.length) return;
  await tx.permission.updateMany({ where: { key: { in: fresh.map((x) => x.key) } }, data: { reviewedAt: now } });
  await audit(tx, actorOf(a), 'permission.review', 'Role', { name: 'permissions' }, { reviewed: fresh.map((x) => x.key) });
}
