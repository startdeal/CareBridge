import { conflict } from '../lib/errors.ts';
import { isUniqueViolation, type Prisma, type Tx } from '../lib/prisma.ts';
import type { Actor } from './context.ts';
import { addActivity, audit, diff } from './records.ts';

export const ACCOUNT_ID_TAKEN = 'Another customer already uses this SocialSell account ID.';

export async function createCustomer(tx: Tx, actor: Actor, data: Prisma.CustomerUncheckedCreateInput) {
  const c = await tx.customer.create({ data: { ...data, createdById: actor.type === 'USER' ? actor.id : null } });
  await addActivity(tx, actor, { customerId: c.id, type: 'CUSTOMER_CREATED', summary: c.source === 'SOCIALSELL' ? 'Customer added from SocialSell' : 'Customer created' });
  await audit(tx, actor, 'customer.create', 'Customer', { id: c.id, name: c.name });
  return c;
}

export async function updateCustomer(tx: Tx, actor: Actor, id: string, data: Prisma.CustomerUncheckedUpdateInput) {
  const before = await tx.customer.findUniqueOrThrow({ where: { id } });
  const changes = diff(before, data as Record<string, unknown>);
  if (!Object.keys(changes).length) return before;
  const after = await tx.customer.update({ where: { id }, data });
  const statusChanged = 'status' in changes;
  await addActivity(tx, actor, {
    customerId: id, type: statusChanged ? 'CUSTOMER_STATUS' : 'CUSTOMER_UPDATED',
    summary: statusChanged ? (after.status === 'ACTIVE' ? 'Customer activated' : 'Customer deactivated') : 'Customer details updated',
  });
  await audit(tx, actor, statusChanged ? `customer.${after.status === 'ACTIVE' ? 'activate' : 'deactivate'}` : 'customer.update', 'Customer', { id, name: after.name }, changes);
  return after;
}

/** Turns the database's duplicate error on the SocialSell account ID into a clear message. */
export async function guardAccountId<T>(fn: () => Promise<T>) {
  try { return await fn(); } catch (e) { if (isUniqueViolation(e)) throw conflict(ACCOUNT_ID_TAKEN, 'DUPLICATE_ACCOUNT_ID'); throw e; }
}
