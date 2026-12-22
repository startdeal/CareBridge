import { Prisma, prisma } from '../lib/prisma.ts';
import { AppError } from '../lib/errors.ts';
import type { DateRange } from '../lib/http.ts';

/**
 * Payment reporting for Admins: which payments match a period, and what was collected and refunded in it.
 *
 * Built on the existing records, without schema changes:
 * - a collection is dated by the payment's `paidAt` (set only when the money was received);
 * - a refund is dated by when it was recorded. Every refund (from CareBridge, the provider's dashboard or a webhook) is
 *   recorded with a `payment.refunded` audit entry holding the payment's refunded total at that moment, so each
 *   refund's own date and amount are the differences between those entries. A refunded amount without such an entry
 *   (none are expected) is dated by `refundedAt`, or else the payment's last change, so the figures always add up to
 *   the payment's `refundedAmount`.
 * - "Partially refunded" is not stored: it is a completed payment (SUCCESSFUL) with something refunded.
 */

/** Status filter values: the stored statuses plus the derived ones. SUCCESSFUL means paid, refunded in part or not. */
export const REPORT_STATUSES = ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'PENDING', 'FAILED', 'SUCCESSFUL'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export const statusWhere = (list: ReportStatus[]): Prisma.PaymentWhereInput => (!list.length ? {} : {
  OR: list.map((s): Prisma.PaymentWhereInput => s === 'PAID' ? { status: 'SUCCESSFUL', refundedAmount: 0 }
    : s === 'PARTIALLY_REFUNDED' ? { status: 'SUCCESSFUL', refundedAmount: { gt: 0 } }
    : { status: s }),
});
export const statusLabel = (p: { status: string; refundedAmount: Prisma.Decimal }) =>
  p.status === 'SUCCESSFUL' ? (p.refundedAmount.gt(0) ? 'Partially refunded' : 'Paid') : p.status === 'REFUNDED' ? 'Refunded' : p.status === 'PENDING' ? 'Pending' : 'Failed';

/** The most payments one report (or a date-filtered list) is worked out over; past it, a shorter period is asked for. */
export const REPORT_LIMIT = 20_000;

const reportSelect = {
  id: true, orderId: true, providerPaymentId: true, provider: true, mode: true, amount: true, currency: true, status: true,
  refundedAmount: true, paidAt: true, failedAt: true, refundedAt: true, createdAt: true, updatedAt: true, proposalId: true, ticketFeeId: true,
  customer: { select: { name: true } }, proposal: { select: { number: true } }, ticketFee: { select: { number: true } },
} satisfies Prisma.PaymentSelect;
type ReportPayment = Prisma.PaymentGetPayload<{ select: typeof reportSelect }>;
export type Refund = { at: Date; amount: Prisma.Decimal };

const ZERO = new Prisma.Decimal(0);
const within = (d: Date | null | undefined, r: DateRange) => !!d && (!r.gte || d >= r.gte) && (!r.lte || d <= r.lte);
const collected = (p: { status: string }) => p.status === 'SUCCESSFUL' || p.status === 'REFUNDED';

/** Each payment's refunds, oldest first, with their own dates and amounts (see above). */
async function refundsOf(pays: ReportPayment[]) {
  const out = new Map<string, Refund[]>();
  const refunded = pays.filter((p) => p.refundedAmount.gt(0));
  if (!refunded.length) return out;
  const subjects = [...new Set(refunded.map((p) => p.proposalId ?? p.ticketFeeId!))];
  const rows = await prisma.$queryRaw<{ orderId: string | null; total: string | null; at: Date }[]>`
    SELECT "details"->>'orderId' AS "orderId", "details"->>'refunded' AS "total", "createdAt" AS "at"
    FROM "AuditLog" WHERE "action" = 'payment.refunded' AND "entityId" IN (${Prisma.join(subjects)})
    ORDER BY "createdAt" ASC, "id" ASC`;
  const byOrder = new Map<string, { total: Prisma.Decimal; at: Date }[]>();
  for (const r of rows) {
    if (!r.orderId || r.total == null || !/^\d+(\.\d+)?$/.test(r.total)) continue;
    (byOrder.get(r.orderId) ?? byOrder.set(r.orderId, []).get(r.orderId)!).push({ total: new Prisma.Decimal(r.total), at: r.at });
  }
  for (const p of refunded) {
    const list: Refund[] = [];
    let so = ZERO;
    for (const e of byOrder.get(p.orderId) ?? []) {
      // Running totals: each refund is what the total grew by, never more than the payment's recorded refund.
      const total = Prisma.Decimal.min(e.total, p.refundedAmount);
      if (total.gt(so)) { list.push({ at: e.at, amount: total.sub(so) }); so = total; }
    }
    if (p.refundedAmount.gt(so)) list.push({ at: p.refundedAt ?? p.updatedAt, amount: p.refundedAmount.sub(so) });
    out.set(p.id, list);
  }
  return out;
}

export type ReportRow = ReportPayment & {
  label: string; refunds: Refund[];
  /** What is still held: the amount less everything refunded; nothing for pending or failed payments. */
  remaining: Prisma.Decimal;
  /** Received in the period (the whole amount, on its payment date); refunded in the period (by refund date). */
  collectedInPeriod: Prisma.Decimal; refundedInPeriod: Prisma.Decimal;
};
export type ReportTotal = { currency: string; mode: string; collected: string; refunded: string; net: string; successful: number; refundedPayments: number };

/**
 * The payments matching `where` and the period, newest first, with their figures, and the totals per currency and
 * mode (test money is never added to live money). With no period, everything counts.
 *
 * A payment belongs to the period when it was received in it, had a refund in it, or (never received) was started
 * or failed in it. Totals count only what happened in the period: collections by payment date, refunds by refund date.
 */
export async function paymentReport(where: Prisma.PaymentWhereInput, r: DateRange) {
  const dated = !!(r.gte || r.lte);
  const span = dated ? { ...(r.gte && { gte: r.gte }), ...(r.lte && { lte: r.lte }) } : undefined;
  // Candidates: anything with a date in the period, or a refund recorded in it (narrowed exactly below).
  let candidates: Prisma.PaymentWhereInput = {};
  if (span) {
    const orders = await prisma.$queryRaw<{ orderId: string }[]>`
      SELECT DISTINCT "details"->>'orderId' AS "orderId" FROM "AuditLog"
      WHERE "action" = 'payment.refunded' AND "details"->>'orderId' IS NOT NULL
      ${r.gte ? Prisma.sql`AND "createdAt" >= ${r.gte}` : Prisma.empty} ${r.lte ? Prisma.sql`AND "createdAt" <= ${r.lte}` : Prisma.empty}`;
    candidates = { OR: [{ paidAt: span }, { createdAt: span }, { failedAt: span }, { refundedAt: span }, { refundedAmount: { gt: 0 }, updatedAt: span }, { orderId: { in: orders.map((o) => o.orderId) } }] };
  }
  const pays = await prisma.payment.findMany({ where: { AND: [where, candidates] }, select: reportSelect, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: REPORT_LIMIT + 1 });
  if (pays.length > REPORT_LIMIT) throw new AppError(422, 'REPORT_TOO_LARGE', `More than ${REPORT_LIMIT.toLocaleString('en')} payments match. Choose a shorter period.`);
  const refunds = await refundsOf(pays);

  const rows: ReportRow[] = [];
  for (const p of pays) {
    const list = refunds.get(p.id) ?? [];
    const received = collected(p);
    const collectedInPeriod = received && (!dated || within(p.paidAt, r)) ? p.amount : ZERO;
    const refundedInPeriod = list.filter((x) => !dated || within(x.at, r)).reduce((s, x) => s.add(x.amount), ZERO);
    const matches = !dated || collectedInPeriod.gt(0) || refundedInPeriod.gt(0) || (!received && (within(p.createdAt, r) || within(p.failedAt, r)));
    if (!matches) continue;
    rows.push({ ...p, label: statusLabel(p), refunds: list, remaining: received ? p.amount.sub(p.refundedAmount) : ZERO, collectedInPeriod, refundedInPeriod });
  }

  const totals = new Map<string, { currency: string; mode: string; collected: Prisma.Decimal; refunded: Prisma.Decimal; successful: number; refundedPayments: number }>();
  for (const x of rows) {
    const k = `${x.currency}:${x.mode}`;
    const t = totals.get(k) ?? totals.set(k, { currency: x.currency, mode: x.mode, collected: ZERO, refunded: ZERO, successful: 0, refundedPayments: 0 }).get(k)!;
    t.collected = t.collected.add(x.collectedInPeriod);
    t.refunded = t.refunded.add(x.refundedInPeriod);
    if (x.collectedInPeriod.gt(0)) t.successful++;
    if (x.refundedInPeriod.gt(0)) t.refundedPayments++;
  }
  const summary: ReportTotal[] = [...totals.values()]
    .filter((t) => t.collected.gt(0) || t.refunded.gt(0) || t.successful || t.refundedPayments)
    .sort((a, b) => (a.mode === b.mode ? a.currency.localeCompare(b.currency) : a.mode === 'live' ? -1 : 1))
    .map((t) => ({ currency: t.currency, mode: t.mode, collected: t.collected.toFixed(2), refunded: t.refunded.toFixed(2), net: t.collected.sub(t.refunded).toFixed(2), successful: t.successful, refundedPayments: t.refundedPayments }));
  return { rows, summary };
}
