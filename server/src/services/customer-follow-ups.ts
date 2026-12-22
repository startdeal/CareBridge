// What a sales person plans for a customer after the sale: onboarding, renewals, satisfaction checks. Each is done
// once, with what came of it, and shows on the customer's timeline (without the notes, which are the team's own).
import { FOLLOW_UP_KIND_LABEL, type FollowUpKind } from '@sscc/shared';
import { conflict, notFound } from '../lib/errors.ts';
import { prisma, transaction, type Tx } from '../lib/prisma.ts';
import type { Actor } from './context.ts';
import { addActivity, audit, diff, notify } from './records.ts';
import { usersWith } from './roles.ts';

const label = (k: FollowUpKind) => FOLLOW_UP_KIND_LABEL[k];
const record = async (tx: Tx, actor: Actor, customerId: string, what: string, details: Record<string, unknown>) => {
  await addActivity(tx, actor, { customerId, type: 'CUSTOMER_FOLLOW_UP', summary: what });
  const { name } = await tx.customer.findUniqueOrThrow({ where: { id: customerId }, select: { name: true } });
  await audit(tx, actor, 'customer.follow_up', 'Customer', { id: customerId, name }, details);
};

export const planFollowUp = (actor: Actor, customerId: string, i: { kind: FollowUpKind; dueAt: Date; note: string }) => transaction(async (tx) => {
  const f = await tx.customerFollowUp.create({ data: { ...i, customerId, createdById: actor.id, createdBy: actor.name } });
  await record(tx, actor, customerId, `${label(i.kind)} planned`, { kind: i.kind, dueAt: i.dueAt });
  return f;
});

/** Reschedules it, changes its note, or completes it. A completed one is kept as it is. */
export const changeFollowUp = (actor: Actor, customerId: string, id: string, p: { dueAt?: Date; note?: string; done?: boolean; outcome?: string }) => transaction(async (tx) => {
  await tx.$queryRaw`SELECT "id" FROM "CustomerFollowUp" WHERE "id" = ${id} FOR UPDATE`;
  const before = await tx.customerFollowUp.findFirst({ where: { id, customerId } });
  if (!before) throw notFound('Follow-up');
  if (before.completedAt) throw conflict('This follow-up is already completed.', 'FOLLOW_UP_DONE');
  if (p.done) {
    await tx.customerFollowUp.update({ where: { id }, data: { completedAt: new Date(), completedBy: actor.name, outcome: p.outcome ?? '' } });
    return void (await record(tx, actor, customerId, `${label(before.kind)} completed`, { kind: before.kind, completed: true }));
  }
  const data = { ...(p.note !== undefined && { note: p.note }), ...(p.dueAt && { dueAt: p.dueAt }) };
  const changes = diff(before, data);
  if (!Object.keys(changes).length) return;
  // A new date means a new reminder.
  await tx.customerFollowUp.update({ where: { id }, data: { ...data, ...('dueAt' in changes && { remindedAt: null }) } });
  if ('dueAt' in changes) await record(tx, actor, customerId, `${label(before.kind)} rescheduled`, { kind: before.kind, dueAt: changes.dueAt });
});

/** Reminds the account manager (or whoever planned it) once when a follow-up is due. Safe from several workers at once. */
export async function sendDueCustomerFollowUps(now = new Date()) {
  const able = new Set((await usersWith(prisma, 'customers.view', 'leads.edit')).map((u) => u.id));
  if (!able.size) return 0;
  // Only those someone can be told about: the rest wait without holding up later ones.
  const ids = [...able];
  const due = await prisma.customerFollowUp.findMany({ where: { dueAt: { lte: now }, completedAt: null, remindedAt: null, OR: [{ customer: { accountManagerId: { in: ids } } }, { createdById: { in: ids } }] }, orderBy: { dueAt: 'asc' }, take: 200, include: { customer: { select: { name: true, accountManagerId: true } } } });
  if (!due.length) return 0;
  let sent = 0;
  for (const f of due) {
    const who = [f.customer.accountManagerId, f.createdById].find((id) => id && able.has(id));
    if (!who) continue; // nobody to tell yet; it is tried again once there is
    await transaction(async (tx) => {
      const claimed = await tx.customerFollowUp.updateMany({ where: { id: f.id, completedAt: null, remindedAt: null, dueAt: { lte: now } }, data: { remindedAt: now } });
      if (!claimed.count) return;
      await notify(tx, { type: 'SYSTEM', id: null, name: 'CareBridge' }, [who], { type: 'CUSTOMER_FOLLOW_UP_DUE', title: `${label(f.kind)} due: ${f.customer.name}`, body: f.note, customerId: f.customerId });
      sent++;
    });
  }
  return sent;
}
