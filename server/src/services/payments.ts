// Payments (docs/PAYMENTS.md), whatever the provider, for two things a customer can pay:
// - an accepted proposal (a final quotation); the amount is the proposal's own price;
// - a ticket fee: the fixed price of the service they chose, or an additional fee staff added; the amount is the fee's.
// Several of them on one ticket can also be paid with one order (payment-groups.ts). What may be paid at all is
// decided in charges.ts.
// The provider (mock or Razorpay, test or live) comes from the settings through payment-providers/; nothing here
// names one, and both kinds of payment go through the same workflow.
//
// - Secrets stay here. SocialSell asks for an order and receives only what a browser checkout needs: the provider,
//   its public key, the order ID, the amount and currency, and the checkout options (which payment methods to show).
// - Paying never changes the proposal's or the ticket's status: a paid proposal is not "delivered", a paid ticket is
//   not "completed".
// - The outcome is never taken from the browser: a payment counts as successful only once the provider confirms a
//   signed checkout result (reading the payment back from the provider), or sends a signed webhook.
// - Duplicates: one pending order per proposal or fee (unique indexes), a failed order is reused for the next
//   attempt, each provider payment ID is recorded once, and each webhook event is applied once.
// - Isolation: SocialSell can only reach the proposals and fees of its own installation's customers, and only for
//   the person and ticket it names.
import { createHash } from 'node:crypto';
import { config } from '../config.ts';
import { conflict, AppError } from '../lib/errors.ts';
import { exponent } from '../lib/money.ts';
import { prisma, Prisma, type Tx } from '../lib/prisma.ts';
import { ownProposal } from '../webhooks/handlers.ts';
import { failedWhere, queuePaymentForInstallation, realId, REPLACED, waitsForRetry } from '../webhooks/outbound.ts';
import { balanceOf, closeOrders, coveredBy, describe, describeInclude, ended, includedInSelect, lockCharges, notCoveredWhere, PAYABLE, presentBalance, settledWhere as settled, type Described } from './charges.ts';
import type { Actor } from './context.ts';
import { approveFee } from './fees.ts';
import { claimedRefund, findGroup, recordGroup, recordGroupRefunded } from './payment-groups.ts';
import { activeProvider, paymentSetup, providerFor, type PaymentProvider, type ProviderPayment, type WebhookEvent, type WebhookNews } from './payment-providers/index.ts';
import { mockCheckoutSuccess, mockWebhook } from './payment-providers/mock.ts';
import { alertAdmins } from './alerts.ts';
import { addActivity, audit, notify } from './records.ts';
import { usersWith } from './roles.ts';

const LABEL: Record<string, string> = { MOCK: 'Mock payments', RAZORPAY: 'Razorpay' };
const label = (provider: string) => LABEL[provider] ?? provider;
const system = (provider: string): Actor => ({ type: 'SYSTEM', id: null, name: label(provider) });

/**
 * Paid and unpaid, from the payment records alone (dashboard and lists). Paid: a SUCCESSFUL (verified) payment.
 * Unpaid: can be paid now and has no successful or refunded payment, whether its payment is pending, failed or not
 * started. A refunded one is neither. Proposal status and payment status stay separate: a sent proposal is not
 * payable until accepted, and nothing here is counted from a status alone. What is no longer charged (a rejected or
 * deleted ticket, a fee inside a quotation's price) is not unpaid.
 */
export const PAYMENT_FILTERS = ['paid', 'unpaid'] as const;
export type PaymentFilter = (typeof PAYMENT_FILTERS)[number];
export const proposalPaymentWhere = (f: PaymentFilter): Prisma.ProposalWhereInput => f === 'paid'
  ? { payments: { some: { status: 'SUCCESSFUL' } } }
  : { status: { in: ['ACCEPTED', 'IN_PROGRESS', 'DELIVERED'] }, estimatedPrice: { gt: 0 }, payments: { none: settled }, OR: [{ ticketId: null }, { ticket: { is: { deletedAt: null, rejectedAt: null } } }] };
export const feePaymentWhere = (f: PaymentFilter): Prisma.TicketFeeWhereInput => f === 'paid'
  ? { payments: { some: { status: 'SUCCESSFUL' } } }
  : { AND: [{ status: 'OPEN', ticket: { deletedAt: null, rejectedAt: null }, payments: { none: settled } }, notCoveredWhere] };

// Provider amounts are in the currency's smallest unit.
export const toMinor = (amount: Prisma.Decimal, currency: string) => amount.mul(10 ** exponent(currency)).toDecimalPlaces(0).toNumber();
export const fromMinor = (minor: number, currency: string) => new Prisma.Decimal(minor).div(10 ** exponent(currency));
export const money = (amount: Prisma.Decimal, currency: string) => `${currency} ${amount.toFixed(exponent(currency))}`;

export const paymentsEnabled = () => paymentSetup().ready;

/** What SocialSell names when it asks about a payment: one proposal, or one ticket fee. */
export interface PaymentRef { proposalId?: string; feeId?: string; requesterId?: string; ticketId?: string }

/** What a payment is for, as the workflow needs it. */
export interface Subject {
  kind: 'proposal' | 'fee';
  id: string;
  /** SP-2026-00001 or SF-2026-00001. */
  number: string;
  title: string;
  customerId: string;
  customerName: string;
  ticketId: string | null;
  amount: Prisma.Decimal | null;
  currency: string;
}
const subjectWhere = (s: Pick<Subject, 'kind' | 'id'>) => (s.kind === 'proposal' ? { proposalId: s.id } : { ticketFeeId: s.id });

/**
 * A fee applied to a ticket this installation sent, locked for the call. The ticket's own person and SocialSell
 * ticket must match when SocialSell names them. Nothing else can be reached.
 */
export async function ownFee(tx: Tx, installationId: string, d: PaymentRef) {
  await lockCharges(tx, { feeIds: [d.feeId!] });
  const f = await tx.ticketFee.findUnique({
    where: { id: d.feeId },
    include: { includedIn: includedInSelect, ticket: { select: { id: true, number: true, installationId: true, sourceTicketId: true, deletedAt: true, rejectedAt: true, customerId: true, customer: { select: { name: true, sourceUserId: true, installationId: true } } } } },
  });
  if (!f || !f.ticket.sourceTicketId || f.ticket.installationId !== installationId || f.ticket.customer.installationId !== installationId) {
    throw new AppError(404, 'FEE_NOT_FOUND', 'No fee with this ID was sent to this installation.');
  }
  if (d.requesterId !== undefined && f.ticket.customer.sourceUserId !== d.requesterId) throw new AppError(403, 'NOT_OWNER', 'This fee belongs to a different person.');
  if (d.ticketId !== undefined && d.ticketId !== f.ticket.sourceTicketId) throw new AppError(403, 'NOT_OWNER', 'This fee was not applied to this ticket.');
  return f;
}

/** The proposal or fee SocialSell named, checked to be its own. `forPayment` also checks it can be paid now. */
async function ownSubject(tx: Tx, installationId: string, d: PaymentRef, forPayment = false): Promise<Subject> {
  if (d.feeId) {
    const f = await ownFee(tx, installationId, d);
    if (forPayment) {
      if (f.status === 'CANCELLED') throw conflict(`Fee ${f.number} was cancelled by the team and can no longer be paid.`, 'FEE_CANCELLED');
      const cover = coveredBy(f);
      if (cover) throw conflict(`Fee ${f.number} is part of quotation ${cover.number}, so it is not paid separately.`, 'FEE_CANCELLED');
      if (f.ticket.deletedAt) throw conflict(`Ticket ${f.ticket.number} was deleted, so its fee can no longer be paid.`, 'TICKET_DELETED');
      if (f.ticket.rejectedAt) throw conflict(`Ticket ${f.ticket.number} was rejected, so its fee is not charged.`, 'REQUEST_REJECTED');
    }
    return { kind: 'fee', id: f.id, number: f.number, title: `${f.name} (ticket ${f.ticket.number})`, customerId: f.ticket.customerId, customerName: f.ticket.customer.name, ticketId: f.ticketId, amount: f.amount, currency: f.currency };
  }
  const own = await ownProposal(tx, installationId, d as PaymentRef & { proposalId: string });
  await lockCharges(tx, { proposalIds: [own.id] });
  const p = await tx.proposal.findUniqueOrThrow({ where: { id: own.id }, include: { ticket: { select: { deletedAt: true, rejectedAt: true } } } });
  if (forPayment) {
    if (p.deletedAt) throw conflict(`Proposal ${p.number} was withdrawn by the team and can no longer be paid.`, 'PROPOSAL_DELETED');
    if (!PAYABLE.has(p.status)) throw conflict(`Proposal ${p.number} can only be paid once it is accepted.`, 'PROPOSAL_NOT_ACCEPTED');
    if (p.estimatedPrice == null || p.estimatedPrice.lte(0)) throw conflict(`Proposal ${p.number} has no amount to pay.`, 'NO_AMOUNT');
    const over = ended(p.ticket);
    if (over) throw conflict(`Proposal ${p.number} can no longer be paid. ${over.message}`, over.code);
  }
  return { kind: 'proposal', id: p.id, number: p.number, title: p.title, customerId: p.customerId, customerName: own.customer.name, ticketId: p.ticketId, amount: p.estimatedPrice, currency: p.currency };
}

export type PaymentRow = { id: string; provider: string; mode: string; orderId: string; providerPaymentId: string | null; amount: Prisma.Decimal; currency: string; status: string; method: string | null; bank: string | null; failureReason: string; paidAt: Date | null; updatedAt: Date };
/** Locks payments for a change, what they are for first. */
export async function lockPayments(tx: Tx, where: Prisma.PaymentWhereInput) {
  const refs = await tx.payment.findMany({ where, select: { id: true, proposalId: true, ticketFeeId: true } });
  await lockCharges(tx, { proposalIds: refs.flatMap((r) => r.proposalId ?? []), feeIds: refs.flatMap((r) => r.ticketFeeId ?? []) });
  await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ANY(${refs.map((r) => r.id)}) ORDER BY "id" FOR UPDATE`;
}

/** What a browser needs to open a provider's checkout. Public values only. */
export function checkoutSetup(pay: { provider: string; mode: string }) {
  const provider = pay.provider.toLowerCase();
  let keyId: string | null = null, checkoutOptions: Record<string, unknown> | null = null;
  try {
    const p = providerFor(provider, pay.mode);
    keyId = p.publicKey;
    checkoutOptions = p.checkoutOptions(config.payments.methods);
  } catch { /* settings changed: no checkout for this one */ }
  return { provider, mode: pay.mode, keyId, checkoutOptions };
}

/** What SocialSell needs to open the provider's checkout, and nothing else. */
export function checkout(pay: PaymentRow, s: Described) {
  return {
    paymentId: pay.id, status: pay.status, ...checkoutSetup(pay),
    orderId: realId(pay.orderId), providerPaymentId: realId(pay.providerPaymentId), amount: pay.amount.toFixed(2), amountMinor: toMinor(pay.amount, pay.currency), currency: pay.currency,
    kind: s.kind, reference: s.number, ...(s.kind === 'proposal' ? { proposalNumber: s.number } : { feeNumber: s.number }),
    description: `${s.number}: ${s.title}`.slice(0, 255), method: pay.method, bank: pay.bank,
    failureReason: pay.failureReason || null, paidAt: pay.paidAt, updatedAt: pay.updatedAt,
  };
}
export const sameSetup = (pay: { provider: string; mode: string }, pr: PaymentProvider) => pay.provider === pr.name.toUpperCase() && pay.mode === pr.mode;

/**
 * SocialSell's customer wants to pay an accepted proposal or a ticket fee: the order to pay, made once. The proposal
 * or fee is locked for the whole call, so two clicks never make two orders. Refused when it is not this
 * installation's customer's, cannot be paid (not accepted, cancelled, deleted, no price) or is already paid.
 */
export async function orderForInstallation(installationId: string, d: PaymentRef) {
  const provider = activeProvider();
  return prisma.$transaction(async (tx) => orderFor(tx, provider, installationId, await ownSubject(tx, installationId, d, true)), { timeout: 30_000, maxWait: 10_000 });
}

/** The order for one proposal or fee, already checked and locked. */
export async function orderFor(tx: Tx, provider: PaymentProvider, installationId: string, s: Subject) {
    const payments = await tx.payment.findMany({ where: subjectWhere(s), orderBy: { createdAt: 'desc' } });
    const what = s.kind === 'proposal' ? `Proposal ${s.number}` : `Fee ${s.number}`;
    const paid = payments.find((x) => x.status === 'SUCCESSFUL' || x.status === 'REFUNDED');
    if (paid) throw new AppError(409, 'ALREADY_PAID', `${what} is already paid.`, { payment: checkout(paid, s) });
    // An additional fee is collected only with the customer's approval. Pressing Pay on this one fee, whose name and
    // amount they see, is that approval where they were not asked before; it is recorded before anything is ordered.
    if (s.kind === 'fee') await approveFee(tx, { type: 'CUSTOMER', id: null, name: s.customerName }, s.id, 'by choosing to pay it');
    const amount = s.amount!, currency = s.currency;
    // The same order again for a retry (providers allow several attempts on one order) unless the amount or the
    // payment settings changed.
    const reuse = payments.find((x) => !x.groupId && (x.status === 'PENDING' || x.status === 'FAILED') && x.amount.equals(amount) && x.currency === currency && sameSetup(x, provider));
    for (const stale of payments.filter((x) => x.status === 'PENDING' && x.id !== reuse?.id)) {
      const why = !sameSetup(stale, provider) ? 'Replaced: the payment settings changed' : stale.groupId ? 'Replaced: paid separately instead' : `Replaced: the ${s.kind === 'proposal' ? 'proposal' : 'fee'} amount changed`;
      await closeOrders(tx, { id: stale.id }, why);
    }
    if (reuse) {
      if (reuse.status === 'PENDING') return checkout(reuse, s);
      const again = await tx.payment.update({ where: { id: reuse.id }, data: { status: 'PENDING', installationId } });
      await queuePaymentForInstallation(tx, again.id);
      return checkout(again, s);
    }
    const notes: Record<string, string> = s.kind === 'proposal' ? { proposalId: s.id, proposalNumber: s.number } : { feeId: s.id, feeNumber: s.number };
    // Razorpay wants a unique receipt per order: the number for the first order, then number-2, number-3, ... for
    // a new order after the amount or the payment settings changed.
    const receipt = payments.length ? `${s.number}-${payments.length + 1}` : s.number;
    const order = await provider.createOrder({ amountMinor: toMinor(amount, currency), currency, receipt, notes });
    if (order.amountMinor !== toMinor(amount, currency) || order.currency !== currency) throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', `${provider.label} made an order for a different amount.`);
    const pay = await tx.payment.create({ data: { ...subjectWhere(s), ticketId: s.ticketId, customerId: s.customerId, provider: provider.name.toUpperCase(), mode: provider.mode, orderId: order.id, amount, currency, installationId } });
    await addActivity(tx, { type: 'CUSTOMER', id: null, name: s.customerName }, { customerId: s.customerId, ticketId: s.ticketId, proposalId: s.kind === 'proposal' ? s.id : null, type: 'PAYMENT_STARTED', summary: `Payment of ${money(amount, currency)} started for ${s.number} (${provider.label}${provider.mode === 'test' ? ', test mode' : ''}, order ${order.id})` });
    await queuePaymentForInstallation(tx, pay.id);
    return checkout(pay, s);
}

export type Outcome =
  | { kind: 'captured'; providerPaymentId: string; amountMinor: number; currency: string; method?: string | null; bank?: string | null }
  | { kind: 'failed'; providerPaymentId: string | null; reason: string }
  | { kind: 'refunds'; refundedMinor: number };

/** Applies what the provider said about a payment. Safe to call again with the same news: a repeat changes nothing. */
export async function record(tx: Tx, paymentId: string, o: Outcome) {
  await lockPayments(tx, { id: paymentId });
  const pay = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    include: {
      proposal: { select: { number: true, title: true, createdById: true, status: true, deletedAt: true, estimatedPrice: true, currency: true } },
      ticketFee: { select: { number: true, name: true, createdById: true, status: true, amount: true, currency: true, includedIn: includedInSelect, ticket: { select: { number: true, deletedAt: true, rejectedAt: true } } } },
      ticket: { select: { deletedAt: true, rejectedAt: true } },
    },
  });
  const s = describe(pay);
  const ids = { customerId: pay.customerId, ticketId: pay.ticketId, proposalId: pay.proposalId };
  const [entityType, entity] = pay.proposalId ? ['Proposal', { id: pay.proposalId, name: s.number }] : ['TicketFee', { id: pay.ticketFeeId!, name: s.number }];
  const at = new Date();
  const SYSTEM = system(pay.provider), name = label(pay.provider);
  if (o.kind === 'captured') {
    if (pay.status === 'SUCCESSFUL' || pay.status === 'REFUNDED') return 'already_recorded';
    if (o.amountMinor !== toMinor(pay.amount, pay.currency) || o.currency !== pay.currency) {
      // Never recorded as paid for a different amount; left for a person to check.
      console.error(`[payments] ${s.number}: ${name} payment ${o.providerPaymentId} was ${o.amountMinor} ${o.currency}, the order ${toMinor(pay.amount, pay.currency)} ${pay.currency}.`);
      const failureReason = `${name} reported a different amount (${fromMinor(o.amountMinor, o.currency).toFixed()} ${o.currency}); check it with the provider.`;
      await tx.payment.update({ where: { id: pay.id }, data: { failureReason } });
      // The provider may report the same payment many times: Admins are told once.
      if (failureReason !== pay.failureReason) await alertAdmins(tx, { title: `Payment for ${s.number} needs checking`, body: `${name} reported ${fromMinor(o.amountMinor, o.currency).toFixed()} ${o.currency}, not ${money(pay.amount, pay.currency)}. It is not recorded as paid; check it with the provider.`, ...ids }, [], 'PAYMENT_MISMATCH');
      return 'amount_mismatch';
    }
    const other = await tx.payment.findUnique({ where: { providerPaymentId: o.providerPaymentId }, select: { id: true } });
    if ((other && other.id !== pay.id) || (!pay.groupId && (await tx.paymentGroup.count({ where: { providerPaymentId: o.providerPaymentId } })))) return 'payment_on_another_order';
    // The money was taken, so it is always recorded. A late capture on an order that was replaced, or for a proposal or
    // fee that was cancelled, withdrawn, repriced or paid by another order meanwhile, is marked for an Admin to refund.
    const review = await lateCaptureIssue(tx, pay);
    await tx.payment.update({ where: { id: pay.id }, data: { status: 'SUCCESSFUL', providerPaymentId: o.providerPaymentId, paidAt: at, failureReason: review ? `Needs review: ${review}` : '', ...(o.method ? { method: o.method, bank: o.bank ?? null } : {}) } });
    await addActivity(tx, SYSTEM, { ...ids, type: 'PAYMENT_RECEIVED', summary: `Payment of ${money(pay.amount, pay.currency)} received for ${s.number} (${name}${pay.mode === 'test' ? ', test mode' : ''}, ${realId(o.providerPaymentId)}${pay.groupId ? ', part of one payment' : ''})${review ? `. Needs review: ${review}` : ''}` });
    if (review) console.warn(`[payments] ${s.number}: payment ${realId(o.providerPaymentId)} needs review: ${review}`);
    await audit(tx, SYSTEM, 'payment.received', entityType, entity, { provider: pay.provider, mode: pay.mode, orderId: pay.orderId, paymentId: realId(o.providerPaymentId), amount: pay.amount.toFixed(2), currency: pay.currency });
    const managers = (await usersWith(tx, 'services.manage', 'customers.view_all')).map((u) => u.id);
    const ticket = pay.ticketId ? await tx.ticket.findUnique({ where: { id: pay.ticketId }, select: { assigneeId: true } }) : null;
    // Whoever made the proposal or fee, and the person on the ticket, are told only if payments are theirs to see.
    const seesPayments = new Set((await usersWith(tx, 'services.view')).map((u) => u.id));
    const involved = [pay.proposal?.createdById ?? pay.ticketFee?.createdById, ticket?.assigneeId].filter((id) => !!id && seesPayments.has(id));
    await notify(tx, SYSTEM, [...involved, ...managers], { type: 'PAYMENT_RECEIVED', title: review ? 'Payment received: needs review' : 'Payment received', body: `${s.number} · ${money(pay.amount, pay.currency)}${pay.mode === 'test' ? ' (test)' : ''}${review ? ` · ${review}` : ''}`, ...ids });
  } else if (o.kind === 'failed') {
    if (pay.status !== 'PENDING') return 'not_pending';
    await tx.payment.update({ where: { id: pay.id }, data: { status: 'FAILED', failedAt: at, failureReason: o.reason.slice(0, 500), providerPaymentId: pay.providerPaymentId } });
    await addActivity(tx, SYSTEM, { ...ids, type: 'PAYMENT_FAILED', summary: `Payment for ${s.number} failed: ${o.reason.slice(0, 300)}` });
  } else {
    // The total the provider has refunded so far (absolute, so a repeat or a late event cannot count it twice).
    const refunded = Prisma.Decimal.min(fromMinor(o.refundedMinor, pay.currency), pay.amount);
    if (refunded.lte(pay.refundedAmount)) return 'already_recorded';
    const full = refunded.gte(pay.amount);
    await tx.payment.update({ where: { id: pay.id }, data: { refundedAmount: refunded, ...(full ? { status: 'REFUNDED', refundedAt: at, failureReason: '' } : {}) } });
    await addActivity(tx, SYSTEM, { ...ids, type: 'PAYMENT_REFUNDED', summary: `${full ? 'Payment refunded' : 'Part of the payment refunded'} for ${s.number}: ${money(refunded, pay.currency)}` });
    await audit(tx, SYSTEM, 'payment.refunded', entityType, entity, { provider: pay.provider, mode: pay.mode, orderId: pay.orderId, refunded: refunded.toFixed(2), currency: pay.currency });
  }
  await queuePaymentForInstallation(tx, pay.id);
  return 'recorded';
}

type LatePay = {
  id: string; amount: Prisma.Decimal; currency: string; proposalId: string | null; ticketFeeId: string | null;
  proposal: { status: string; deletedAt: Date | null; estimatedPrice: Prisma.Decimal | null; currency: string } | null;
  ticketFee: { status: string; amount: Prisma.Decimal; currency: string; includedIn: Parameters<typeof coveredBy>[0]['includedIn'] } | null;
  ticket: { deletedAt: Date | null; rejectedAt: Date | null } | null;
};
/** Why a captured payment should not simply count as this proposal's or fee's payment, or '' when it is fine. */
async function lateCaptureIssue(tx: Tx, pay: LatePay) {
  const other = await tx.payment.findFirst({ where: { id: { not: pay.id }, status: { in: ['SUCCESSFUL', 'REFUNDED'] }, ...(pay.proposalId ? { proposalId: pay.proposalId } : { ticketFeeId: pay.ticketFeeId }) }, select: { orderId: true } });
  if (other) return `it was already paid by order ${realId(other.orderId)}; refund one of the two payments.`;
  const now = (amount: Prisma.Decimal | null, currency: string) => (amount == null || !amount.equals(pay.amount) || currency !== pay.currency ? `the amount is now ${amount == null ? 'not set' : money(amount, currency)}, not ${money(pay.amount, pay.currency)}; refund or settle the difference.` : '');
  if (pay.ticket?.rejectedAt && !pay.ticket.deletedAt) return 'the request was rejected before the payment completed; refund it or agree the next step with the customer.';
  if (pay.proposal) {
    const p = pay.proposal;
    if (p.deletedAt) return 'the proposal was withdrawn before the payment completed; refund it or agree the next step with the customer.';
    if (!PAYABLE.has(p.status)) return `the proposal is ${p.status.toLowerCase().replace('_', ' ')} now; refund it or agree the next step with the customer.`;
    return now(p.estimatedPrice, p.currency);
  }
  const f = pay.ticketFee!;
  if (f.status === 'CANCELLED') return 'the fee was cancelled before the payment completed; refund it or agree the next step with the customer.';
  const cover = coveredBy(f);
  if (cover) return `the fee is part of quotation ${cover.number} now; refund it, or that quotation charges it a second time.`;
  if (pay.ticket?.deletedAt) return 'the ticket was deleted before the payment completed; refund it or agree the next step with the customer.';
  return now(f.amount, f.currency);
}

export const outcomeOf = (pp: ProviderPayment): Outcome | null =>
  pp.status === 'failed' ? { kind: 'failed', providerPaymentId: pp.id, reason: pp.error || 'The payment failed.' }
  : pp.status === 'captured' || pp.status === 'refunded' || pp.refundedMinor > 0 ? { kind: 'captured', providerPaymentId: pp.id, amountMinor: pp.amountMinor, currency: pp.currency, method: pp.method, bank: pp.bank }
  : null;
/** What has been refunded of it, if anything. */
export const refundOf = (pp: ProviderPayment): Extract<Outcome, { kind: 'refunds' }> | null =>
  pp.status === 'refunded' || pp.refundedMinor > 0 ? { kind: 'refunds', refundedMinor: pp.refundedMinor || pp.amountMinor } : null;

/**
 * Records a refund of a payment whose own news may not have arrived yet (webhooks can come out of order): the payment
 * first, then the refund. Nothing is refunded unless this very payment is the one recorded for the order.
 */
async function recordRefunded(tx: Tx, paymentId: string, captured: Extract<Outcome, { kind: 'captured' }>, refunds: Extract<Outcome, { kind: 'refunds' }>) {
  const paid = await record(tx, paymentId, captured);
  const now = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { providerPaymentId: true } });
  return now.providerPaymentId === captured.providerPaymentId ? record(tx, paymentId, refunds) : paid;
}

/** The installation's own order of this proposal or fee, with the provider it was made with. */
async function ownOrder(installationId: string, d: PaymentRef & { orderId: string }) {
  const { pay, s } = await prisma.$transaction(async (tx) => {
    const s = await ownSubject(tx, installationId, d);
    return { s, pay: await tx.payment.findUnique({ where: { orderId: d.orderId } }) };
  });
  const mine = pay && (s.kind === 'proposal' ? pay.proposalId === s.id : pay.ticketFeeId === s.id);
  if (!pay || !mine) throw new AppError(404, 'PAYMENT_NOT_FOUND', `No payment with this order was started for this ${s.kind === 'proposal' ? 'proposal' : 'fee'}.`);
  return { pay, s, provider: providerFor(pay.provider, pay.mode) };
}

/**
 * The customer finished the provider's checkout in SocialSell, which forwards its result. The browser's word is not
 * taken: the provider checks the signature and reads the payment back (capturing it if it was only authorised)
 * before anything is recorded.
 */
export async function verifyFromInstallation(installationId: string, d: PaymentRef & { orderId: string; providerPaymentId: string; signature: string }) {
  const { pay, s, provider } = await ownOrder(installationId, d);
  let pp: ProviderPayment;
  try {
    pp = await provider.confirmCheckout({ orderId: d.orderId, paymentId: d.providerPaymentId, signature: d.signature }, { orderId: pay.orderId, amountMinor: toMinor(pay.amount, pay.currency), currency: pay.currency });
  } catch (e) {
    if (e instanceof AppError && e.code === 'INVALID_PAYMENT_SIGNATURE') console.warn(`[payments] ${s.number}: a checkout result with an invalid signature was refused (order ${d.orderId}).`);
    throw e;
  }
  const o = outcomeOf(pp), refunds = refundOf(pp);
  if (o) await prisma.$transaction((tx) => (o.kind === 'captured' && refunds ? recordRefunded(tx, pay.id, o, refunds) : record(tx, pay.id, o)));
  return checkout(await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }), s);
}

/** The latest payment of a proposal or fee, for SocialSell to show; null if none was started. */
export async function statusForInstallation(installationId: string, d: PaymentRef) {
  const { s, latest } = await prisma.$transaction(async (tx) => {
    const s = await ownSubject(tx, installationId, d);
    return { s, latest: await tx.payment.findFirst({ where: subjectWhere(s), orderBy: { createdAt: 'desc' } }) };
  });
  return { payment: latest ? checkout(latest, s) : null, balance: presentBalance(await prisma.$transaction((tx) => balanceOf(tx, s.ticketId ? { ticketId: s.ticketId } : { proposalId: s.id }))) };
}

/** Which ticket (or proposal without one) SocialSell asks about, checked to be its own. */
export async function balanceSubject(tx: Tx, installationId: string, d: PaymentRef) {
  if (d.proposalId || d.feeId) { const s = await ownSubject(tx, installationId, d); return s.ticketId ? { ticketId: s.ticketId } : { proposalId: s.id }; }
  return { ticketId: (await ownTicket(tx, installationId, d)).id };
}
/** SocialSell's own ticket or request, for the person who raised it when named. */
export async function ownTicket(tx: Tx, installationId: string, d: PaymentRef) {
  const t = await tx.ticket.findUnique({ where: { installationId_sourceTicketId: { installationId, sourceTicketId: d.ticketId! } }, select: { id: true, number: true, customerId: true, customer: { select: { name: true, sourceUserId: true } } } });
  if (!t) throw new AppError(404, 'TICKET_NOT_FOUND', 'No ticket with this ID has arrived from this installation.');
  if (d.requesterId !== undefined && t.customer.sourceUserId !== d.requesterId) throw new AppError(403, 'NOT_OWNER', 'This ticket belongs to a different person.');
  return t;
}
/** What is charged, paid and still to pay, and whether it can be paid now. The answer SocialSell shows; it never works it out itself. */
export async function balanceForInstallation(installationId: string, d: PaymentRef) {
  return prisma.$transaction(async (tx) => {
    const of = await balanceSubject(tx, installationId, d), t = 'ticketId' in of ? await tx.ticket.findUniqueOrThrow({ where: { id: of.ticketId }, select: { id: true, number: true, sourceTicketId: true } }) : null;
    return { ticketId: t?.id ?? null, ticketNumber: t?.number ?? null, externalTicketId: t?.sourceTicketId ?? null, ...presentBalance(await balanceOf(tx, of)) };
  });
}

export interface PaidSync { checked: number; queued: { number: string; status: string; amount: string; currency: string }[]; waiting: string[]; skipped: { number: string; reason: string }[] }
/**
 * Brings SocialSell's payment records up to date: the current record of every completed (or refunded) payment of a
 * SocialSell customer is sent again as proposal.payment.updated or ticket.fee.payment.updated. Nothing is ordered,
 * charged or changed here and the provider is not contacted. SocialSell keeps one record per payment ID and applies it only when it is
 * newer, so running this again adds nothing. An earlier copy that failed or waits for a later retry is replaced; one
 * already on its way is not queued twice.
 */
export async function syncPaidPayments(tx: Tx, actor: Actor, o: { dryRun: boolean }): Promise<PaidSync> {
  const list = await tx.payment.findMany({
    where: { status: { in: ['SUCCESSFUL', 'REFUNDED'] }, customer: { installationId: { not: null }, sourceUserId: { not: null } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      customer: { select: { installation: { select: { outboundUrl: true } } } }, proposal: { select: { number: true, sentAt: true } },
      ticketFee: { select: { number: true, ticket: { select: { sourceTicketId: true, installation: { select: { outboundUrl: true } } } } } },
    },
  });
  const out: PaidSync = { checked: list.length, queued: [], waiting: [], skipped: [] };
  for (const p of list) {
    const number = p.proposal?.number ?? p.ticketFee!.number;
    const reaches = p.ticketFee ? p.ticketFee.ticket.sourceTicketId && p.ticketFee.ticket.installation?.outboundUrl : p.proposal!.sentAt && p.customer.installation?.outboundUrl;
    if (!reaches) { out.skipped.push({ number, reason: 'Its customer cannot receive updates in SocialSell' }); continue; }
    const copies: Prisma.WebhookDeliveryWhereInput = { installationId: { not: null }, event: { type: { in: ['proposal.payment.updated', 'ticket.fee.payment.updated'] }, payload: { path: ['payment', 'id'], equals: p.id } } };
    const late = waitsForRetry();
    const onItsWay = await tx.webhookDelivery.findFirst({ where: { AND: [copies, { status: 'PENDING', NOT: late, event: { payload: { path: ['payment', 'updatedAt'], equals: p.updatedAt.toISOString() } } }] }, select: { id: true } });
    if (onItsWay) { out.waiting.push(number); continue; }
    out.queued.push({ number, status: p.status, amount: p.amount.toFixed(2), currency: p.currency });
    if (o.dryRun) continue;
    await tx.webhookDelivery.updateMany({ where: { AND: [copies, { OR: [failedWhere, late] }] }, data: { status: 'FAILED', lastError: `${REPLACED} a new copy sent by ${actor.name}` } });
    await queuePaymentForInstallation(tx, p.id);
  }
  if (!o.dryRun && out.queued.length) await audit(tx, actor, 'payment.sync_socialsell', 'Payment', { name: `${out.queued.length} payments` }, { payments: out.queued.map((q) => q.number) });
  return out;
}

/**
 * The mock provider's checkout, reached through SocialSell for the customer's own pending order. "success" hands back
 * a signed result for verifyFromInstallation, as a real checkout would; "failure" is reported by a signed webhook,
 * as Razorpay reports failures. The method the customer picked in the simulated checkout is the mock provider's
 * own record of how it was "paid". Refused unless the mock is the provider in use.
 */
export async function mockCheckoutForInstallation(installationId: string, d: PaymentRef & { orderId: string; outcome: 'success' | 'failure'; method?: string; bank?: string }) {
  if (activeProvider().name !== 'mock') throw new AppError(409, 'MOCK_PAYMENTS_OFF', 'Mock payments are not the payment setting.');
  const { pay, s, provider } = await ownOrder(installationId, d);
  if (provider.name !== 'mock') throw new AppError(409, 'MOCK_PAYMENTS_OFF', 'This order was not made with mock payments.');
  if (pay.status !== 'PENDING') throw conflict('This payment is not waiting to be paid. Start the payment again.', 'PAYMENT_NOT_PENDING');
  if (d.method && !(config.payments.methods as readonly string[]).includes(d.method)) throw new AppError(400, 'METHOD_NOT_OFFERED', 'This payment method is not offered.');
  if (d.outcome === 'success') {
    if (d.method) await prisma.payment.update({ where: { id: pay.id }, data: { method: d.method, bank: d.method === 'netbanking' ? d.bank ?? null : null } });
    return { outcome: 'success' as const, result: mockCheckoutSuccess(pay.orderId) };
  }
  const reason = 'Test payment declined (simulated failure).';
  const w = mockWebhook('payment.failed', { kind: 'failed', orderId: pay.orderId, paymentId: null, reason });
  await handleProviderWebhook('mock', w.raw, w.header);
  return { outcome: 'failure' as const, reason, payment: checkout(await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }), s) };
}

/** How long a refund that was started but never finished (the server stopped, or the provider's answer was lost) blocks another try. */
const REFUND_CLAIM_MS = 15 * 60_000;
/**
 * The mark that a refund of a payment is under way, in the payment event ledger (no schema change). Keyed by what was
 * refunded before, so a refund recorded meanwhile (by webhook, from the provider's dashboard) opens a new one.
 */
export const refundClaimKey = (paymentId: string, refundedAmount: Prisma.Decimal) => `refund:${paymentId}:${refundedAmount.toFixed(2)}`;

/**
 * Admins: refunds what is left of a completed payment through the provider it was made with (Razorpay test or live,
 * or the mock). Only while that provider and mode are still the setting; otherwise it is refunded in the provider's
 * dashboard and recorded when the provider's webhook arrives.
 *
 * In three steps, so no database transaction (or lock) is held while the provider is called:
 *   1. a short transaction checks the payment and marks the refund as under way: a second click, or a second
 *      Admin, is refused until this one is finished;
 *   2. the provider is asked to refund;
 *   3. a short transaction writes the audit entry and, once the provider reports it processed, records the refund.
 * Nothing about the payment changes if the provider refuses or fails: a refusal clears the mark so it can be tried
 * again at once; when the answer is lost (the money may have moved), the mark stays for 15 minutes, and the refund is
 * recorded if the provider's webhook reports it. The provider also refuses to refund more than was paid.
 */
export async function refundPayment(actor: Actor, paymentId: string) {
  // 1. Check and claim.
  const { pay, provider, key, remaining } = await prisma.$transaction(async (tx) => {
    await lockPayments(tx, { id: paymentId });
    const pay = await tx.payment.findUnique({ where: { id: paymentId }, include: describeInclude });
    if (!pay) throw new AppError(404, 'NOT_FOUND', 'Payment not found.');
    if (pay.status !== 'SUCCESSFUL' || !pay.providerPaymentId) throw conflict('Only a completed payment can be refunded.', 'PAYMENT_NOT_PAID');
    let provider: PaymentProvider;
    try { provider = providerFor(pay.provider, pay.mode); } catch {
      throw new AppError(409, 'PAYMENT_PROVIDER_CHANGED', `This payment was made with ${label(pay.provider)} (${pay.mode} mode), which is no longer the payment setting. Refund it in that provider's dashboard; it is recorded here when the provider reports it.`);
    }
    const key = refundClaimKey(pay.id, pay.refundedAmount);
    // An abandoned claim (older than the window) may be taken over; the provider still refuses a second full refund.
    await tx.$executeRaw`DELETE FROM "PaymentWebhookEvent" WHERE "id" = ${key} AND "outcome" IN ('in_progress', 'unknown', 'pending') AND "receivedAt" < ${new Date(Date.now() - REFUND_CLAIM_MS)}`;
    const claimed = await tx.$executeRaw`INSERT INTO "PaymentWebhookEvent" ("id", "type", "outcome") VALUES (${key}, 'refund.claim', 'in_progress') ON CONFLICT ("id") DO NOTHING`;
    if (!claimed) {
      const c = await tx.paymentWebhookEvent.findUnique({ where: { id: key }, select: { outcome: true } });
      throw conflict(c?.outcome === 'pending'
        ? `A refund of this payment is waiting for ${label(pay.provider)} to confirm it. It is recorded here when ${label(pay.provider)} reports it.`
        : 'A refund of this payment is already being processed. Refresh the page in a moment.', 'REFUND_IN_PROGRESS');
    }
    return { pay, provider, key, remaining: toMinor(pay.amount.sub(pay.refundedAmount), pay.currency) };
  });
  const s = describe(pay);

  // 2. Ask the provider, outside any transaction.
  let r: Awaited<ReturnType<PaymentProvider['refund']>>;
  try {
    r = await provider.refund(realId(pay.providerPaymentId!), remaining, { paymentId: pay.id, reference: s.number });
  } catch (e) {
    const refused = e instanceof AppError && e.code === 'PAYMENT_PROVIDER_ERROR';
    console.error(`[payments] ${s.number}: refund of payment ${pay.providerPaymentId} ${refused ? 'refused' : 'failed'}: ${e instanceof Error ? e.message : 'unknown error'}`);
    if (refused) {
      // Definitely not refunded: clear the claim so an Admin can try again.
      await prisma.paymentWebhookEvent.deleteMany({ where: { id: key, outcome: 'in_progress' } });
      throw e;
    }
    // No answer: the refund may have gone through. Kept from a second try for a while; the webhook records it if so.
    await prisma.paymentWebhookEvent.updateMany({ where: { id: key, outcome: 'in_progress' }, data: { outcome: 'unknown' } });
    throw new AppError(502, 'PAYMENT_PROVIDER_UNAVAILABLE', `${e instanceof AppError ? e.message.replace(/ Try again shortly\.$/, '') : `${label(pay.provider)} did not answer.`} The refund may not have gone through. It is recorded here if ${label(pay.provider)} reports it; otherwise it can be tried again in 15 minutes.`);
  }

  // 3. Record what the provider said.
  try {
    await prisma.$transaction(async (tx) => {
      await audit(tx, actor, 'payment.refund', pay.proposalId ? 'Proposal' : 'TicketFee', { id: pay.proposalId ?? pay.ticketFeeId!, name: s.number }, { provider: pay.provider, mode: pay.mode, orderId: pay.orderId, amount: fromMinor(remaining, pay.currency).toFixed(2), currency: pay.currency, refundId: r.id, refundStatus: r.status });
      if (r.status === 'processed') await record(tx, pay.id, { kind: 'refunds', refundedMinor: Math.max(pay.groupId ? 0 : r.refundedMinor, toMinor(pay.refundedAmount, pay.currency) + remaining) }); // for a combined payment the provider's total is not this part's
      // A processed refund changes the payment (and so the key); a pending one keeps blocking a second request.
      await tx.paymentWebhookEvent.updateMany({ where: { id: key }, data: { outcome: r.status } });
    });
  } catch (e) {
    // The provider refunded, but it could not be saved here. The claim stays, so it is not refunded twice; the
    // provider's refund webhook records it.
    console.error(`[payments] ${s.number}: ${label(pay.provider)} refund ${r.id} (${r.status}) of payment ${pay.providerPaymentId} could not be recorded: ${e instanceof Error ? e.message : 'unknown error'}`);
    throw e;
  }
  return { status: r.status, refundId: r.id };
}

/** Admins, in mock mode only: the mock provider refunds a payment, reported by a signed webhook like a real refund. */
export async function simulateMockRefund(paymentId: string) {
  const pay = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!pay) throw new AppError(404, 'NOT_FOUND', 'Payment not found.');
  if (pay.provider !== 'MOCK' || activeProvider().name !== 'mock') throw new AppError(409, 'MOCK_PAYMENTS_OFF', 'Only mock payments can be refunded here, while mock payments are the setting. Refund real payments in the provider\'s dashboard.');
  if (pay.status !== 'SUCCESSFUL' || !pay.providerPaymentId) throw conflict('Only a completed payment can be refunded.', 'PAYMENT_NOT_PAID');
  const w = mockWebhook('refund.processed', { kind: 'refunds', paymentId: realId(pay.providerPaymentId), refundedMinor: pay.groupId ? await claimedRefund(pay) : toMinor(pay.amount, pay.currency) });
  return handleProviderWebhook('mock', w.raw, w.header);
}

/**
 * A provider's webhook (POST /api/webhooks/payments/:provider; Razorpay's also at /api/webhooks/razorpay). The
 * provider checks the signature before anything is read; each event is applied once. Events for orders CareBridge did
 * not make are acknowledged and ignored. Returns how it was handled.
 */
export async function handleProviderWebhook(name: string, raw: Buffer, header: (name: string) => string | undefined) {
  const provider = providerFor(name);
  const event: WebhookEvent = await provider.parseWebhook(raw, header);
  const key = `${provider.name}:${event.id}`;
  // The event ID header is not covered by the signature, so the same signed body sent again under a new ID is also a
  // repeat (a replay). A provider's real events always differ in their body.
  const bodyKey = `${provider.name}-body:${createHash('sha256').update(raw).digest('hex')}`;
  if (await prisma.paymentWebhookEvent.findFirst({ where: { id: { in: [key, bodyKey] } }, select: { id: true } })) return 'duplicate';
  const PROVIDER = provider.name.toUpperCase();
  const n: WebhookNews | null = event.news;
  const byOrder = (orderId: string) => prisma.payment.findFirst({ where: { orderId, provider: PROVIDER }, select: { id: true } });
  let row = !n ? null
    : n.kind === 'refunds' ? await prisma.payment.findFirst({ where: { providerPaymentId: n.paymentId, provider: PROVIDER }, select: { id: true } })
    : await byOrder(n.orderId);
  // A refund that arrived before its payment: found by the order, and recorded together with the payment.
  const early = !row && n?.kind === 'refunds' && n.payment ? n.payment : null;
  if (early) row = await byOrder(early.orderId);
  const group = row || !n ? null : await findGroup(PROVIDER, n);
  const o: Outcome | null = !n ? null
    : n.kind === 'captured' ? { kind: 'captured', providerPaymentId: n.paymentId, amountMinor: n.amountMinor, currency: n.currency, method: n.method, bank: n.bank }
    : n.kind === 'failed' ? { kind: 'failed', providerPaymentId: n.paymentId, reason: n.reason }
    : { kind: 'refunds', refundedMinor: n.refundedMinor };
  return prisma.$transaction(async (tx) => {
    // Recorded with the outcome in one transaction: a repeat, even a concurrent one, is applied once.
    const fresh = await tx.$executeRaw`INSERT INTO "PaymentWebhookEvent" ("id", "type", "outcome") VALUES (${key}, ${event.type}, 'received') ON CONFLICT ("id") DO NOTHING`;
    if (!fresh) return 'duplicate';
    const freshBody = await tx.$executeRaw`INSERT INTO "PaymentWebhookEvent" ("id", "type", "outcome") VALUES (${bodyKey}, ${event.type}, 'body') ON CONFLICT ("id") DO NOTHING`;
    if (!freshBody) {
      await tx.paymentWebhookEvent.update({ where: { id: key }, data: { outcome: 'replayed_body' } });
      return 'duplicate';
    }
    const outcome = !o ? 'ignored'
      : group ? (early && n?.kind === 'refunds' && o.kind === 'refunds' ? await recordGroupRefunded(tx, group, { kind: 'captured', providerPaymentId: n.paymentId, amountMinor: early.amountMinor, currency: early.currency, method: early.method, bank: early.bank }, o) : await recordGroup(tx, group, o))
      : !row ? 'unknown_payment'
      : early && n?.kind === 'refunds' && o.kind === 'refunds' ? await recordRefunded(tx, row.id, { kind: 'captured', providerPaymentId: n.paymentId, amountMinor: early.amountMinor, currency: early.currency, method: early.method, bank: early.bank }, o)
      : await record(tx, row.id, o);
    await tx.paymentWebhookEvent.update({ where: { id: key }, data: { outcome } });
    return outcome;
  }, { timeout: 20_000 });
}

/** Payments shown to staff: no card or bank account details exist here to show. */
export const paymentView = (x: { id: string; provider: string; mode: string; orderId: string; providerPaymentId: string | null; amount: Prisma.Decimal; currency: string; status: string; method: string | null; bank: string | null; failureReason: string; refundedAmount: Prisma.Decimal; groupId: string | null; paidAt: Date | null; failedAt: Date | null; refundedAt: Date | null; createdAt: Date; updatedAt: Date }) => ({
  id: x.id, provider: x.provider.toLowerCase(), providerLabel: label(x.provider), mode: x.mode, orderId: realId(x.orderId), paymentId: realId(x.providerPaymentId), /** One of several charges paid with the same order. */ combined: !!x.groupId, amount: x.amount.toFixed(2), currency: x.currency, status: x.status,
  method: x.method, bank: x.bank, failureReason: x.failureReason || null, refundedAmount: x.refundedAmount.toFixed(2), paidAt: x.paidAt, failedAt: x.failedAt, refundedAt: x.refundedAt, createdAt: x.createdAt, updatedAt: x.updatedAt,
});
