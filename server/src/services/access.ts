// Row-level access. Every query for customers, tickets, proposals and files goes through these scopes.
import { Prisma, prisma, type Tx } from '../lib/prisma.ts';
import { notFound } from '../lib/errors.ts';
import { can, type Auth } from './context.ts';
import { effectivePermissions } from './roles.ts';

/** Tickets the person may open, including ones deleted in SocialSell. */
export const ticketAccess = (a: Pick<Auth, 'userId' | 'permissions'>): Prisma.TicketWhereInput =>
  can(a, 'tickets.view_all') ? {} : { OR: [{ assigneeId: a.userId }, { createdById: a.userId }, { customer: { accountManagerId: a.userId } }] };

/** Tickets in lists, counts and reports: those the person may open, less any deleted in SocialSell. */
export const ticketScope = (a: Auth): Prisma.TicketWhereInput => ({ AND: [ticketAccess(a), { deletedAt: null }] });

export const customerScope = (a: Auth): Prisma.CustomerWhereInput =>
  can(a, 'customers.view_all') ? {} : { OR: [{ accountManagerId: a.userId }, { createdById: a.userId }, { tickets: { some: { assigneeId: a.userId } } }] };

/**
 * Proposals the person may open. Without services.view (a Developer with tickets.propose), only the ones they made
 * themselves, while the ticket is assigned to them.
 */
export const proposalScope = (a: Auth): Prisma.ProposalWhereInput =>
  !can(a, 'services.view') ? { createdById: a.userId, ticket: { is: { assigneeId: a.userId } } }
  : can(a, 'customers.view_all') ? {} : { OR: [{ createdById: a.userId }, { customer: customerScope(a) }] };

/** Same rule as ticketScope, for hand-written SQL. Expects aliases t (Ticket) and c (Customer). */
export const ticketScopeSql = (a: Auth) =>
  can(a, 'tickets.view_all') ? Prisma.sql`t."deletedAt" IS NULL` : Prisma.sql`(t."deletedAt" IS NULL AND (t."assigneeId" = ${a.userId} OR t."createdById" = ${a.userId} OR c."accountManagerId" = ${a.userId}))`;

/** Which of these people may open the ticket as it is now, by the same rule as opening it. Only they are notified about it. */
export async function ticketReaders(tx: Tx, ticketId: string, userIds: (string | null | undefined)[]): Promise<string[]> {
  const ids = [...new Set(userIds.filter((x): x is string => !!x))], out: string[] = [];
  if (!ids.length) return out;
  const users = await tx.user.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true, role: { select: { key: true, permissions: { select: { permission: true } } } } } });
  for (const u of users) {
    const a = { userId: u.id, permissions: new Set(effectivePermissions(u.role)) };
    if (can(a, 'tickets.view') && (await tx.ticket.count({ where: { AND: [{ id: ticketId }, ticketAccess(a)] } }))) out.push(u.id);
  }
  return out;
}

/** Which of these customers the person can open, so nobody is offered a link that leads to "not found". */
export async function openableCustomers(a: Auth, ids: (string | null | undefined)[], db: Tx = prisma): Promise<Set<string>> {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length || !can(a, 'customers.view')) return new Set();
  return new Set((await db.customer.findMany({ where: { AND: [{ id: { in: list } }, customerScope(a)] }, select: { id: true } })).map((c) => c.id));
}

/** Timeline entries about estimates, fees and payments: for those who can see services. */
export const PRICING_ACTIVITY = ['TICKET_ESTIMATE', 'TICKET_FEE', 'PAYMENT_STARTED', 'PAYMENT_RECEIVED', 'PAYMENT_FAILED', 'PAYMENT_REFUNDED'];

/**
 * Timeline entries the person may see. Unrestricted access is expressed by leaving the condition out:
 * an empty relation filter such as { ticket: {} } inside OR matches nothing.
 */
/** Internal entries only for those who may read internal notes (of tickets, or of customers). */
export const internalScope = (a: Auth): Prisma.ActivityWhereInput => ({ OR: [
  { isInternal: false },
  ...(can(a, 'tickets.internal_notes') ? [{ isInternal: true, ticketId: { not: null } }] : []),
  ...(can(a, 'customers.internal_notes') ? [{ isInternal: true, ticketId: null }] : []),
] });

export const activityScope = (a: Auth): Prisma.ActivityWhereInput => ({
  AND: [
    !can(a, 'tickets.view') ? { ticketId: null } : can(a, 'tickets.view_all') ? {} : { OR: [{ ticketId: null }, { ticket: { is: ticketAccess(a) } }] },
    !can(a, 'services.view') ? { type: { notIn: PRICING_ACTIVITY }, ...(can(a, 'tickets.propose') ? { OR: [{ proposalId: null }, { proposal: { is: proposalScope(a) } }] } : { proposalId: null }) }
    : can(a, 'customers.view_all') ? {} : { OR: [{ proposalId: null }, { proposal: { is: proposalScope(a) } }] },
    internalScope(a),
  ],
});

/**
 * Audit entries the person may read. Those about someone's attendance or leave are for those who may see everyone's
 * (Admin), as on every other screen; the permission to view the audit log or the team does not open them.
 */
export const auditScope = (a: Auth): Prisma.AuditLogWhereInput =>
  can(a, 'attendance.view_all') ? {} : { entityType: { notIn: ['Attendance', 'EarlyCheckout', 'LeaveRequest'] } };

/** The activity feed across all customers and tickets the person can open. */
export function feedScope(a: Auth): Prisma.ActivityWhereInput {
  const reach: Prisma.ActivityWhereInput[] = [];
  if (can(a, 'customers.view')) reach.push(can(a, 'customers.view_all') ? { customerId: { not: '' } } : { customer: { is: customerScope(a) } });
  if (can(a, 'tickets.view')) reach.push(can(a, 'tickets.view_all') ? { ticketId: { not: null } } : { ticket: { is: ticketAccess(a) } });
  return { AND: [activityScope(a), reach.length ? { OR: reach } : { id: '' }] };
}

/** Out-of-scope records answer "not found", so their existence is not revealed. A deleted ticket still opens, read-only. */
export async function findTicketId(a: Auth, ref: string, db: Tx = prisma) {
  const t = await db.ticket.findFirst({ where: { AND: [{ OR: [{ id: ref }, { number: ref }] }, ticketAccess(a)] }, select: { id: true } });
  if (!t) throw notFound('Ticket');
  return t.id;
}
export async function findCustomerId(a: Auth, id: string, db: Tx = prisma) {
  const c = await db.customer.findFirst({ where: { AND: [{ id }, customerScope(a)] }, select: { id: true } });
  if (!c) throw notFound('Customer');
  return c.id;
}

/** Leads the person may open: their own and those they registered, or every lead with leads.view_all. */
export const leadScope = (a: Auth): Prisma.LeadWhereInput =>
  can(a, 'leads.view_all') ? {} : { OR: [{ ownerId: a.userId }, { createdById: a.userId }] };

export async function findLeadId(a: Auth, ref: string, db: Tx = prisma) {
  const l = await db.lead.findFirst({ where: { AND: [{ OR: [{ id: ref }, { number: ref }] }, leadScope(a)] }, select: { id: true } });
  if (!l) throw notFound('Lead');
  return l.id;
}
