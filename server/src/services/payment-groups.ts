// One order for several charges of a ticket: an unpaid fixed price, accepted quotations and approved fees, e.g.
// 1,300 fixed price + 1,000 quotation = one payment of 2,300 (docs/PAYMENTS.md, "Combined payment").
//
// The provider's order belongs to a PaymentGroup. Every charge in it still has its own Payment (its own amount, linked
// to its proposal or fee), so it stays clear what each was for and nothing that reads payments has to change: lists,
// reports, refunds and SocialSell's updates. A part keeps the provider's IDs with its own number behind them, as those
// columns are unique; realId() gives the provider's own.
import { AppError, conflict } from '../lib/errors.ts';
import { prisma, Prisma, type Tx } from '../lib/prisma.ts';
import { queuePaymentForInstallation } from '../webhooks/outbound.ts';
import { alertAdmins } from './alerts.ts';
import { balanceOf, closeOrders, describe, describeInclude, lockCharges, presentBalance } from './charges.ts';
import { activeProvider, providerFor, type WebhookNews } from './payment-providers/index.ts';
import { mockCheckoutSuccess, mockWebhook } from './payment-providers/mock.ts';
import {
  checkout, checkoutSetup, fromMinor, handleProviderWebhook, lockPayments, money, orderFor, outcomeOf, ownTicket, record, refundClaimKey, refundOf, sameSetup, toMinor, verifyFromInstallation,
  type Outcome, type PaymentRef,
} from './payments.ts';
import { addActivity } from './records.ts';

export type GroupRef = Required<Pick<PaymentRef, 'ticketId' | 'requesterId'>>;
const include = { ticket: { select: { number: true } }, payments: { include: describeInclude, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } } satisfies Prisma.PaymentGroupInclude;
type Group = Prisma.PaymentGroupGetPayload<{ include: typeof include }>;
type Part = Group['payments'][number];

const partView = (p: Part) => {
  const s = describe(p);
  return { paymentId: p.id, kind: s.kind, proposalId: p.proposalId, feeId: p.ticketFeeId, reference: s.number, title: s.title, amount: p.amount.toFixed(2), currency: p.currency, status: p.status, refundedAmount: p.refundedAmount.toFixed(2) };
};
/** The parts are paid and fail together, so they share a status; only refunds are per part. */
const statusOf = (parts: { status: string }[]) => (['PENDING', 'SUCCESSFUL'].find((s) => parts.some((p) => p.status === s)) ?? parts[0]!.status);

/** As checkout() for one charge, for the total. */
function groupCheckout(g: Group) {
  const first = g.payments[0]!, parts = g.payments.map(partView);
  return {
    paymentId: g.id, status: statusOf(g.payments), ...checkoutSetup(g), orderId: g.orderId, providerPaymentId: g.providerPaymentId,
    amount: g.amount.toFixed(2), amountMinor: toMinor(g.amount, g.currency), currency: g.currency, kind: 'combined' as const, combined: true, reference: g.ticket.number,
    description: `${g.ticket.number}: ${parts.map((p) => p.reference).join(' + ')}`.slice(0, 255), method: first.method, bank: first.bank,
    failureReason: first.failureReason || null, paidAt: first.paidAt, updatedAt: g.payments.reduce((d, p) => (p.updatedAt > d ? p.updatedAt : d), g.updatedAt), parts,
  };
}
/** A single charge in the same shape, when it is the only one to pay. */
const single = (c: ReturnType<typeof checkout>, ref: { proposalId: string | null; ticketFeeId: string | null }, refunded = '0.00') => ({
  ...c, combined: false, parts: [{ paymentId: c.paymentId, kind: c.kind, proposalId: ref.proposalId, feeId: ref.ticketFeeId, reference: c.reference, title: c.description.slice(c.reference.length + 2), amount: c.amount, currency: c.currency, status: c.status, refundedAmount: refunded }],
});
const singleOf = (p: Part) => single(checkout(p, describe(p)), p, p.refundedAmount.toFixed(2));

/**
 * The order for everything the ticket's customer can pay now, made once. The amount is the balance worked out here,
 * under lock: never one SocialSell names. With a single charge left it is that charge's ordinary order.
 */
export async function combinedOrder(installationId: string, d: GroupRef) {
  const provider = activeProvider();
  return prisma.$transaction(async (tx) => {
    const t = await ownTicket(tx, installationId, d);
    await lockCharges(tx, { ticketId: t.id });
    const b = await balanceOf(tx, { ticketId: t.id });
    if (b.reason || !b.parts.length) throw new AppError(409, b.reason?.code ?? 'NOTHING_DUE', b.reason?.message ?? 'Nothing is outstanding.', { balance: presentBalance(b) });
    const customer = { customerId: t.customerId, customerName: t.customer.name, ticketId: t.id };
    if (b.parts.length === 1) {
      const c = b.parts[0]!;
      return single(await orderFor(tx, provider, installationId, { ...customer, kind: c.proposalId ? 'proposal' : 'fee', id: (c.proposalId ?? c.feeId)!, number: c.number, title: c.proposalId ? c.title : `${c.title} (ticket ${t.number})`, amount: c.amount, currency: c.currency }), { proposalId: c.proposalId, ticketFeeId: c.feeId });
    }
    const amount = b.parts.reduce((s, c) => s.add(c.amount), new Prisma.Decimal(0)), currency = b.currency!;
    const key = (list: { proposalId: string | null; feeId: string | null; amount: Prisma.Decimal }[]) => list.map((c) => `${c.proposalId ?? c.feeId}:${c.amount.toFixed(2)}`).sort().join(' ');
    const earlier = await tx.paymentGroup.findMany({ where: { ticketId: t.id }, include, orderBy: { createdAt: 'desc' } });
    // The same order again for a retry, unless what is to be paid or the payment settings changed.
    const reuse = earlier.find((g) => !g.providerPaymentId && sameSetup(g, provider) && g.currency === currency && key(g.payments.map((p) => ({ ...p, feeId: p.ticketFeeId }))) === key(b.parts));
    await closeOrders(tx, {
      AND: [{ OR: [{ proposalId: { in: b.parts.flatMap((c) => c.proposalId ?? []) } }, { ticketFeeId: { in: b.parts.flatMap((c) => c.feeId ?? []) } }] }, { OR: [{ groupId: null }, { groupId: { not: reuse?.id ?? '' } }] }],
    }, 'Replaced: paid together in one payment instead');
    const load = (id: string) => tx.paymentGroup.findUniqueOrThrow({ where: { id }, include });
    if (reuse) {
      for (const p of reuse.payments.filter((x) => x.status === 'FAILED')) {
        await tx.payment.update({ where: { id: p.id }, data: { status: 'PENDING', installationId } });
        await queuePaymentForInstallation(tx, p.id);
      }
      return groupCheckout(await load(reuse.id));
    }
    const numbers = b.parts.map((c) => c.number), minor = toMinor(amount, currency);
    const order = await provider.createOrder({ amountMinor: minor, currency, receipt: `${t.number}-C${earlier.length + 1}`, notes: { ticketNumber: t.number, charges: numbers.join(', ').slice(0, 250) } });
    if (order.amountMinor !== minor || order.currency !== currency) throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', `${provider.label} made an order for a different amount.`);
    const setup = { provider: provider.name.toUpperCase(), mode: provider.mode, currency, installationId, customerId: t.customerId, ticketId: t.id };
    const g = await tx.paymentGroup.create({ data: { ...setup, orderId: order.id, amount } });
    const at = Date.now(); // a millisecond apart, so the parts keep their order
    for (const [i, c] of b.parts.entries()) {
      const p = await tx.payment.create({ data: { ...setup, groupId: g.id, proposalId: c.proposalId, ticketFeeId: c.feeId, orderId: `${order.id}:${c.number}`, amount: c.amount, createdAt: new Date(at + i) } });
      await queuePaymentForInstallation(tx, p.id);
    }
    await addActivity(tx, { type: 'CUSTOMER', id: null, name: t.customer.name }, { customerId: t.customerId, ticketId: t.id, type: 'PAYMENT_STARTED', summary: `One payment of ${money(amount, currency)} started for ${numbers.join(' and ')} (${provider.label}${provider.mode === 'test' ? ', test mode' : ''}, order ${order.id})` });
    return groupCheckout(await load(g.id));
  }, { timeout: 30_000, maxWait: 10_000 });
}

/** The ticket's own order: a combined one, or the single one combinedOrder() made. */
async function ownGroupOrder(installationId: string, d: GroupRef & { orderId: string }) {
  const t = await ownTicket(prisma, installationId, d);
  const group = await prisma.paymentGroup.findFirst({ where: { orderId: d.orderId, ticketId: t.id }, include });
  const pay = group ? null : await prisma.payment.findFirst({ where: { orderId: d.orderId, ticketId: t.id, groupId: null }, include: describeInclude });
  const row = group ?? pay;
  if (!row) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'No payment with this order was started for this ticket.');
  return { row, group, pay, provider: providerFor(row.provider, row.mode) };
}
const fresh = async (o: { group: { id: string } | null; pay: { id: string } | null }) => (o.group
  ? groupCheckout(await prisma.paymentGroup.findUniqueOrThrow({ where: { id: o.group.id }, include }))
  : singleOf(await prisma.payment.findUniqueOrThrow({ where: { id: o.pay!.id }, include: describeInclude })));

/** verifyFromInstallation for a combined order: the provider confirms the total before any part is recorded as paid. */
export async function verifyCombined(installationId: string, d: GroupRef & { orderId: string; providerPaymentId: string; signature: string }) {
  const own = await ownGroupOrder(installationId, d), { row, provider } = own;
  if (own.pay) {
    await verifyFromInstallation(installationId, { ...(own.pay.proposalId ? { proposalId: own.pay.proposalId } : { feeId: own.pay.ticketFeeId! }), requesterId: d.requesterId, ticketId: d.ticketId, orderId: d.orderId, providerPaymentId: d.providerPaymentId, signature: d.signature });
    return fresh(own);
  }
  const pp = await provider.confirmCheckout({ orderId: d.orderId, paymentId: d.providerPaymentId, signature: d.signature }, { orderId: row.orderId, amountMinor: toMinor(row.amount, row.currency), currency: row.currency });
  const o = outcomeOf(pp), refunds = refundOf(pp);
  if (o) await prisma.$transaction((tx) => (o.kind === 'captured' && refunds ? recordGroupRefunded(tx, own.group!.id, o, refunds) : recordGroup(tx, own.group!.id, o)), { timeout: 20_000 });
  return fresh(own);
}

/** The ticket's latest combined payment, if any, with its balance. */
export async function combinedStatus(installationId: string, d: GroupRef) {
  return prisma.$transaction(async (tx) => {
    const t = await ownTicket(tx, installationId, d);
    const g = await tx.paymentGroup.findFirst({ where: { ticketId: t.id }, include, orderBy: { createdAt: 'desc' } });
    return { payment: g && groupCheckout(g), balance: presentBalance(await balanceOf(tx, { ticketId: t.id })) };
  });
}

/** mockCheckoutForInstallation for a combined order. */
export async function mockCheckoutCombined(installationId: string, d: GroupRef & { orderId: string; outcome: 'success' | 'failure'; method?: string; bank?: string }, methods: readonly string[]) {
  if (activeProvider().name !== 'mock') throw new AppError(409, 'MOCK_PAYMENTS_OFF', 'Mock payments are not the payment setting.');
  const own = await ownGroupOrder(installationId, d);
  if (own.provider.name !== 'mock') throw new AppError(409, 'MOCK_PAYMENTS_OFF', 'This order was not made with mock payments.');
  if ((own.group ? statusOf(own.group.payments) : own.pay!.status) !== 'PENDING') throw conflict('This payment is not waiting to be paid. Start the payment again.', 'PAYMENT_NOT_PENDING');
  if (d.method && !methods.includes(d.method)) throw new AppError(400, 'METHOD_NOT_OFFERED', 'This payment method is not offered.');
  if (d.outcome === 'success') {
    if (d.method) await prisma.payment.updateMany({ where: own.group ? { groupId: own.group.id } : { id: own.pay!.id }, data: { method: d.method, bank: d.method === 'netbanking' ? d.bank ?? null : null } });
    return { outcome: 'success' as const, result: mockCheckoutSuccess(own.row.orderId) };
  }
  const reason = 'Test payment declined (simulated failure).';
  const w = mockWebhook('payment.failed', { kind: 'failed', orderId: own.row.orderId, paymentId: null, reason });
  await handleProviderWebhook('mock', w.raw, w.header);
  return { outcome: 'failure' as const, reason, payment: await fresh(own) };
}

// ---------- What the provider reports ----------
/** The combined payment a provider webhook is about. */
export async function findGroup(provider: string, n: WebhookNews) {
  const by = (where: Prisma.PaymentGroupWhereInput) => prisma.paymentGroup.findFirst({ where: { ...where, provider }, select: { id: true } });
  if (n.kind !== 'refunds') return (await by({ orderId: n.orderId }))?.id ?? null;
  return ((await by({ providerPaymentId: n.paymentId })) ?? (n.payment ? await by({ orderId: n.payment.orderId }) : null))?.id ?? null;
}

/** record() for a combined payment: applied to every part, or to none. Safe to call again with the same news. */
export async function recordGroup(tx: Tx, groupId: string, o: Outcome): Promise<string> {
  await lockPayments(tx, { groupId });
  const g = await tx.paymentGroup.findUniqueOrThrow({ where: { id: groupId }, include });
  if (o.kind === 'captured') {
    if (g.providerPaymentId) return 'already_recorded';
    if (o.amountMinor !== toMinor(g.amount, g.currency) || o.currency !== g.currency) {
      const got = `${fromMinor(o.amountMinor, o.currency).toFixed()} ${o.currency}`, failureReason = `The provider reported a different amount (${got}) than the total of ${money(g.amount, g.currency)}; check it with the provider.`;
      console.error(`[payments] ${g.ticket.number}: combined payment ${o.providerPaymentId} was ${got}, the order ${money(g.amount, g.currency)}.`);
      const told = g.payments.every((p) => p.failureReason === failureReason);
      await tx.payment.updateMany({ where: { groupId }, data: { failureReason } });
      if (!told) await alertAdmins(tx, { title: `Payment for ${g.ticket.number} needs checking`, body: `The provider reported ${got}, not ${money(g.amount, g.currency)}. It is not recorded as paid; check it with the provider.`, customerId: g.customerId, ticketId: g.ticketId }, [], 'PAYMENT_MISMATCH');
      return 'amount_mismatch';
    }
    if ((await tx.payment.count({ where: { providerPaymentId: o.providerPaymentId } })) || (await tx.paymentGroup.count({ where: { providerPaymentId: o.providerPaymentId } }))) return 'payment_on_another_order';
    await tx.paymentGroup.update({ where: { id: groupId }, data: { providerPaymentId: o.providerPaymentId } });
    for (const p of g.payments) await record(tx, p.id, { ...o, providerPaymentId: `${o.providerPaymentId}:${describe(p).number}`, amountMinor: toMinor(p.amount, p.currency) });
    return 'recorded';
  }
  if (o.kind === 'failed') {
    let outcome = 'not_pending';
    for (const p of g.payments) if ((await record(tx, p.id, o)) === 'recorded') outcome = 'recorded';
    return outcome;
  }
  // The provider gives the total refunded of the whole payment: what is new goes to the part being refunded from
  // CareBridge or, for a refund made in the provider's dashboard, from the last part back.
  const zero = new Prisma.Decimal(0);
  let left = Prisma.Decimal.min(fromMinor(o.refundedMinor, g.currency), g.amount).sub(g.payments.reduce((s, p) => s.add(p.refundedAmount), zero));
  if (left.lte(0)) return 'already_recorded';
  const rest = (p: Part) => p.amount.sub(p.refundedAmount);
  const keys = new Map(g.payments.map((p) => [refundClaimKey(p.id, p.refundedAmount), p.id]));
  const claimed = new Set((await tx.paymentWebhookEvent.findMany({ where: { id: { in: [...keys.keys()] }, outcome: { in: ['in_progress', 'unknown', 'pending'] } }, select: { id: true } })).map((c) => keys.get(c.id)));
  const rank = (p: Part) => (!claimed.has(p.id) ? 2 : rest(p).equals(left) ? 0 : 1);
  const order = g.payments.toReversed().sort((a, b) => rank(a) - rank(b));
  for (const p of order) {
    const take = Prisma.Decimal.min(left, rest(p));
    if (take.lte(0)) continue;
    await record(tx, p.id, { kind: 'refunds', refundedMinor: toMinor(p.refundedAmount.add(take), p.currency) });
    left = left.sub(take);
  }
  return 'recorded';
}

/** A refund whose payment had not been reported yet: the payment first, then the refund of that very payment. */
export async function recordGroupRefunded(tx: Tx, groupId: string, captured: Extract<Outcome, { kind: 'captured' }>, refunds: Extract<Outcome, { kind: 'refunds' }>) {
  const paid = await recordGroup(tx, groupId, captured);
  const g = await tx.paymentGroup.findUniqueOrThrow({ where: { id: groupId }, select: { providerPaymentId: true } });
  return g.providerPaymentId === captured.providerPaymentId ? recordGroup(tx, groupId, refunds) : paid;
}

/** The mock provider's refund of one part: marked as under way, like a real one, and reported as the payment's new total. */
export async function claimedRefund(pay: { id: string; groupId: string | null; amount: Prisma.Decimal; refundedAmount: Prisma.Decimal; currency: string }) {
  await prisma.$executeRaw`INSERT INTO "PaymentWebhookEvent" ("id", "type", "outcome") VALUES (${refundClaimKey(pay.id, pay.refundedAmount)}, 'refund.claim', 'in_progress') ON CONFLICT ("id") DO NOTHING`;
  const parts = await prisma.payment.findMany({ where: { groupId: pay.groupId }, select: { refundedAmount: true } });
  return toMinor(parts.reduce((s, p) => s.add(p.refundedAmount), pay.amount.sub(pay.refundedAmount)), pay.currency);
}
