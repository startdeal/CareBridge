// Sales figures for a calendar month: leads, conversions, revenue actually received, proposals and targets.
// Revenue is only ever counted from payment records, less refunds. A payment or proposal belongs to the sales person
// of the customer's latest lead converted by then, so nothing is counted twice or before the sale.
import { ADMIN_ROLE_KEY, LEAD_INTERACTIONS, LEAD_STAGES, type LeadStage } from '@sscc/shared';
import { config } from '../config.ts';
import { badRequest } from '../lib/errors.ts';
import { Prisma, prisma, transaction } from '../lib/prisma.ts';
import { can, type Actor, type Auth } from './context.ts';
import { audit } from './records.ts';

export interface Money { currency: string; amount: string }
type Owned<T> = T & { ownerId: string | null };
type MoneyRow = { currency: string; amount: Prisma.Decimal | null };
const money = (rows: MoneyRow[]): Money[] => {
  const sums = new Map<string, Prisma.Decimal>();
  for (const r of rows) if (r.amount) sums.set(r.currency, (sums.get(r.currency) ?? new Prisma.Decimal(0)).add(r.amount));
  return [...sums].filter(([, n]) => !n.isZero()).map(([currency, n]) => ({ currency, amount: n.toFixed(2) })).sort((a, b) => a.currency.localeCompare(b.currency));
};

/** The month now, "2026-12", in this time zone. */
export const monthNow = (tz: string, now = new Date()) => {
  const p = new Intl.DateTimeFormat('en', { timeZone: tz, year: 'numeric', month: '2-digit' }).formatToParts(now);
  return `${p.find((x) => x.type === 'year')!.value}-${p.find((x) => x.type === 'month')!.value}`;
};
const addMonths = (month: string, n: number) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
/** The moments a month starts and ends in this time zone. */
export async function monthRange(month: string, tz: string) {
  const at = (m: string) => Prisma.sql`((${`${m}-01`}::timestamp AT TIME ZONE ${tz}) AT TIME ZONE 'UTC')`;
  const [r] = await prisma.$queryRaw<{ from: Date; to: Date }[]>`SELECT ${at(month)} AS "from", ${at(addMonths(month, 1))} AS "to"`;
  return r!;
}

/** Test payments are not revenue. Outside production every payment is one, so there they count, and the pages say so. */
const realMoney = config.isProd ? Prisma.sql`p."mode" = 'live'` : Prisma.sql`TRUE`;
const countsTestPayments = !config.isProd;
/** The sales person a customer's payment or proposal belongs to. */
const soldBy = (customer: Prisma.Sql, at: Prisma.Sql) => Prisma.sql`JOIN LATERAL (
  SELECT l."ownerId" FROM "Lead" l WHERE l."customerId" = ${customer} AND l."convertedAt" <= ${at} ORDER BY l."convertedAt" DESC LIMIT 1) o ON TRUE`;

/**
 * Who sees the whole team's results and targets. A Sales role never does: leads.view_all opens every lead to them,
 * not what colleagues should reach or have earned.
 */
const seesTeam = (a: Auth) => a.roleType !== 'SALES' && can(a, 'leads.view_all');
/** The people targets are for. Admins manage the team and have none. */
const salesExecutives = { isActive: true, role: { type: 'SALES', AND: [{ permissions: { some: { permission: 'leads.view' } } }, { permissions: { some: { permission: 'leads.edit' } } }] } } satisfies Prisma.UserWhereInput;
const within = (a: Auth, owner: Prisma.Sql) => (seesTeam(a) ? Prisma.sql`TRUE` : Prisma.sql`${owner} = ${a.userId}`);

const revenueRows = (a: Auth, from: Date, to: Date) => prisma.$queryRaw<Owned<MoneyRow & { paidAt: Date }>[]>`
  SELECT o."ownerId", p."currency", (p."amount" - p."refundedAmount") AS "amount", p."paidAt"
  FROM "Payment" p ${soldBy(Prisma.sql`p."customerId"`, Prisma.sql`p."paidAt"`)}
  WHERE p."status" IN ('SUCCESSFUL', 'REFUNDED') AND ${realMoney} AND p."paidAt" >= ${from} AND p."paidAt" < ${to} AND ${within(a, Prisma.sql`o."ownerId"`)}`;
/** The lead was linked to a customer who already existed, instead of creating one (recorded when it was converted). */
export const reusedCustomer = Prisma.sql`EXISTS (SELECT 1 FROM "AuditLog" g WHERE g."entityType" = 'Lead' AND g."entityId" = l."id" AND g."action" = 'lead.convert' AND g."details"->>'reused' = 'true')`;
/** Customers won: one per customer. A sale to a customer the team already had is not another customer. */
const customersWon = (from: Date, to: Date) => Prisma.sql`(count(DISTINCT coalesce(l."customerId", l."id")) FILTER (WHERE l."stage" = 'WON' AND l."kind" = 'NEW_BUSINESS' AND NOT ${reusedCustomer} AND l."convertedAt" >= ${from} AND l."convertedAt" < ${to}))::int`;
const targetsFor = (a: Auth, months: string[]) => prisma.salesTarget.findMany({ where: { month: { in: months }, ...(!seesTeam(a) && { userId: a.userId }) } });
const targetOf = (t: { currency: string; revenue: Prisma.Decimal; conversions: number | null }) => ({ currency: t.currency, revenue: t.revenue.toFixed(2), conversions: t.conversions });
const targetMoney = (rows: { currency: string; revenue: Prisma.Decimal }[]) => money(rows.map((t) => ({ currency: t.currency, amount: t.revenue })));

/**
 * This month's target and revenue for the dashboard: one's own, or the team's for those who see it.
 * `mine` is always the person's own target and how far they are.
 */
export async function monthSoFar(a: Auth, tz: string) {
  const month = monthNow(tz);
  const { from, to } = await monthRange(month, tz);
  const [revenue, targets, [won]] = await Promise.all([
    revenueRows(a, from, to), targetsFor(a, [month]),
    prisma.$queryRaw<{ customers: number }[]>`SELECT ${customersWon(from, to)} AS "customers" FROM "Lead" l WHERE l."ownerId" = ${a.userId}`,
  ]);
  const t = targets.find((x) => x.userId === a.userId);
  return {
    month, from, to, revenue: money(revenue), target: targetMoney(targets), includesTest: countsTestPayments,
    mine: { target: t ? targetOf(t) : null, revenue: money(revenue.filter((r) => r.ownerId === a.userId)), customers: won!.customers },
  };
}

/** The sales report for one month: a row per sales person, the six months up to it, why leads were lost, and sources. */
export async function performance(a: Auth, month: string, tz: string) {
  const all = seesTeam(a);
  const { from, to } = await monthRange(month, tz);
  const months = [5, 4, 3, 2, 1, 0].map((n) => addMonths(month, -n));
  const since = (await monthRange(months[0]!, tz)).from;
  const own = within(a, Prisma.sql`l."ownerId"`);
  const added = Prisma.sql`(l."createdAt" >= ${from} AND l."createdAt" < ${to})`;
  const won = Prisma.sql`(l."stage" = 'WON' AND l."convertedAt" >= ${from} AND l."convertedAt" < ${to})`;
  const lost = Prisma.sql`(l."stage" = 'LOST' AND l."stageChangedAt" >= ${from} AND l."stageChangedAt" < ${to})`;
  const open = Prisma.sql`(l."stage" NOT IN ('WON', 'LOST'))`;
  const [leads, values, payments, proposals, talks, targets, wins, lostReasons, sources, team] = await Promise.all([
    prisma.$queryRaw<Owned<{ added: number; won: number; customers: number; lost: number; open: number; atProposal: number }>[]>`
      SELECT l."ownerId", (count(*) FILTER (WHERE ${added}))::int AS "added", (count(*) FILTER (WHERE ${won}))::int AS "won", ${customersWon(from, to)} AS "customers", (count(*) FILTER (WHERE ${lost}))::int AS "lost",
        (count(*) FILTER (WHERE ${open}))::int AS "open", (count(*) FILTER (WHERE l."stage" = 'PROPOSAL_SENT'))::int AS "atProposal"
      FROM "Lead" l WHERE ${own} GROUP BY 1`,
    prisma.$queryRaw<Owned<MoneyRow & { open: boolean }>[]>`
      SELECT l."ownerId", l."currency", ${open} AS "open", sum(l."expectedValue") AS "amount"
      FROM "Lead" l WHERE ${own} AND l."expectedValue" IS NOT NULL AND (${open} OR ${won}) GROUP BY 1, 2, 3`,
    revenueRows(a, since, to),
    prisma.$queryRaw<Owned<{ sent: number; accepted: number; rejected: number }>[]>`
      SELECT o."ownerId", count(*)::int AS "sent",
        (count(*) FILTER (WHERE p."status" IN ('ACCEPTED', 'IN_PROGRESS', 'DELIVERED')))::int AS "accepted",
        (count(*) FILTER (WHERE p."status" = 'REJECTED'))::int AS "rejected"
      FROM "Proposal" p ${soldBy(Prisma.sql`p."customerId"`, Prisma.sql`p."sentAt"`)}
      WHERE p."deletedAt" IS NULL AND p."status" <> 'DRAFT' AND p."sentAt" >= ${from} AND p."sentAt" < ${to} AND ${within(a, Prisma.sql`o."ownerId"`)} GROUP BY 1`,
    prisma.leadActivity.groupBy({ by: ['actorId'], where: { type: { in: [...LEAD_INTERACTIONS] }, createdAt: { gte: from, lt: to }, ...(!all && { actorId: a.userId }) }, _count: { _all: true } }),
    targetsFor(a, months),
    prisma.lead.findMany({ where: { stage: 'WON', convertedAt: { gte: since, lt: to }, ...(!all && { ownerId: a.userId }) }, select: { convertedAt: true } }),
    prisma.$queryRaw<{ reason: string; count: number }[]>`
      SELECT min(l."lostReason") AS "reason", count(*)::int AS "count" FROM "Lead" l WHERE ${own} AND ${lost} GROUP BY lower(l."lostReason") ORDER BY 2 DESC, 1 LIMIT 8`,
    prisma.$queryRaw<{ source: string; added: number; won: number }[]>`
      SELECT l."source"::text AS "source", (count(*) FILTER (WHERE ${added}))::int AS "added", (count(*) FILTER (WHERE ${won}))::int AS "won"
      FROM "Lead" l WHERE ${own} AND (${added} OR ${won}) GROUP BY 1 ORDER BY 2 DESC, 1`,
    all ? prisma.user.findMany({ where: salesExecutives, select: { id: true } }) : [{ id: a.userId }],
  ]);
  const revenue = payments.filter((p) => p.paidAt >= from);
  const now = targets.filter((t) => t.month === month);
  // Admins who only logged something are left out: a row is for someone with leads, sales or a target, or a Sales role.
  const ids = new Set<string | null>([...[...leads, ...revenue, ...proposals].map((x) => x.ownerId), ...now.map((t) => t.userId), ...team.map((t) => t.id)]);
  const users = new Map((await prisma.user.findMany({ where: { id: { in: [...ids].filter((x): x is string => !!x) } }, select: { id: true, name: true, isActive: true, role: { select: { key: true } } } })).map((u) => [u.id, u]));
  const rows = [...ids].map((id) => {
    const l = leads.find((x) => x.ownerId === id), p = proposals.find((x) => x.ownerId === id), t = now.find((x) => x.userId === id), u = id ? users.get(id) : undefined;
    const worth = values.filter((x) => x.ownerId === id);
    return {
      id, name: u?.name ?? 'No sales person', isActive: u?.isActive ?? true, /** Can be given a target. */ salesExecutive: team.some((x) => x.id === id), isAdmin: u?.role.key === ADMIN_ROLE_KEY,
      added: l?.added ?? 0, won: l?.won ?? 0, customers: l?.customers ?? 0, lost: l?.lost ?? 0, open: l?.open ?? 0, atProposal: l?.atProposal ?? 0,
      interactions: id ? talks.find((x) => x.actorId === id)?._count._all ?? 0 : 0,
      proposals: { sent: p?.sent ?? 0, accepted: p?.accepted ?? 0, rejected: p?.rejected ?? 0 },
      pipeline: money(worth.filter((x) => x.open)), wonValue: money(worth.filter((x) => !x.open)), revenue: money(revenue.filter((x) => x.ownerId === id)),
      target: t ? targetOf(t) : null,
    };
  }).sort((x, y) => y.won - x.won || y.open - x.open || x.name.localeCompare(y.name));
  // Admins are not measured; what they sold themselves is still part of the totals.
  const people = rows.filter((x) => !x.isAdmin).map(({ isAdmin: _, ...x }) => x);
  const sum = (f: (p: (typeof rows)[number]) => number) => rows.reduce((n, x) => n + f(x), 0);
  const counted = now.filter((t) => t.conversions !== null);
  return {
    month, from, to, all, includesTest: countsTestPayments, people,
    totals: {
      added: sum((x) => x.added), won: sum((x) => x.won), customers: sum((x) => x.customers), lost: sum((x) => x.lost), open: sum((x) => x.open), atProposal: sum((x) => x.atProposal), interactions: sum((x) => x.interactions),
      proposals: { sent: sum((x) => x.proposals.sent), accepted: sum((x) => x.proposals.accepted), rejected: sum((x) => x.proposals.rejected) },
      pipeline: money(values.filter((x) => x.open)), wonValue: money(values.filter((x) => !x.open)), revenue: money(revenue),
      target: targetMoney(now), targetConversions: counted.length ? counted.reduce((n, t) => n + t.conversions!, 0) : null,
    },
    trend: months.map((m) => ({ month: m, won: wins.filter((x) => monthNow(tz, x.convertedAt!) === m).length, revenue: money(payments.filter((x) => monthNow(tz, x.paidAt) === m)), target: targetMoney(targets.filter((t) => t.month === m)) })),
    lostReasons, sources,
  };
}

/** Sets a person's target for a month, or removes it (revenue null). For Admins only, which the route checks. */
export const setTarget = (actor: Actor, userId: string, t: { month: string; revenue: number | null; conversions: number | null; currency: string }) => transaction(async (tx) => {
  const key = { userId_month: { userId, month: t.month } };
  if (t.revenue === null) {
    const before = await tx.salesTarget.findUnique({ where: key, include: { user: { select: { name: true } } } });
    if (!before) return;
    await tx.salesTarget.delete({ where: key });
    await audit(tx, actor, 'sales.target', 'SalesTarget', { id: before.id, name: `${before.user.name}, ${t.month}` }, { removed: true, revenue: before.revenue.toFixed(2), currency: before.currency });
    return;
  }
  const person = await tx.user.findFirst({ where: { id: userId, ...salesExecutives }, select: { name: true } });
  if (!person) throw badRequest('Only an active Sales Executive can have a sales target.');
  const data = { revenue: t.revenue, conversions: t.conversions, currency: t.currency, setByName: actor.name };
  const saved = await tx.salesTarget.upsert({ where: key, create: { userId, month: t.month, ...data }, update: data });
  await audit(tx, actor, 'sales.target', 'SalesTarget', { id: saved.id, name: `${person.name}, ${t.month}` }, { revenue: saved.revenue.toFixed(2), currency: t.currency, conversions: t.conversions });
});

/** The board: each stage with how many leads it has, what they are worth, and up to 50, the latest changed first. */
export async function board<S extends Prisma.LeadSelect>(where: Prisma.LeadWhereInput, chosen: LeadStage[], select: S) {
  const stages = chosen.length ? chosen : [...LEAD_STAGES];
  const [groups, items] = await Promise.all([
    prisma.lead.groupBy({ by: ['stage', 'currency'], where, _count: { _all: true }, _sum: { expectedValue: true } }),
    Promise.all(stages.map((stage) => prisma.lead.findMany({ where: { AND: [where, { stage }] }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], take: 50, select }))),
  ]);
  return stages.map((stage, i) => {
    const g = groups.filter((x) => x.stage === stage);
    return { stage, total: g.reduce((n, x) => n + x._count._all, 0), value: money(g.map((x) => ({ currency: x.currency, amount: x._sum.expectedValue }))), items: items[i]! };
  });
}
