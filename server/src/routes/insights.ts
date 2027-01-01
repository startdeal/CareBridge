import { Router, type Request } from 'express';
import { z } from 'zod';
import { CATEGORY_LABEL, SLA_STATE_LABEL, LEAD_INTERACTIONS, LEAD_STAGES, leadStage, OPEN_STATUSES, PENDING_STATUSES, PRIORITIES, PRIORITY_LABEL, STATUS_LABEL, TICKET_STATUSES, type LeadStage, type Permission, type TicketStatus } from '@sscc/shared';
import { dateFilter, dateRange, idField, pageFields, paged, paging, parse, text, timezone, toCsv, type DateRange } from '../lib/http.ts';
import { AppError } from '../lib/errors.ts';
import { Prisma, prisma } from '../lib/prisma.ts';
import { requirePermission } from '../middleware/auth.ts';
import { auditScope, customerScope, feedScope, leadScope, openableCustomers, proposalScope, ticketScope, ticketScopeSql } from '../services/access.ts';
import { feePaymentWhere, proposalPaymentWhere } from '../services/payments.ts';
import { REPORT_LIMIT } from '../services/payment-report.ts';
import { actorOf, can, type Auth } from '../services/context.ts';
import { audit } from '../services/records.ts';
import { describeAudit } from '../services/audit-text.ts';
import { monthSoFar } from '../services/sales.ts';
import { getSla, slaJoin, slaOverdueSql, slaResolvedSql, slaWhere, withSla } from '../services/sla.ts';

const open = [...OPEN_STATUSES];
const rangeSql = (r: DateRange, column: Prisma.Sql) => Prisma.sql`${r.gte ? Prisma.sql`AND ${column} >= ${r.gte}` : Prisma.empty} ${r.lte ? Prisma.sql`AND ${column} <= ${r.lte}` : Prisma.empty}`;

async function ticketBreakdown(a: Auth, range?: DateRange) {
  const created = range && dateFilter(range);
  const where: Prisma.TicketWhereInput = { AND: [ticketScope(a), created ? { createdAt: created } : {}] };
  const [s, p, urgent] = await Promise.all([
    prisma.ticket.groupBy({ by: ['status'], where, _count: { _all: true } }),
    prisma.ticket.groupBy({ by: ['priority'], where, _count: { _all: true } }),
    prisma.ticket.count({ where: { AND: [where, { priority: 'URGENT', status: { in: open } }] } }),
  ]);
  const byStatus = TICKET_STATUSES.map((status) => ({ status, count: s.find((x) => x.status === status)?._count._all ?? 0 }));
  const byPriority = PRIORITIES.map((priority) => ({ priority, count: p.find((x) => x.priority === priority)?._count._all ?? 0 }));
  const sum = (l: readonly TicketStatus[]) => byStatus.filter((x) => l.includes(x.status)).reduce((n, x) => n + x.count, 0);
  return { byStatus, byPriority, totals: { total: sum(TICKET_STATUSES), new: sum(['NEW']), pending: sum(PENDING_STATUSES), inProgress: sum(['IN_PROGRESS', 'REOPENED']), completed: sum(['COMPLETED', 'CLOSED']), urgent } };
}

/**
 * Workload per person. Open, urgent and overdue tickets are those right now, whenever they were created; assigned,
 * completed and the average times are for tickets created in the period, and deadlines for those resolved in it. Without tickets.view_all this only ever contains the person's own row.
 */
async function managerStats(a: Auth, r: DateRange = { gte: undefined, lte: undefined }) {
  const own = can(a, 'tickets.view_all') ? Prisma.empty : Prisma.sql`AND u."id" = ${a.userId}`;
  const sla = await getSla();
  const created = Prisma.sql`(TRUE ${rangeSql(r, Prisma.sql`t."createdAt"`)})`, resolved = rangeSql(r, Prisma.sql`t."resolvedAt"`);
  return prisma.$queryRaw<{ id: string; name: string; isActive: boolean; assigned: number; open: number; urgent: number; completed: number; avgHours: number | null; avgFirstResponseHours: number | null; overdue: number; slaMet: number; slaMissed: number }[]>`
    SELECT u."id", u."name", u."isActive",
      (count(*) FILTER (WHERE ${created}))::int AS "assigned",
      (count(*) FILTER (WHERE t."status"::text = ANY(${open})))::int AS "open",
      (count(*) FILTER (WHERE t."status"::text = ANY(${open}) AND t."priority" = 'URGENT'))::int AS "urgent",
      (count(*) FILTER (WHERE ${created} AND t."status" IN ('COMPLETED','CLOSED')))::int AS "completed",
      (avg(extract(epoch FROM t."resolvedAt" - t."createdAt") / 3600) FILTER (WHERE ${created} AND t."resolvedAt" IS NOT NULL))::float8 AS "avgHours",
      (avg(extract(epoch FROM t."firstResponseAt" - t."createdAt") / 3600) FILTER (WHERE ${created} AND t."firstResponseAt" IS NOT NULL))::float8 AS "avgFirstResponseHours",
      (count(*) FILTER (WHERE ${slaOverdueSql(sla)}))::int AS "overdue",
      (count(*) FILTER (WHERE ${slaResolvedSql} AND t."resolvedAt" <= sla."due" ${resolved}))::int AS "slaMet",
      (count(*) FILTER (WHERE ${slaResolvedSql} AND t."resolvedAt" > sla."due" ${resolved}))::int AS "slaMissed"
    FROM "User" u JOIN "Ticket" t ON t."assigneeId" = u."id" AND t."deletedAt" IS NULL ${slaJoin(sla)}
    WHERE TRUE ${own} GROUP BY u."id"
    HAVING count(*) FILTER (WHERE ${created} OR t."status"::text = ANY(${open}) OR (t."resolvedAt" IS NOT NULL ${resolved})) > 0
    ORDER BY "open" DESC, u."name"`;
}

/**
 * Proposals and their payments, counted from the records (deleted proposals left out). "sent" is proposals waiting for
 * the customer's decision; paid and unpaid come only from payment records (proposalPaymentWhere), never from a
 * proposal's status. Ticket fees the person can see are counted the same way.
 */
async function paymentBreakdown(a: Auth) {
  const proposals: Prisma.ProposalWhereInput = { AND: [proposalScope(a), { deletedAt: null }] };
  const fees: Prisma.TicketFeeWhereInput = can(a, 'tickets.view') ? { ticket: ticketScope(a) } : { id: { in: [] } };
  const [total, sent, paid, unpaid, feesPaid, feesUnpaid] = await Promise.all([
    prisma.proposal.count({ where: proposals }),
    prisma.proposal.count({ where: { AND: [proposals, { status: 'SENT' }] } }),
    prisma.proposal.count({ where: { AND: [proposals, proposalPaymentWhere('paid')] } }),
    prisma.proposal.count({ where: { AND: [proposals, proposalPaymentWhere('unpaid')] } }),
    prisma.ticketFee.count({ where: { AND: [fees, feePaymentWhere('paid')] } }),
    prisma.ticketFee.count({ where: { AND: [fees, feePaymentWhere('unpaid')] } }),
  ]);
  return { total, sent, paid, unpaid, fees: { paid: feesPaid, unpaid: feesUnpaid } };
}

/** The person's own queue: tickets assigned to them (Developer dashboard). */
async function myTickets(a: Auth) {
  const mine: Prisma.TicketWhereInput = { assigneeId: a.userId, deletedAt: null };
  const dayAgo = new Date(Date.now() - 86_400_000);
  const [assigned, openCount, urgent, updated, recent] = await Promise.all([
    prisma.ticket.count({ where: mine }),
    prisma.ticket.count({ where: { ...mine, status: { in: open } } }),
    prisma.ticket.count({ where: { ...mine, status: { in: open }, priority: 'URGENT' } }),
    prisma.ticket.count({ where: { ...mine, lastActivityAt: { gte: dayAgo } } }),
    prisma.ticket.findMany({ where: mine, orderBy: { lastActivityAt: 'desc' }, take: 6, select: { id: true, number: true, subject: true, priority: true, status: true, createdAt: true, lastActivityAt: true, customer: { select: { name: true } } } }),
  ]);
  return { assigned, open: openCount, urgent, updated, recent };
}

/** Lead figures over the leads the person can open: their own, or all of them with leads.view_all. */
async function leadStats(a: Auth) {
  const scope = leadScope(a);
  const now = new Date();
  const dueWhere: Prisma.LeadWhereInput = { AND: [scope, { nextFollowUpAt: { lte: now }, stage: { not: 'LOST' } }] };
  const [stages, followUpsDue, unassigned, due, conversions] = await Promise.all([
    prisma.lead.groupBy({ by: ['stage'], where: scope, _count: { _all: true } }),
    prisma.lead.count({ where: dueWhere }),
    can(a, 'leads.view_all') ? prisma.lead.count({ where: { ownerId: null, stage: { notIn: ['WON', 'LOST'] } } }) : null,
    prisma.lead.findMany({ where: dueWhere, orderBy: { nextFollowUpAt: 'asc' }, take: 6, select: { id: true, number: true, businessName: true, contactName: true, stage: true, nextFollowUpAt: true, followUpNote: true, owner: { select: { name: true } } } }),
    prisma.lead.findMany({ where: { AND: [scope, { customerId: { not: null } }] }, orderBy: { convertedAt: 'desc' }, take: 5, select: { id: true, number: true, businessName: true, convertedAt: true, customer: { select: { id: true, name: true } }, owner: { select: { name: true } } } }),
  ]);
  const openable = await openableCustomers(a, conversions.map((x) => x.customer?.id));
  const byStage = LEAD_STAGES.map((stage) => ({ stage, count: stages.filter((x) => leadStage(x.stage) === stage).reduce((t, x) => t + x._count._all, 0) }));
  const n = (s: LeadStage) => byStage.find((x) => x.stage === s)!.count;
  return {
    all: can(a, 'leads.view_all'), total: byStage.reduce((t, x) => t + x.count, 0), new: n('NEW'), interested: n('INTERESTED'), followUp: n('FOLLOW_UP'), converted: n('WON'), lost: n('LOST'),
    open: byStage.filter((x) => x.stage !== 'WON' && x.stage !== 'LOST').reduce((t, x) => t + x.count, 0), followUpsDue, unassigned, byStage, due: due.map((x) => ({ ...x, stage: leadStage(x.stage) })),
    // The customer's name only for those who can open it (the lead's own business name is shown otherwise).
    conversions: conversions.map((x) => ({ ...x, customer: x.customer && (openable.has(x.customer.id) ? { ...x.customer, visible: true } : { id: x.customer.id, name: null, visible: false }) })),
  };
}

/** Leads per sales person, for those who can see every lead. */
const salesTeam = () => prisma.$queryRaw<{ id: string; name: string; isActive: boolean; leads: number; open: number; won: number; lost: number; due: number }[]>`
  SELECT u."id", u."name", u."isActive", count(l."id")::int AS "leads",
    (count(*) FILTER (WHERE l."stage" NOT IN ('WON', 'LOST')))::int AS "open",
    (count(*) FILTER (WHERE l."stage" = 'WON'))::int AS "won",
    (count(*) FILTER (WHERE l."stage" = 'LOST'))::int AS "lost",
    (count(*) FILTER (WHERE l."nextFollowUpAt" <= ${new Date()} AND l."stage" <> 'LOST'))::int AS "due"
  FROM "User" u JOIN "Lead" l ON l."ownerId" = u."id" GROUP BY u."id" ORDER BY "open" DESC, u."name"`;

// ---------- Dashboard ----------
export const dashboardRouter = Router();
dashboardRouter.get('/', requirePermission('dashboard.view'), async (req, res) => {
  const a = req.auth;
  const seesTickets = can(a, 'tickets.view'), seesCustomers = can(a, 'customers.view');
  const [tickets, customers, recent, activity, managers, proposals, mine, leads, sales] = await Promise.all([
    seesTickets ? ticketBreakdown(a) : null,
    seesCustomers ? prisma.customer.groupBy({ by: ['status'], where: customerScope(a), _count: { _all: true } }) : null,
    seesTickets ? prisma.ticket.findMany({ where: ticketScope(a), orderBy: { createdAt: 'desc' }, take: 7, select: { id: true, number: true, subject: true, priority: true, status: true, createdAt: true, customer: { select: { name: true, company: true } }, assignee: { select: { name: true } } } }) : null,
    prisma.activity.findMany({ where: feedScope(a), orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, type: true, summary: true, isInternal: true, actorType: true, actorName: true, createdAt: true, customer: { select: { id: true, name: true } }, ticket: { select: { number: true } } } }),
    seesTickets && can(a, 'reports.view') ? managerStats(a) : null,
    can(a, 'services.view') ? paymentBreakdown(a) : null,
    seesTickets && !can(a, 'tickets.view_all') ? myTickets(a) : null,
    can(a, 'leads.view') ? leadStats(a) : null,
    can(a, 'leads.view_all') ? salesTeam() : null,
  ]);
  const n = (s: string) => customers?.find((c) => c.status === s)?._count._all ?? 0;
  const openable = await openableCustomers(a, activity.map((x) => x.customer.id));
  res.json({ tickets, customers: customers && { total: n('ACTIVE') + n('INACTIVE'), active: n('ACTIVE'), inactive: n('INACTIVE') }, recent, activity: activity.map((x) => ({ ...x, customer: { ...x.customer, visible: openable.has(x.customer.id) } })), managers, proposals, mine, leads, sales });
});

const DAY = 86_400_000;
const lineTicket = { id: true, number: true, subject: true, priority: true, status: true, createdAt: true, lastActivityAt: true, customer: { select: { name: true } }, assignee: { select: { name: true } } } satisfies Prisma.TicketSelect;

/**
 * The Developer dashboard: the person's own queue of tickets, what is waiting on them, and, for those who may see
 * every ticket, the open tickets nobody has yet. Ticket access rules are the usual ones (ticketScope).
 */
dashboardRouter.get('/developer', requirePermission('dashboard.view', 'tickets.view'), async (req, res) => {
  const a = req.auth;
  const mine: Prisma.TicketWhereInput = { assigneeId: a.userId, deletedAt: null };
  const openMine: Prisma.TicketWhereInput = { ...mine, status: { in: open } };
  const all = can(a, 'tickets.view_all');
  const unassigned: Prisma.TicketWhereInput = { AND: [ticketScope(a), { assigneeId: null, status: { in: open } }] };
  // Open tickets of theirs where the requester spoke last: a reply is owed.
  const owed = await prisma.$queryRaw<{ id: string }[]>`
    SELECT t."id" FROM "Ticket" t
    WHERE t."assigneeId" = ${a.userId} AND t."deletedAt" IS NULL AND t."status"::text = ANY(${open})
      AND (SELECT r."authorType"::text FROM "TicketReply" r WHERE r."ticketId" = t."id" ORDER BY r."createdAt" DESC LIMIT 1) = 'CUSTOMER'`;
  const count = (status: TicketStatus) => prisma.ticket.count({ where: { ...mine, status } });
  const sla = await getSla();
  const [overdueWhere, dueSoonWhere] = await Promise.all([slaWhere('overdue', sla), slaWhere('due_soon', sla)]);
  const [overdue, dueSoon] = await Promise.all([prisma.ticket.count({ where: { AND: [mine, overdueWhere] } }), prisma.ticket.count({ where: { AND: [mine, dueSoonWhere] } })]);
  const [openCount, urgent, inProgress, waiting, fixed, reopened, completedWeek, replies, recent, queueOpen, queueUnassigned, queue] = await Promise.all([
    prisma.ticket.count({ where: openMine }),
    prisma.ticket.count({ where: { ...openMine, priority: 'URGENT' } }),
    count('IN_PROGRESS'), count('WAITING_FOR_CUSTOMER'), count('FIXED'), count('REOPENED'),
    prisma.ticket.count({ where: { ...mine, resolvedAt: { gte: new Date(Date.now() - 7 * DAY) } } }),
    prisma.ticket.findMany({ where: { id: { in: owed.map((x) => x.id) } }, orderBy: { lastActivityAt: 'desc' }, take: 6, select: lineTicket }),
    prisma.ticket.findMany({ where: mine, orderBy: { lastActivityAt: 'desc' }, take: 6, select: lineTicket }),
    all ? prisma.ticket.count({ where: { AND: [ticketScope(a), { status: { in: open } }] } }) : null,
    all ? prisma.ticket.count({ where: unassigned }) : null,
    all ? prisma.ticket.findMany({ where: unassigned, orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }], take: 6, select: lineTicket }) : null,
  ]);
  res.json({
    counts: { open: openCount, urgent, inProgress, waiting, fixed, reopened, needsReply: owed.length, completedWeek, overdue, dueSoon },
    needsReply: replies, recent,
    queue: all ? { open: queueOpen, unassigned: queueUnassigned, items: queue } : null,
  });
});

/** The Sales dashboard: the person's leads (all of them with leads.view_all), follow-ups and their own sales performance. */
dashboardRouter.get('/sales', requirePermission('dashboard.view', 'leads.view'), async (req, res) => {
  const a = req.auth;
  const scope = leadScope(a);
  const now = new Date();
  // The month as it is where the person is, so each figure matches the list its card opens.
  const { tz } = parse(z.object({ tz: timezone }), req.query);
  const money = await monthSoFar(a, tz);
  const closed = { gte: money.from, lt: money.to };
  const seesCustomers = can(a, 'customers.view') && can(a, 'leads.edit');
  const followUps: Prisma.CustomerFollowUpWhereInput = { completedAt: null, ...(!can(a, 'customers.view_all') && { customer: { is: customerScope(a) } }) };
  const leadLine = { id: true, number: true, businessName: true, contactName: true, stage: true, nextFollowUpAt: true, followUpNote: true, owner: { select: { name: true } } } satisfies Prisma.LeadSelect;
  const [leads, wonThisMonth, lostThisMonth, interactionsThisWeek, upcoming, activity, team, customers] = await Promise.all([
    leadStats(a),
    prisma.lead.count({ where: { AND: [scope, { stage: 'WON', convertedAt: closed }] } }),
    prisma.lead.count({ where: { AND: [scope, { stage: 'LOST', stageChangedAt: closed }] } }),
    prisma.leadActivity.count({ where: { actorId: a.userId, type: { in: [...LEAD_INTERACTIONS] }, createdAt: { gte: new Date(now.getTime() - 7 * DAY) } } }),
    prisma.lead.findMany({ where: { AND: [scope, { nextFollowUpAt: { gt: now, lte: new Date(now.getTime() + 7 * DAY) }, stage: { not: 'LOST' } }] }, orderBy: { nextFollowUpAt: 'asc' }, take: 6, select: leadLine }),
    prisma.leadActivity.findMany({ where: { lead: scope }, orderBy: { createdAt: 'desc' }, take: 8, select: { id: true, type: true, summary: true, actorName: true, createdAt: true, lead: { select: { number: true, businessName: true } } } }),
    can(a, 'leads.view_all') ? salesTeam() : null,
    seesCustomers ? Promise.all([
      prisma.customer.count({ where: { AND: [customerScope(a), { status: 'ACTIVE' }] } }),
      prisma.customer.count({ where: { AND: [customerScope(a), { followUps: { some: { completedAt: null, dueAt: { lte: now } } } }] } }),
      prisma.customerFollowUp.findMany({ where: { ...followUps, dueAt: { lte: new Date(now.getTime() + 30 * DAY) } }, orderBy: { dueAt: 'asc' }, take: 8, select: { id: true, kind: true, dueAt: true, note: true, customer: { select: { id: true, name: true, company: true } } } }),
    ]).then(([active, due, next]) => ({ active, due, next })) : null,
  ]);
  const decided = leads.converted + leads.lost;
  res.json({ leads, performance: { wonThisMonth, lostThisMonth, interactionsThisWeek, winRate: decided ? Math.round((leads.converted / decided) * 100) : null }, money, upcoming: upcoming.map((x) => ({ ...x, stage: leadStage(x.stage) })), activity, team, customers });
});

// ---------- Reports ----------
export const reportsRouter = Router();
reportsRouter.use(requirePermission('reports.view'));

async function customerRequests(a: Auth, r: DateRange, limit: number) {
  return prisma.$queryRaw<{ id: string; name: string; company: string; email: string; status: string; total: number; open: number; urgent: number; completed: number; lastRequest: Date; avgHours: number | null }[]>`
    SELECT c."id", c."name", c."company", c."email", c."status"::text AS "status", count(*)::int AS "total",
      (count(*) FILTER (WHERE t."status"::text = ANY(${open})))::int AS "open",
      (count(*) FILTER (WHERE t."priority" = 'URGENT'))::int AS "urgent",
      (count(*) FILTER (WHERE t."status" IN ('COMPLETED','CLOSED')))::int AS "completed",
      max(t."createdAt") AS "lastRequest",
      (avg(extract(epoch FROM t."resolvedAt" - t."createdAt") / 3600) FILTER (WHERE t."resolvedAt" IS NOT NULL))::float8 AS "avgHours"
    FROM "Ticket" t JOIN "Customer" c ON c."id" = t."customerId"
    WHERE ${ticketScopeSql(a)} ${rangeSql(r, Prisma.sql`t."createdAt"`)}
    GROUP BY c."id" ORDER BY "total" DESC, c."name" LIMIT ${limit}`;
}

reportsRouter.get('/', async (req, res) => {
  const a = req.auth;
  const r = parse(dateRange, req.query);
  const { tz } = parse(z.object({ tz: timezone }), req.query);
  const created = dateFilter(r);
  const seesTickets = can(a, 'tickets.view'), seesCustomers = can(a, 'customers.view');
  const local = (c: Prisma.Sql) => Prisma.sql`to_char((${c} AT TIME ZONE 'UTC') AT TIME ZONE ${tz}, 'YYYY-MM-DD')`;
  const perDay = (column: Prisma.Sql) => prisma.$queryRaw<{ day: string; count: number }[]>`
    SELECT ${local(column)} AS "day", count(*)::int AS "count" FROM "Ticket" t JOIN "Customer" c ON c."id" = t."customerId"
    WHERE ${ticketScopeSql(a)} AND ${column} IS NOT NULL ${rangeSql(r, column)} GROUP BY 1 ORDER BY 1`;
  const sla = await getSla();
  const [customers, newCustomers, breakdown, resolution, managers, byCustomer, createdPerDay, resolvedPerDay, urgentPending, urgentCount, deadlines] = await Promise.all([
    seesCustomers ? prisma.customer.groupBy({ by: ['status'], where: customerScope(a), _count: { _all: true } }) : null,
    seesCustomers ? prisma.customer.count({ where: { AND: [customerScope(a), created ? { createdAt: created } : {}] } }) : null,
    seesTickets ? ticketBreakdown(a, r) : null,
    seesTickets ? prisma.$queryRaw<{ resolved: number; avgHours: number | null }[]>`
      SELECT count(*)::int AS "resolved", (avg(extract(epoch FROM t."resolvedAt" - t."createdAt") / 3600))::float8 AS "avgHours"
      FROM "Ticket" t JOIN "Customer" c ON c."id" = t."customerId" WHERE ${ticketScopeSql(a)} AND t."resolvedAt" IS NOT NULL ${rangeSql(r, Prisma.sql`t."resolvedAt"`)}` : null,
    seesTickets ? managerStats(a, r) : null,
    seesTickets && seesCustomers ? customerRequests(a, r, 50) : null,
    seesTickets ? perDay(Prisma.sql`t."createdAt"`) : null,
    seesTickets ? perDay(Prisma.sql`t."resolvedAt"`) : null,
    seesTickets ? prisma.ticket.findMany({ where: { AND: [ticketScope(a), { priority: 'URGENT', status: { in: open } }] }, orderBy: { createdAt: 'asc' }, take: 20, select: { id: true, number: true, subject: true, status: true, priority: true, createdAt: true, customer: { select: { name: true } }, assignee: { select: { name: true } } } }) : null,
    // The list shows the oldest 20; the figure counts them all.
    seesTickets ? prisma.ticket.count({ where: { AND: [ticketScope(a), { priority: 'URGENT', status: { in: open } }] } }) : null,
    // Deadlines: tickets resolved in the period, against the deadline each had, and those overdue right now.
    seesTickets ? prisma.$queryRaw<{ met: number; missed: number; overdue: number }[]>`
      SELECT (count(*) FILTER (WHERE ${slaResolvedSql} AND t."resolvedAt" <= sla."due" ${rangeSql(r, Prisma.sql`t."resolvedAt"`)}))::int AS "met",
        (count(*) FILTER (WHERE ${slaResolvedSql} AND t."resolvedAt" > sla."due" ${rangeSql(r, Prisma.sql`t."resolvedAt"`)}))::int AS "missed",
        (count(*) FILTER (WHERE ${slaOverdueSql(sla)}))::int AS "overdue"
      FROM "Ticket" t JOIN "Customer" c ON c."id" = t."customerId" ${slaJoin(sla)} WHERE ${ticketScopeSql(a)}` : null,
  ]);
  const n = (s: string) => customers?.find((c) => c.status === s)?._count._all ?? 0;
  const openable = await openableCustomers(a, (byCustomer ?? []).map((c) => c.id));
  res.json({
    customers: customers && { total: n('ACTIVE') + n('INACTIVE'), active: n('ACTIVE'), new: newCustomers },
    tickets: breakdown && { ...breakdown, resolved: resolution![0]!.resolved, avgResolutionHours: resolution![0]!.avgHours },
    deadlines: deadlines && { ...deadlines[0]!, startedAt: sla.startedAt },
    managers, byCustomer: byCustomer && byCustomer.map((c) => ({ ...c, visible: openable.has(c.id) })), createdPerDay, resolvedPerDay, urgentPending, urgentCount,
  });
});

/** Refuses a report that would be cut short, instead of sending part of it as if it were all. */
function whole<T>(rows: T[], what: string) {
  if (rows.length > REPORT_LIMIT) throw new AppError(422, 'REPORT_TOO_LARGE', `More than ${REPORT_LIMIT.toLocaleString('en')} ${what} match. Choose a shorter period.`);
  return rows;
}
const round = (v: number | null) => (v == null ? '' : Math.round(v * 10) / 10);

async function exportRows(req: Request, kind: string, r: DateRange): Promise<[Record<string, unknown>[], [string, string][]]> {
  const a = req.auth;
  const created = dateFilter(r);
  if (kind === 'customers') {
    const rows = whole(await prisma.customer.findMany({ where: { AND: [customerScope(a), created ? { createdAt: created } : {}] }, orderBy: { createdAt: 'desc' }, take: REPORT_LIMIT + 1, include: { accountManager: { select: { name: true } }, _count: { select: { tickets: { where: ticketScope(a) } } } } }), 'customers');
    return [rows.map((c) => ({ ...c, purchaseDate: c.purchaseDate?.toISOString().slice(0, 10), manager: c.accountManager?.name, tickets: c._count.tickets })),
      [['name', 'Customer'], ['company', 'Company'], ['email', 'Email'], ['phone', 'Phone'], ['socialSellAccountId', 'SocialSell account ID'], ['plan', 'Plan'], ['status', 'Status'], ['purchaseDate', 'Purchase date'], ['manager', 'Account manager'], ['tickets', 'Tickets'], ['createdAt', 'Created']]];
  }
  if (kind === 'managers') return [(await managerStats(a, r)).map((m) => ({ ...m, avgHours: round(m.avgHours), avgFirstResponseHours: round(m.avgFirstResponseHours) })), [['name', 'Manager'], ['assigned', 'Assigned'], ['open', 'Open'], ['urgent', 'Urgent open'], ['completed', 'Completed'], ['avgHours', 'Average resolution (hours)'], ['avgFirstResponseHours', 'Average first response (hours)'], ['overdue', 'Overdue now'], ['slaMet', 'Resolved on time'], ['slaMissed', 'Resolved late']]];
  if (kind === 'customer-requests') return [whole(await customerRequests(a, r, REPORT_LIMIT + 1), 'customers').map((c) => ({ ...c, avgHours: round(c.avgHours) })), [['name', 'Customer'], ['company', 'Company'], ['email', 'Email'], ['total', 'Requests'], ['open', 'Open'], ['urgent', 'Urgent'], ['completed', 'Completed'], ['avgHours', 'Average resolution (hours)'], ['lastRequest', 'Last request']]];
  const rows = await withSla(whole(await prisma.ticket.findMany({ where: { AND: [ticketScope(a), created ? { createdAt: created } : {}] }, orderBy: { createdAt: 'desc' }, take: REPORT_LIMIT + 1, include: { customer: { select: { name: true, company: true } }, assignee: { select: { name: true } } } }), 'tickets'));
  return [rows.map((t) => ({ ...t, dueAt: t.sla?.dueAt ?? '', slaState: t.sla ? SLA_STATE_LABEL[t.sla.state] : '', customerName: t.customer.name, company: t.customer.company, assigneeName: t.assignee?.name, priority: PRIORITY_LABEL[t.priority], status: STATUS_LABEL[t.status], category: CATEGORY_LABEL[t.category] })),
    [['number', 'Ticket ID'], ['subject', 'Subject'], ['customerName', 'Customer'], ['company', 'Company'], ['category', 'Category'], ['module', 'Module'], ['priority', 'Priority'], ['status', 'Status'], ['assigneeName', 'Assigned to'], ['createdAt', 'Created'], ['firstResponseAt', 'First response'], ['resolvedAt', 'Resolved'], ['closedAt', 'Closed'], ['dueAt', 'Deadline'], ['slaState', 'Deadline status']]];
}

reportsRouter.get('/export', async (req, res) => {
  const { kind } = parse(z.object({ kind: z.enum(['tickets', 'customers', 'managers', 'customer-requests']) }), req.query);
  const needs: Permission[] = kind === 'customers' ? ['customers.view'] : kind === 'customer-requests' ? ['tickets.view', 'customers.view'] : ['tickets.view'];
  if (!needs.every((p) => can(req.auth, p))) return void res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You do not have permission to export this.' } });
  const [rows, columns] = await exportRows(req, kind, parse(dateRange, req.query));
  await audit(prisma, actorOf(req.auth), 'report.export', 'Report', { name: kind }, { rows: rows.length });
  res.attachment(`${kind}-${new Date().toISOString().slice(0, 10)}.csv`).type('text/csv').send(toCsv(rows, columns));
});

// ---------- Audit log ----------
export const auditRouter = Router();
auditRouter.get('/', requirePermission('audit.view'), async (req, res) => {
  const q = parse(z.object({ ...pageFields, q: text(200).optional(), entityType: text(40).optional(), actorId: idField.optional() }), req.query);
  const created = dateFilter(parse(dateRange, req.query));
  const contains = q.q ? { contains: q.q, mode: 'insensitive' as const } : undefined;
  const where: Prisma.AuditLogWhereInput = { AND: [auditScope(req.auth), q.entityType ? { entityType: q.entityType === 'Settings' ? { in: ['Settings', 'Setting'] } : q.entityType } : {}, q.actorId ? { actorId: q.actorId } : {}, created ? { createdAt: created } : {}, contains ? { OR: [{ action: contains }, { actorName: contains }, { entityName: contains }] } : {}] };
  const [items, total] = await Promise.all([prisma.auditLog.findMany({ where, ...paging(q), orderBy: { createdAt: 'desc' } }), prisma.auditLog.count({ where })]);
  res.json(paged(await describeAudit(items), total, q));
});
