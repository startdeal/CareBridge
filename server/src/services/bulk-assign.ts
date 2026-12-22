// Bulk assignment. An Admin assigns any tickets, to a person or a role. A Developer who may assign tickets hands their
// own tickets to another Developer, and nothing else. Nobody else may assign in bulk. Each ticket goes through assignTicket in its own transaction, so history, notifications,
// status rules and SocialSell updates are exactly those of a single assignment, and one ticket that cannot be assigned
// (finished, deleted) does not stop the others.
import { ADMIN_ROLE_KEY, OPEN_STATUSES } from '@sscc/shared';
import { AppError, badRequest, forbidden, notFound } from '../lib/errors.ts';
import { prisma, transaction, type Prisma } from '../lib/prisma.ts';
import { ticketAccess } from './access.ts';
import { actorOf, can, type Actor, type Auth } from './context.ts';
import { usersWith } from './roles.ts';
import { assignTicket } from './tickets.ts';
import { signalNotifications } from './live.ts';

export const BULK_ASSIGN_MAX = 100;

/** Whose tickets the person may bulk-assign: anyone's (Admin) or their own (Developer). Checked by the API on every call; hiding the controls is not enough. */
export function bulkAssignReach(auth: Auth): 'any' | 'own' {
  if (auth.roleKey === ADMIN_ROLE_KEY) return 'any';
  if (auth.roleType === 'DEVELOPER' && can(auth, 'tickets.assign')) return 'own';
  throw forbidden('Only an Admin, or a Developer with their own tickets, can assign tickets in bulk.');
}

/** The people this person can give tickets to, with their role: for a Developer, the other Developers. */
async function assignable(auth: Auth, reach: 'any' | 'own') {
  const ids = (await usersWith(prisma, 'tickets.view')).map((u) => u.id);
  const developers: Prisma.UserWhereInput = { id: { not: auth.userId }, role: { type: 'DEVELOPER', OR: [{ key: null }, { key: { not: ADMIN_ROLE_KEY } }] } };
  return prisma.user.findMany({ where: { AND: [{ id: { in: ids } }, reach === 'own' ? developers : {}] }, select: { id: true, name: true, role: { select: { id: true, name: true } } }, orderBy: { name: 'asc' } });
}

/** The choices for the dialog. Only an Admin can share tickets among a role, so a Developer gets no roles. */
export async function bulkAssignOptions(auth: Auth) {
  const reach = bulkAssignReach(auth); // refused before any query starts
  const [people, roles] = await Promise.all([assignable(auth, reach), reach === 'any' ? prisma.role.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }) : []]);
  return {
    people: people.map((p) => ({ id: p.id, name: p.name, role: p.role.name })),
    roles: roles.map((r) => ({ ...r, people: people.filter((p) => p.role.id === r.id).length })),
    max: BULK_ASSIGN_MAX,
  };
}

export type BulkTarget = { userId: string } | { roleId: string };
export interface BulkResult { ticketId: string; number: string | null; outcome: 'assigned' | 'unchanged' | 'failed'; assignee?: string; assigneeId?: string; error?: string }

export async function bulkAssign(auth: Auth, ticketIds: string[], target: BulkTarget) {
  const reach = bulkAssignReach(auth), own = reach === 'own';
  if (own && 'roleId' in target) throw forbidden('Choose a Developer. Only an Admin can share tickets among a role.');
  const people = await assignable(auth, reach);
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  let members: string[];
  if ('userId' in target) {
    if (!nameOf.has(target.userId)) throw badRequest(own ? 'Choose another Developer. They must be active and able to open tickets.' : 'That person cannot be assigned tickets. They may be inactive or lack ticket access.');
    members = [target.userId];
  } else {
    if (!(await prisma.role.findUnique({ where: { id: target.roleId }, select: { id: true } }))) throw notFound('Role');
    members = people.filter((p) => p.role.id === target.roleId).map((p) => p.id);
    if (!members.length) throw badRequest('Nobody in this role can be assigned tickets. They may be inactive or lack ticket access.');
  }
  // Within a role, each ticket goes to whoever has the fewest open tickets at that moment.
  const load = new Map(members.map((id) => [id, 0]));
  for (const g of await prisma.ticket.groupBy({ by: ['assigneeId'], where: { assigneeId: { in: members }, deletedAt: null, status: { in: [...OPEN_STATUSES] } }, _count: true })) load.set(g.assigneeId!, g._count);
  const lightest = () => members.reduce((a, b) => (load.get(b)! < load.get(a)! || (load.get(b) === load.get(a) && nameOf.get(b)! < nameOf.get(a)!) ? b : a));

  const found = await prisma.ticket.findMany({ where: { AND: [ticketAccess(auth), { id: { in: ticketIds } }] }, select: { id: true, number: true, assigneeId: true }, orderBy: { number: 'asc' } });
  const results: BulkResult[] = ticketIds.filter((id) => !found.some((t) => t.id === id)).map((ticketId) => ({ ticketId, number: null, outcome: 'failed', error: 'Ticket not found.' }));
  const actor = actorOf(auth);
  for (const t of found) {
    // A ticket already with someone in the chosen role stays with them.
    const to = t.assigneeId && members.includes(t.assigneeId) ? t.assigneeId : lightest();
    if (t.assigneeId === to) { results.push({ ticketId: t.id, number: t.number, outcome: 'unchanged', assignee: nameOf.get(to)! }); continue; }
    try {
      await transaction((tx) => assignTicket(tx, actor, t.id, to, { notifyAssignee: false, ...(own && { from: auth.userId }) }));
      load.set(to, load.get(to)! + 1);
      results.push({ ticketId: t.id, number: t.number, outcome: 'assigned', assignee: nameOf.get(to)!, assigneeId: to });
    } catch (e) {
      if (!(e instanceof AppError)) console.error(`[bulk-assign] ${t.number}:`, e);
      results.push({ ticketId: t.id, number: t.number, outcome: 'failed', error: e instanceof AppError ? e.message : 'Could not be assigned. Try again.' });
    }
  }
  await notifyAssignees(actor, results);
  const count = (o: BulkResult['outcome']) => results.filter((r) => r.outcome === o).length;
  return { assigned: count('assigned'), unchanged: count('unchanged'), failed: count('failed'), results };
}

/**
 * One notification per person for the whole bulk assignment, e.g. "6 new tickets have been assigned to you by Ada".
 * Like any assignment, nobody is told about tickets they assigned to themselves, and inactive people are not told.
 * A single ticket links to that ticket; several link to the person's own open tickets.
 */
async function notifyAssignees(actor: Actor, results: BulkResult[]) {
  const byPerson = new Map<string, BulkResult[]>();
  for (const r of results) if (r.outcome === 'assigned' && r.assigneeId && r.assigneeId !== actor.id) byPerson.set(r.assigneeId, [...(byPerson.get(r.assigneeId) ?? []), r]);
  if (!byPerson.size) return;
  const active = new Set((await prisma.user.findMany({ where: { id: { in: [...byPerson.keys()] }, isActive: true }, select: { id: true } })).map((u) => u.id));
  const numbers = (l: BulkResult[]) => { const n = l.map((r) => r.number!); return n.length > 10 ? `${n.slice(0, 10).join(', ')} and ${n.length - 10} more` : n.join(', '); };
  const told = [...byPerson].filter(([id]) => active.has(id));
  await prisma.notification.createMany({
    data: told.map(([userId, l]) => ({
      userId,
      type: 'TICKETS_BULK_ASSIGNED',
      title: l.length === 1 ? `1 new ticket has been assigned to you by ${actor.name}` : `${l.length} new tickets have been assigned to you by ${actor.name}`,
      body: numbers(l),
      ticketId: l.length === 1 ? l[0]!.ticketId : null,
    })),
  });
  await signalNotifications(prisma, told.map(([id]) => id));
}
