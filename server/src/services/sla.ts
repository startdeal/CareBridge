// Ticket deadlines (SLA). Nothing is stored on the ticket: a deadline is worked out from the ticket's priority, its
// creation date, its last reopening (from its activity history) and the targets in Settings (SlaSettings). Staff only:
// never sent to customers, SocialSell or webhooks.
import { FINISHED_STATUSES, OPEN_STATUSES, PRIORITY_LABEL, SLA_ON_HOLD_STATUSES, isFinished, type NotificationType, type Priority, type SlaSettings, type SlaState, type TicketSla, type TicketStatus } from '@sscc/shared';
import { Prisma, prisma, transaction, type Tx } from '../lib/prisma.ts';
import { ticketReaders } from './access.ts';
import type { Actor } from './context.ts';
import { audit, notify } from './records.ts';
import { usersWith } from './roles.ts';
import { getSettings } from './settings.ts';
import { lockTicket, workingAssignee } from './tickets.ts';

const HOUR = 3_600_000;
export const getSla = async (db: Tx = prisma) => (await getSettings(db)).sla;

/** Open statuses that run against the deadline: everything open except waiting on the customer (on hold). */
export const SLA_ACTIVE_STATUSES: readonly TicketStatus[] = OPEN_STATUSES.filter((s) => !SLA_ON_HOLD_STATUSES.includes(s));
export type SlaFilter = 'overdue' | 'due_soon';

interface SlaFields { status: TicketStatus; priority: Priority; createdAt: Date; resolvedAt: Date | null; deletedAt: Date | null }

/** When the ticket's clock started: created, tracking started, or last reopened, whichever is latest. */
export const clockStart = (t: Pick<SlaFields, 'createdAt'>, reopenedAt: Date | null, c: SlaSettings) =>
  Math.max(t.createdAt.getTime(), Date.parse(c.startedAt), reopenedAt?.getTime() ?? -Infinity);

/**
 * A ticket's deadline and where it stands. Finished tickets met it if resolved by the deadline; those closed or
 * rejected without being resolved, or resolved before their clock started (before tracking began), have none.
 */
export function ticketSla(t: SlaFields, reopenedAt: Date | null, c: SlaSettings, now = new Date()): TicketSla | null {
  if (t.deletedAt) return null;
  const start = clockStart(t, reopenedAt, c);
  const targetHours = c.targets[t.priority];
  const due = start + targetHours * HOUR;
  const at = (state: SlaState): TicketSla => ({ dueAt: new Date(due).toISOString(), state, targetHours });
  if (isFinished(t.status)) {
    const r = t.resolvedAt?.getTime();
    return r !== undefined && r >= start ? at(r <= due ? 'met' : 'missed') : null;
  }
  if (SLA_ON_HOLD_STATUSES.includes(t.status)) return at('on_hold');
  const left = due - now.getTime();
  return at(left <= 0 ? 'overdue' : left <= c.dueSoonHours * HOUR ? 'due_soon' : 'on_track');
}

/** The last time each ticket was reopened, from its activity history. */
async function reopenTimes(ids: string[], db: Tx = prisma) {
  if (!ids.length) return new Map<string, Date>();
  const rows = await db.$queryRaw<{ ticketId: string; at: Date }[]>`
    SELECT a."ticketId", max(a."createdAt") AS "at" FROM "Activity" a WHERE a."ticketId" = ANY(${ids}) AND a."type" = 'TICKET_REOPENED' GROUP BY 1`;
  return new Map(rows.map((r) => [r.ticketId, r.at]));
}

/** Adds `sla` to each ticket. */
export async function withSla<T extends SlaFields & { id: string }>(items: T[], c?: SlaSettings, now = new Date()): Promise<(T & { sla: TicketSla | null })[]> {
  const cfg = c ?? (await getSla());
  const reopened = await reopenTimes(items.map((t) => t.id));
  return items.map((t) => ({ ...t, sla: ticketSla(t, reopened.get(t.id) ?? null, cfg, now) }));
}

// ---------- The same rules in SQL, for filters, counts and reports. The ticket's alias must be t. ----------
const ts = (d: Date | string | number) => Prisma.sql`${new Date(d).toISOString()}::timestamp`;
const startSql = (c: SlaSettings) => Prisma.sql`greatest(t."createdAt", ${ts(c.startedAt)},
  coalesce((SELECT max(a."createdAt") FROM "Activity" a WHERE a."ticketId" = t."id" AND a."type" = 'TICKET_REOPENED'), '-infinity'::timestamp))`;
const hoursSql = (c: SlaSettings) => Prisma.sql`(CASE t."priority"::text WHEN 'URGENT' THEN ${c.targets.URGENT}::int WHEN 'HIGH' THEN ${c.targets.HIGH}::int
  WHEN 'NORMAL' THEN ${c.targets.NORMAL}::int ELSE ${c.targets.LOW}::int END)`;
/** Joins sla."start" and sla."due" to each ticket t. */
export const slaJoin = (c: SlaSettings) => Prisma.sql`CROSS JOIN LATERAL (
  SELECT s."start", s."start" + make_interval(hours => ${hoursSql(c)}) AS "due" FROM (SELECT ${startSql(c)} AS "start") s) sla`;
/** Open, not on hold, not deleted, and overdue or due soon. */
const runningSql = (state: SlaFilter, c: SlaSettings, now: Date) => Prisma.sql`t."deletedAt" IS NULL AND t."status"::text = ANY(${[...SLA_ACTIVE_STATUSES]}) AND ${
  state === 'overdue' ? Prisma.sql`sla."due" <= ${ts(now)}` : Prisma.sql`sla."due" > ${ts(now)} AND sla."due" <= ${ts(now.getTime() + c.dueSoonHours * HOUR)}`}`;
/** Resolved after its clock started (finished tickets only). */
export const slaResolvedSql = Prisma.sql`t."status"::text = ANY(${[...FINISHED_STATUSES]}) AND t."resolvedAt" IS NOT NULL AND t."resolvedAt" >= sla."start"`;
export const slaOverdueSql = (c: SlaSettings, now = new Date()) => runningSql('overdue', c, now);

/** Tickets that are overdue or due soon, as a filter to combine with the person's ticket scope. */
export async function slaWhere(state: SlaFilter, c?: SlaSettings, now = new Date()): Promise<Prisma.TicketWhereInput> {
  const cfg = c ?? (await getSla());
  const ids = await prisma.$queryRaw<{ id: string }[]>`SELECT t."id" FROM "Ticket" t ${slaJoin(cfg)} WHERE ${runningSql(state, cfg, now)}`;
  return { id: { in: ids.map((x) => x.id) } };
}

// ---------- Reminders ----------
const SYSTEM: Actor = { type: 'SYSTEM', id: null, name: 'CareBridge' };
const REMINDER: Record<SlaFilter, { action: string; type: NotificationType; title: string }> = {
  due_soon: { action: 'ticket.sla_due_soon', type: 'TICKET_DUE_SOON', title: 'Ticket deadline is close' },
  overdue: { action: 'ticket.sla_overdue', type: 'TICKET_OVERDUE', title: 'Ticket is overdue' },
};

/**
 * One reminder per ticket per deadline: "due soon" to the assignee (or, with nobody assigned, to those who assign
 * tickets), and "overdue" to the assignee and those who assign tickets. Each is recorded in the audit log, which is
 * also what stops it being sent twice; reopening starts a new clock, so its reminders can come again. Tickets on
 * hold get none. Safe to run from several workers at once.
 */
export async function sendSlaReminders(now = new Date()) {
  const c = await getSla();
  let sent = 0;
  for (const state of ['overdue', 'due_soon'] as const) {
    const due = await prisma.$queryRaw<{ id: string }[]>`
      SELECT t."id" FROM "Ticket" t ${slaJoin(c)} WHERE ${runningSql(state, c, now)}
        AND NOT EXISTS (SELECT 1 FROM "AuditLog" l WHERE l."entityType" = 'Ticket' AND l."entityId" = t."id" AND l."action" = ${REMINDER[state].action} AND l."createdAt" >= sla."start")
      ORDER BY sla."due" LIMIT 200`;
    for (const { id } of due) if (await remind(id, state, c, now)) sent++;
  }
  return sent;
}

function remind(id: string, state: SlaFilter, c: SlaSettings, now: Date) {
  const r = REMINDER[state];
  return transaction(async (tx) => {
    const t = await lockTicket(tx, id, { deleted: 'allow' });
    const reopened = (await reopenTimes([id], tx)).get(id) ?? null;
    // Checked again under the lock: it may have changed, or another worker may have sent it.
    if (ticketSla(t, reopened, c, now)?.state !== state) return false;
    const start = new Date(clockStart(t, reopened, c));
    if (await tx.auditLog.findFirst({ where: { entityType: 'Ticket', entityId: id, action: r.action, createdAt: { gte: start } }, select: { id: true } })) return false;
    const dueAt = new Date(start.getTime() + c.targets[t.priority] * HOUR).toISOString();
    await audit(tx, SYSTEM, r.action, 'Ticket', { id, name: t.number }, { dueAt, Priority: PRIORITY_LABEL[t.priority], 'Assigned to': t.assignee?.name ?? 'Unassigned' });
    const assigners = (await usersWith(tx, 'tickets.view_all', 'tickets.assign')).map((u) => u.id);
    const to = state === 'overdue' ? [t.assigneeId, ...assigners] : (await workingAssignee(tx, t.assigneeId)) ? [t.assigneeId] : assigners;
    await notify(tx, SYSTEM, await ticketReaders(tx, id, to), { type: r.type, title: r.title, body: `${t.number} · ${t.subject} · ${t.customer.name}`, customerId: t.customerId, ticketId: id });
    return true;
  });
}

export function startSlaReminders(everyMs = 60_000) {
  const run = () => void sendSlaReminders().catch((e: unknown) => console.error('ticket deadline reminders', e instanceof Error ? e.message : e));
  run();
  const t = setInterval(run, everyMs);
  return () => clearInterval(t);
}
