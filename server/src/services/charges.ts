// What a ticket costs and what is still to pay (docs/PAYMENTS.md, "Balance"). CareBridge is the authority: SocialSell
// asks for this and shows it, and an order is only ever made for what it says can be paid.
//
// Charges are kept apart, each with its own payments:
// - the fixed price of the catalogue service the customer chose (a TicketFee of kind FIXED_PRICE), approved by choosing it;
// - final quotations (proposals), once the customer accepted them;
// - additional fees staff added, once the customer approved them.
// A fee whose amount is part of a quotation's price (includedIn) is not charged beside that quotation.
//
// Outstanding is worked out per charge: its amount less what was successfully paid for it. A refund is the team's
// decision to give money back, so it is reported but never becomes due again.
import { REQUEST_TYPE_LABEL, type RequestType } from '@sscc/shared';
import { Prisma, type Tx } from '../lib/prisma.ts';
import { queuePaymentForInstallation } from '../webhooks/outbound.ts';
import { paymentSetup } from './payment-providers/index.ts';

type Decimal = Prisma.Decimal;
const ZERO = new Prisma.Decimal(0);
export const settledWhere = { status: { in: ['SUCCESSFUL', 'REFUNDED'] } } satisfies Prisma.PaymentWhereInput;

/** Statuses of a proposal that can be paid: accepted, and later. */
export const PAYABLE: ReadonlySet<string> = new Set(['ACCEPTED', 'IN_PROGRESS', 'DELIVERED']);
/** While a proposal is offered, accepted or paid, the fees inside its price are not charged separately. */
const COVERS = ['SENT', 'ACCEPTED', 'IN_PROGRESS', 'DELIVERED'] as const;
export const covers = (p: { status: string; deletedAt: Date | null; payments: unknown[] }) => p.payments.length > 0 || (!p.deletedAt && (COVERS as readonly string[]).includes(p.status));
export const includedInSelect = { select: { id: true, number: true, status: true, deletedAt: true, payments: { where: settledWhere, select: { id: true }, take: 1 } } } satisfies Prisma.TicketFee$includedInArgs;
/** The quotation that charges this fee instead, if one does now. */
export const coveredBy = (f: { includedIn: { id: string; number: string; status: string; deletedAt: Date | null; payments: unknown[] } | null }) => (f.includedIn && covers(f.includedIn) ? f.includedIn : null);
/** The same rule for lists and counts: fees charged on their own. */
export const notCoveredWhere = { OR: [{ includedInId: null }, { includedIn: { is: { payments: { none: settledWhere }, OR: [{ deletedAt: { not: null } }, { status: { notIn: [...COVERS] } }] } } }] } satisfies Prisma.TicketFeeWhereInput;

export type Described = { kind: 'proposal' | 'fee'; number: string; title: string };

/** The proposal or fee of a payment row, for messages. */
export const describe = (pay: { proposal: { number: string; title: string } | null; ticketFee: { number: string; name: string; ticket: { number: string } } | null }): Described =>
  pay.proposal ? { kind: 'proposal', number: pay.proposal.number, title: pay.proposal.title } : { kind: 'fee', number: pay.ticketFee!.number, title: `${pay.ticketFee!.name} (ticket ${pay.ticketFee!.ticket.number})` };
export const describeInclude = { proposal: { select: { number: true, title: true } }, ticketFee: { select: { number: true, name: true, ticket: { select: { number: true } } } } } as const;

/** Why nothing more is charged on a ticket, or null while it goes ahead. What was paid stays paid. */
export const ended = (t: { deletedAt: Date | null; rejectedAt: Date | null } | null) =>
  t?.deletedAt ? { code: 'TICKET_DELETED', message: 'The request was deleted, so nothing more is charged for it.' }
  : t?.rejectedAt ? { code: 'REQUEST_REJECTED', message: 'The request was rejected, so nothing more is charged for it.' } : null;

/**
 * Closes the open orders among these payments: they are no longer offered (a late capture is still recorded as paid).
 * An order for several charges closes as a whole.
 */
export async function closeOrders(tx: Tx, where: Prisma.PaymentWhereInput, reason: string) {
  const found = await tx.payment.findMany({ where: { AND: [where, { status: 'PENDING' }] }, select: { id: true, groupId: true } });
  const groups = found.flatMap((p) => p.groupId ?? []);
  const all = await tx.payment.findMany({ where: { status: 'PENDING', OR: [{ id: { in: found.map((p) => p.id) } }, { groupId: { in: groups } }] }, orderBy: { id: 'asc' }, select: { id: true } });
  for (const p of all) {
    await tx.payment.update({ where: { id: p.id }, data: { status: 'FAILED', failedAt: new Date(), failureReason: reason } });
    await queuePaymentForInstallation(tx, p.id); // SocialSell stops offering the checkout too
  }
}

/**
 * One change at a time to what a ticket charges. Orders, payments, decisions, fees and a rejection each touch several
 * of the same rows (its proposals, fees, payments and the ticket itself), in whatever order suits them; taking this
 * first, before any row, is what keeps them from blocking each other. It is let go when the transaction ends.
 */
export async function lockTicketCharges(tx: Tx, ticketIds: (string | null | undefined)[]) {
  for (const id of [...new Set(ticketIds)].sort()) if (id) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`charges:${id}`}, 0))`;
}
/** Locks a proposal for a change, with what its ticket charges. */
export async function lockProposal(tx: Tx, id: string) {
  await lockTicketCharges(tx, [(await tx.proposal.findUnique({ where: { id }, select: { ticketId: true } }))?.ticketId]);
  await tx.$queryRaw`SELECT "id" FROM "Proposal" WHERE "id" = ${id} FOR UPDATE`;
}
/** Locks what an order or a payment is for: these proposals and fees, or everything on a ticket. */
export async function lockCharges(tx: Tx, o: { proposalIds?: string[]; feeIds?: string[]; ticketId?: string }) {
  const { proposalIds = [], feeIds = [], ticketId = '' } = o;
  const of = await tx.$queryRaw<{ ticketId: string | null }[]>`SELECT "ticketId" FROM "Proposal" WHERE "id" = ANY(${proposalIds}) UNION SELECT "ticketId" FROM "TicketFee" WHERE "id" = ANY(${feeIds})`;
  const tickets = [ticketId, ...of.map((x) => x.ticketId ?? '')].filter(Boolean);
  await lockTicketCharges(tx, tickets);
  await tx.$queryRaw`SELECT "id" FROM "Proposal" WHERE "id" = ANY(${proposalIds}) OR "ticketId" = ${ticketId} ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "Ticket" WHERE "id" = ANY(${tickets}) ORDER BY "id" FOR KEY SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "TicketFee" WHERE "id" = ANY(${feeIds}) OR "ticketId" = ${ticketId} ORDER BY "id" FOR UPDATE`;
}

// ---------- The balance ----------
export type ChargeKind = 'fixed_price' | 'quotation' | 'additional_fee';
/**
 * due: approved and unpaid. awaiting_approval: the customer has not agreed yet. included: charged by the quotation it is
 * part of. not_charged: the request was rejected or deleted. review: paid, but not for the amount it is now.
 */
export type ChargeState = 'due' | 'paid' | 'partially_refunded' | 'refunded' | 'review' | 'awaiting_approval' | 'declined' | 'included' | 'not_charged';
interface Charge {
  kind: ChargeKind; proposalId: string | null; feeId: string | null; number: string; title: string;
  amount: Decimal; currency: string; paid: Decimal; refunded: Decimal; outstanding: Decimal;
  state: ChargeState; includedIn: { id: string; number: string } | null;
}
export interface Reason { code: string; message: string }

const paymentSelect = { select: { status: true, amount: true, refundedAmount: true } } as const;
const feeSelect = { id: true, number: true, kind: true, name: true, amount: true, currency: true, status: true, approval: true, includedIn: includedInSelect, payments: paymentSelect } satisfies Prisma.TicketFeeSelect;
const proposalSelect = { id: true, number: true, title: true, estimatedPrice: true, currency: true, status: true, deletedAt: true, payments: paymentSelect } satisfies Prisma.ProposalSelect;
const ticketSelect = {
  requestType: true, deletedAt: true, rejectedAt: true,
  fees: { select: feeSelect, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  // Drafts, and proposals that were never sent, are not the customer's to see.
  proposals: { where: { sentAt: { not: null }, status: { not: 'DRAFT' } }, select: proposalSelect, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
} satisfies Prisma.TicketSelect;
type Loaded = { requestType: RequestType | null; deletedAt: Date | null; rejectedAt: Date | null; fees: Prisma.TicketFeeGetPayload<{ select: typeof feeSelect }>[]; proposals: Prisma.ProposalGetPayload<{ select: typeof proposalSelect }>[] };

const sum = (list: Decimal[]) => list.reduce((s, x) => s.add(x), ZERO);
/** A charge that was paid keeps what was paid, whatever happens to it later. `live`: it still counts with its own amount. */
function settle(amount: Decimal, pays: { status: string; amount: Decimal; refundedAmount: Decimal }[], live: boolean) {
  const done = pays.filter((p) => p.status === 'SUCCESSFUL' || p.status === 'REFUNDED');
  if (!done.length) return null;
  const paid = sum(done.map((p) => p.amount)), refunded = sum(done.map((p) => p.refundedAmount));
  const gone = done.every((p) => p.status === 'REFUNDED');
  const outstanding = live && !gone ? Prisma.Decimal.max(ZERO, amount.sub(paid)) : ZERO;
  const state: ChargeState = outstanding.gt(0) ? 'review' : gone ? 'refunded' : refunded.gt(0) ? 'partially_refunded' : 'paid';
  return { amount: live ? amount : paid, paid, refunded, outstanding, state };
}

function chargesOf(t: Loaded): Charge[] {
  const over = !!ended(t), out: Charge[] = [];
  const unpaid = { paid: ZERO, refunded: ZERO, outstanding: ZERO };
  for (const f of t.fees) {
    const live = f.status === 'OPEN', cover = coveredBy(f), done = settle(f.amount, f.payments, live && !over);
    // Cancelled by the team: gone, unless it was paid. Declined by the customer: kept, to show their answer.
    if (!done && !live && f.approval !== 'DECLINED') continue;
    const state: ChargeState = !live ? 'declined' : cover ? 'included' : over ? 'not_charged' : f.approval === 'APPROVED' ? 'due' : 'awaiting_approval';
    out.push({
      kind: f.kind === 'FIXED_PRICE' ? 'fixed_price' : 'additional_fee', proposalId: null, feeId: f.id, number: f.number, title: f.name, currency: f.currency,
      includedIn: cover && !done ? { id: cover.id, number: cover.number } : null,
      ...(done ?? { ...unpaid, amount: f.amount, state, ...(state === 'due' && { outstanding: f.amount }) }),
    });
  }
  for (const p of t.proposals) {
    const amount = p.estimatedPrice ?? ZERO, live = !p.deletedAt && PAYABLE.has(p.status), done = settle(amount, p.payments, live && !over);
    if (!done && (p.deletedAt || amount.lte(0) || !(live || p.status === 'SENT'))) continue;
    const state: ChargeState = over ? 'not_charged' : live ? 'due' : 'awaiting_approval';
    out.push({
      kind: 'quotation', proposalId: p.id, feeId: null, number: p.number, title: p.title, currency: p.currency, includedIn: null,
      ...(done ?? { ...unpaid, amount, state, ...(state === 'due' && { outstanding: amount }) }),
    });
  }
  const order: ChargeKind[] = ['fixed_price', 'quotation', 'additional_fee'];
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/** Why there is nothing to pay now, the most useful reason first. */
function nothingToPay(t: Loaded, charges: Charge[]): Reason {
  const has = (state: ChargeState, kind?: ChargeKind) => charges.some((c) => c.state === state && (kind ? c.kind === kind : true));
  const over = ended(t);
  if (over) return over;
  if (has('review')) return { code: 'TEAM_REVIEW', message: 'A payment does not match what is charged now. The team has to settle it before anything more can be paid.' };
  if (charges.some((c) => c.state === 'awaiting_approval' && c.kind === 'additional_fee')) return { code: 'FEE_APPROVAL_REQUIRED', message: 'An additional fee is waiting for the customer\'s approval. Nothing is charged for it before.' };
  if (has('awaiting_approval', 'quotation')) return { code: 'QUOTATION_PENDING', message: 'A final quotation is waiting for the customer\'s decision. Nothing is charged for it before it is accepted.' };
  if (charges.some((c) => c.paid.gt(0))) return { code: 'ALREADY_PAID', message: 'Everything approved so far is paid.' };
  if (t.proposals.some((p) => p.status === 'REJECTED' && !p.deletedAt)) return { code: 'QUOTATION_REJECTED', message: 'The final quotation was rejected, so nothing is charged. The team can send a new one.' };
  if (has('declined')) return { code: 'FEE_DECLINED', message: 'The additional fee was declined, so nothing is charged.' };
  if (t.requestType === 'SERVICE_REQUEST') return { code: 'AWAITING_QUOTATION', message: 'This service has no fixed price to pay. The team sends a final quotation first.' };
  if (t.requestType === 'UPDATE_REQUEST') return { code: 'NO_APPROVED_CHARGE', message: 'An update request costs nothing by itself. Additional work is charged only through an accepted quotation or an approved fee.' };
  return { code: 'NO_CHARGE', message: `${t.requestType ? REQUEST_TYPE_LABEL[t.requestType] : 'This'} has nothing to pay.` };
}

export type Balance = Awaited<ReturnType<typeof balanceOf>>;
/** The balance of a ticket or, for a proposal without a ticket, of that proposal alone. */
export async function balanceOf(tx: Tx, o: { ticketId: string } | { proposalId: string }) {
  const t: Loaded = 'ticketId' in o ? await tx.ticket.findUniqueOrThrow({ where: { id: o.ticketId }, select: ticketSelect })
    : { requestType: null, deletedAt: null, rejectedAt: null, fees: [], proposals: await tx.proposal.findMany({ where: { id: o.proposalId }, select: proposalSelect }) };
  const charges = chargesOf(t), due = charges.filter((c) => c.state === 'due');
  const counted = charges.filter((c) => !['awaiting_approval', 'declined', 'included', 'not_charged'].includes(c.state));
  // Amounts in different currencies are never added together: the first one that can be paid leads.
  const currency = (due[0] ?? counted[0] ?? charges[0])?.currency ?? null;
  const totals = [...new Set([...(currency ? [currency] : []), ...counted.map((c) => c.currency)])].map((cur) => {
    const list = counted.filter((c) => c.currency === cur), of = (k: 'amount' | 'paid' | 'refunded' | 'outstanding') => sum(list.map((c) => c[k]));
    return { currency: cur, charged: of('amount'), paid: of('paid'), refunded: of('refunded'), outstanding: of('outstanding'), payableNow: sum(due.filter((c) => c.currency === cur).map((c) => c.amount)) };
  });
  const setup = paymentSetup().ready;
  const reason: Reason | null = !due.length ? nothingToPay(t, charges)
    : setup ? null : { code: 'PAYMENTS_NOT_CONFIGURED', message: 'Online payment is not set up at the moment.' };
  return { requestType: t.requestType, charges, currency, totals, parts: due.filter((c) => c.currency === currency), reason };
}

const CHARGE_REASON: Partial<Record<ChargeState, string>> = {
  paid: 'ALREADY_PAID', partially_refunded: 'ALREADY_PAID', refunded: 'REFUNDED', review: 'TEAM_REVIEW', declined: 'DECLINED', included: 'INCLUDED_IN_QUOTATION',
};
/** The balance for SocialSell and for staff: the same figures. Amounts are strings with two decimals. */
export function presentBalance(b: Balance) {
  const main = b.totals[0], money = (d: Decimal | undefined) => (d ?? ZERO).toFixed(2);
  const ready = !b.reason;
  const row = (t: Balance['totals'][number]) => ({ currency: t.currency, charged: money(t.charged), paid: money(t.paid), refunded: money(t.refunded), outstanding: money(t.outstanding), payableNow: money(ready ? t.payableNow : ZERO) });
  return {
    requestType: b.requestType, eligible: ready, reason: b.reason,
    currency: b.currency, charged: money(main?.charged), paid: money(main?.paid), refunded: money(main?.refunded), outstanding: money(main?.outstanding), payableNow: money(ready ? main?.payableNow : ZERO),
    /** More than one charge can be paid now, with one order. */
    combined: ready && b.parts.length > 1,
    charges: b.charges.map((c) => ({
      kind: c.kind, proposalId: c.proposalId, feeId: c.feeId, number: c.number, title: c.title, amount: money(c.amount), currency: c.currency,
      paid: money(c.paid), refunded: money(c.refunded), outstanding: money(c.outstanding), state: c.state, payable: ready && c.state === 'due',
      reason: c.state === 'due' ? (ready ? null : b.reason!.code) : c.state === 'awaiting_approval' ? (c.kind === 'quotation' ? 'QUOTATION_PENDING' : 'FEE_APPROVAL_REQUIRED') : c.state === 'not_charged' ? b.reason?.code ?? null : CHARGE_REASON[c.state] ?? null,
      includedIn: c.includedIn && { proposalId: c.includedIn.id, proposalNumber: c.includedIn.number },
    })),
    otherCurrencies: b.totals.slice(1).map(row),
  };
}
