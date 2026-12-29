// Ticket fees (docs/PAYMENTS.md, "Ticket fees"): amounts the customer pays in SocialSell beside, or without, a final
// quotation, through the same payment workflow as proposals (services/payments.ts). Two kinds:
// - FIXED_PRICE: the catalogue price of the service the customer chose. Opened by itself when the request arrives;
//   choosing the service was the customer's approval.
// - ADDITIONAL: staff add one from the admins' list of fees, or an Admin adds one with its own description and amount.
//   It is collected only once the customer approved it.
//
// Name and amount are copied, so a later change to the list or the catalogue never changes what a customer was asked
// to pay. A fee never changes the ticket's status, and paying it does not complete the ticket.
import { AppError, badRequest, conflict } from '../lib/errors.ts';
import { assertWholeAmount } from '../lib/money.ts';
import { Prisma, type Tx } from '../lib/prisma.ts';
import { queueTicketFee } from '../webhooks/outbound.ts';
import { closeOrders, coveredBy, covers, ended, includedInSelect, lockCharges, settledWhere } from './charges.ts';
import type { Actor } from './context.ts';
import { addActivity, audit, nextNumber, notify } from './records.ts';
import { usersWith } from './roles.ts';
import { lockTicket } from './tickets.ts';

const money = (amount: { toFixed(n: number): string }, currency: string) => `${currency} ${amount.toFixed(2)}`;
const CAREBRIDGE = 'CareBridge';

/** Fees are paid in SocialSell, so only a ticket raised there, whose updates reach it, can have them. */
async function assertPayable(tx: Tx, ticketId: string) {
  const t = await tx.ticket.findUniqueOrThrow({ where: { id: ticketId }, select: { sourceTicketId: true, installation: { select: { outboundUrl: true } } } });
  if (!t.sourceTicketId || !t.installation?.outboundUrl) throw new AppError(422, 'FEE_NOT_PAYABLE_HERE', 'Fees can only be applied to tickets raised in SocialSell, where the customer pays them.');
}

type NewFee = Pick<Prisma.TicketFeeUncheckedCreateInput, 'supportFeeId' | 'kind' | 'serviceId' | 'name' | 'description' | 'approval' | 'approvalAt' | 'approvalBy'> & { amount: Prisma.Decimal | number; currency: string };
async function createFee(tx: Tx, actor: Actor, t: { id: string; number: string; customerId: string }, data: NewFee, summary: string) {
  const f = await tx.ticketFee.create({ data: { ...data, number: await nextNumber(tx, 'SF'), ticketId: t.id, createdById: actor.type === 'USER' ? actor.id : null, createdByName: actor.name } });
  await addActivity(tx, actor, { customerId: t.customerId, ticketId: t.id, type: 'TICKET_FEE', summary: `${f.number}: ${f.name} (${money(f.amount, f.currency)}) ${summary}` });
  await audit(tx, actor, 'ticket.fee.apply', 'TicketFee', { id: f.id, name: f.number }, { ticket: t.number, fee: f.name, amount: f.amount.toFixed(2), currency: f.currency, ...(f.kind === 'FIXED_PRICE' && { fixedPrice: true }) });
  await queueTicketFee(tx, f.id);
  return f;
}

/** Applies an active fee from the list to a ticket or request. The same fee cannot be open on it twice. */
export async function applyFee(tx: Tx, actor: Actor, ticketId: string, supportFeeId: string) {
  const t = await lockTicket(tx, ticketId);
  await assertPayable(tx, ticketId);
  const fee = await tx.supportFee.findUnique({ where: { id: supportFeeId } });
  if (!fee || !fee.isActive) throw new AppError(404, 'NOT_FOUND', 'This fee is not in the list of active fees.');
  assertWholeAmount(fee.amount, fee.currency, 'supportFeeId');
  const open = await tx.ticketFee.findFirst({ where: { ticketId, supportFeeId, status: 'OPEN', payments: { none: settledWhere } }, select: { number: true } });
  if (open) throw conflict(`${fee.name} is already waiting to be paid on this ticket (${open.number}).`, 'FEE_ALREADY_APPLIED');
  return createFee(tx, actor, t, { supportFeeId, name: fee.name, description: fee.description, amount: fee.amount, currency: fee.currency }, `applied to ${t.number}, for the customer to approve and pay`);
}

/** An additional charge an Admin describes. The same one cannot be waiting on the ticket twice (e.g. a double click). */
export async function applyCustomFee(tx: Tx, actor: Actor, ticketId: string, input: { description: string; amount: number; currency: string }) {
  const t = await lockTicket(tx, ticketId);
  await assertPayable(tx, ticketId);
  assertWholeAmount(input.amount, input.currency, 'amount');
  const same = { ...input, supportFeeId: null, kind: 'ADDITIONAL' as const, name: 'Additional charge' };
  const open = await tx.ticketFee.findFirst({ where: { ...same, ticketId, status: 'OPEN', payments: { none: settledWhere } }, select: { number: true } });
  if (open) throw conflict(`The same charge is already waiting to be paid on this ticket (${open.number}).`, 'FEE_ALREADY_APPLIED');
  return createFee(tx, actor, t, same, `added to ${t.number}, for the customer to approve and pay: ${input.description}`);
}

/**
 * Charges the catalogue price of the service the customer chose: once per ticket, with CareBridge's own price, never
 * one SocialSell sent. `auto`: when the request arrives; a service without a price (or one no longer offered) is then
 * simply not charged. By hand, staff charge it on a ticket from before this, or after cancelling it.
 */
export async function chargeFixedPrice(tx: Tx, actor: Actor, ticketId: string, o: { auto?: boolean } = {}) {
  const t = await lockTicket(tx, ticketId);
  const refuse = (code: string, message: string) => { if (o.auto) return null; throw new AppError(422, code, message); };
  const [service, customer, at] = [t.serviceId ? await tx.service.findUnique({ where: { id: t.serviceId } }) : null, t.customer.name, new Date()];
  if (!service || !service.isActive || !service.basePrice?.gt(0)) return refuse('NO_FIXED_PRICE', 'The customer did not choose a catalogue service with a fixed price that is still offered.');
  if (o.auto) {
    const s = await tx.ticket.findUniqueOrThrow({ where: { id: ticketId }, select: { sourceTicketId: true, installation: { select: { outboundUrl: true } } } });
    if (!s.sourceTicketId || !s.installation?.outboundUrl) return null;
  } else await assertPayable(tx, ticketId);
  const charged = await tx.ticketFee.findFirst({ where: { ticketId, kind: 'FIXED_PRICE', OR: [{ status: 'OPEN' }, { payments: { some: settledWhere } }] }, select: { number: true } });
  if (charged) { if (o.auto) return null; throw conflict(`A fixed price is already charged on this ticket (${charged.number}).`, 'FEE_ALREADY_APPLIED'); }
  return createFee(tx, actor, t, {
    kind: 'FIXED_PRICE', serviceId: service.id, name: service.name, description: 'Fixed price of the chosen service', amount: service.basePrice, currency: service.currency, approval: 'APPROVED', approvalAt: at, approvalBy: customer,
  }, `is the fixed price of the service ${customer} chose on ${t.number}`);
}
/** The request arrived, or its service changed in SocialSell. A fixed price that was paid stays; nothing is charged again beside it. */
export async function fixedPriceFor(tx: Tx, ticketId: string, o: { changed?: boolean } = {}) {
  const actor: Actor = { type: 'SYSTEM', id: null, name: CAREBRIDGE };
  if (o.changed) {
    const old = await tx.ticketFee.findFirst({ where: { ticketId, kind: 'FIXED_PRICE', status: 'OPEN', payments: { none: settledWhere } }, select: { id: true } });
    if (old) await cancelFee(tx, actor, old.id);
  }
  return chargeFixedPrice(tx, actor, ticketId, { auto: true });
}

const withTicket = { includedIn: includedInSelect, payments: { where: settledWhere, select: { id: true }, take: 1 }, ticket: { select: { number: true, customerId: true, assigneeId: true, deletedAt: true, rejectedAt: true, customer: { select: { name: true } } } } } satisfies Prisma.TicketFeeInclude;
async function lockFee(tx: Tx, id: string) {
  await lockCharges(tx, { feeIds: [id] });
  return tx.ticketFee.findUniqueOrThrow({ where: { id }, include: withTicket });
}

/**
 * Cancels a fee that has not been paid. An order the customer opened for it is closed as failed. A paid fee is not
 * cancelled: its payment is refunded instead.
 */
export async function cancelFee(tx: Tx, actor: Actor, feeId: string) {
  const f = await lockFee(tx, feeId);
  if (f.status === 'CANCELLED') return false;
  if (f.payments.length) throw conflict(`${f.number} is paid, so it cannot be cancelled. Refund the payment instead.`, 'FEE_PAID');
  await closeOrders(tx, { ticketFeeId: feeId }, 'Cancelled: the fee was cancelled');
  await tx.ticketFee.update({ where: { id: feeId }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: actor.name } });
  await addActivity(tx, actor, { customerId: f.ticket.customerId, ticketId: f.ticketId, type: 'TICKET_FEE', summary: `${f.number}: ${f.name} cancelled on ${f.ticket.number}` });
  await audit(tx, actor, 'ticket.fee.cancel', 'TicketFee', { id: f.id, name: f.number }, { ticket: f.ticket.number, fee: f.name });
  await queueTicketFee(tx, f.id);
  return true;
}

// ---------- The customer's approval ----------
async function tellTeam(tx: Tx, actor: Actor, f: Awaited<ReturnType<typeof lockFee>>, title: string) {
  const sees = new Set((await usersWith(tx, 'services.view')).map((u) => u.id));
  await notify(tx, actor, [f.createdById, f.ticket.assigneeId].filter((id) => !!id && sees.has(id)), { type: 'CUSTOMER_REPLIED', title, body: `${f.number} · ${f.name} · ${money(f.amount, f.currency)} · ${f.ticket.number}`, customerId: f.ticket.customerId, ticketId: f.ticketId });
}
/** Records that the customer agreed to a fee. A repeat changes nothing. */
export async function approveFee(tx: Tx, actor: Actor, feeId: string, how = '') {
  const f = await lockFee(tx, feeId);
  if (f.approval === 'APPROVED') return false;
  if (f.status === 'CANCELLED') throw conflict(`Fee ${f.number} ${f.approval === 'DECLINED' ? 'was declined' : 'was cancelled by the team'}, so it can no longer be approved.`, 'FEE_CANCELLED');
  const over = ended(f.ticket);
  if (over) throw conflict(over.message, over.code);
  await tx.ticketFee.update({ where: { id: feeId }, data: { approval: 'APPROVED', approvalAt: new Date(), approvalBy: actor.name } });
  await addActivity(tx, actor, { customerId: f.ticket.customerId, ticketId: f.ticketId, type: 'TICKET_FEE', summary: `${f.number}: ${f.name} (${money(f.amount, f.currency)}) approved by ${actor.name}${how && ` ${how}`}` });
  await audit(tx, actor, 'ticket.fee.approve', 'TicketFee', { id: f.id, name: f.number }, { ticket: f.ticket.number, amount: f.amount.toFixed(2), currency: f.currency, ...(how && { how }) });
  if (!how) await tellTeam(tx, actor, f, `${actor.name} approved a fee`);
  await queueTicketFee(tx, f.id);
  return true;
}
/** The customer does not agree to an additional fee: it is never charged. Staff can add another one. A repeat changes nothing. */
export async function declineFee(tx: Tx, actor: Actor, feeId: string, note = '') {
  const f = await lockFee(tx, feeId);
  if (f.approval === 'DECLINED') return false;
  if (f.payments.length) throw conflict(`Fee ${f.number} is already paid, so it can no longer be declined.`, 'FEE_PAID');
  if (f.status === 'CANCELLED') throw conflict(`Fee ${f.number} was cancelled by the team.`, 'FEE_CANCELLED');
  if (f.kind === 'FIXED_PRICE') throw conflict('The fixed price belongs to the service that was chosen. Withdraw or change the request instead.', 'FEE_NOT_DECLINABLE');
  await closeOrders(tx, { ticketFeeId: feeId }, 'Cancelled: the customer declined the fee');
  const at = new Date();
  await tx.ticketFee.update({ where: { id: feeId }, data: { approval: 'DECLINED', approvalAt: at, approvalBy: actor.name, status: 'CANCELLED', cancelledAt: at, cancelledBy: actor.name } });
  await addActivity(tx, actor, { customerId: f.ticket.customerId, ticketId: f.ticketId, type: 'TICKET_FEE', summary: `${f.number}: ${f.name} declined by ${actor.name}${note && `: ${note}`}` });
  await audit(tx, actor, 'ticket.fee.decline', 'TicketFee', { id: f.id, name: f.number }, { ticket: f.ticket.number });
  await tellTeam(tx, actor, f, `${actor.name} declined a fee`);
  await queueTicketFee(tx, f.id);
  return true;
}

// ---------- Fees that stop or start being charged with something else ----------
/** Tells SocialSell again about unpaid fees whose charging changed around them. updatedAt moves on, as it applies only newer copies. */
async function resend(tx: Tx, where: Prisma.TicketFeeWhereInput) {
  const fees = await tx.ticketFee.findMany({ where: { AND: [where, { status: 'OPEN', payments: { none: settledWhere } }] }, orderBy: { number: 'asc' }, select: { id: true } });
  for (const f of fees) {
    await tx.ticketFee.update({ where: { id: f.id }, data: { updatedAt: new Date() } });
    await queueTicketFee(tx, f.id);
  }
}
/** A ticket was rejected (its open orders close and nothing unpaid is charged), or reopened after that. */
export async function ticketEnded(tx: Tx, ticketId: string, rejected: boolean) {
  if (rejected) await closeOrders(tx, { ticketId }, 'Cancelled: the request was rejected');
  await resend(tx, { ticketId });
}

/** The fees a proposal's price contains, chosen by staff: unpaid ones of its own ticket, each in one open proposal at most. */
export async function setIncludedFees(tx: Tx, p: { id: string; ticketId: string | null }, ids: string[]) {
  const want = [...new Set(ids)];
  if (want.length && !p.ticketId) throw badRequest('Choose the ticket first: only its own fees can be part of the price.', { includedFeeIds: 'Choose a ticket first' });
  await lockCharges(tx, { feeIds: want });
  const fees = await tx.ticketFee.findMany({ where: { id: { in: want }, ticketId: p.ticketId ?? '' }, include: withTicket });
  if (fees.length !== want.length) throw badRequest('A fee is not on this ticket.', { includedFeeIds: 'Not on this ticket' });
  for (const f of fees) {
    if (f.payments.length) throw conflict(`${f.number} is already paid, so it cannot be part of the price. Enter only what is still to pay.`, 'FEE_PAID');
    if (f.status === 'CANCELLED') throw conflict(`${f.number} was cancelled.`, 'FEE_CANCELLED');
    const other = f.includedIn;
    if (other && other.id !== p.id && (covers(other) || (other.status === 'DRAFT' && !other.deletedAt))) throw conflict(`${f.number} is already part of ${other.number}.`, 'FEE_INCLUDED_ELSEWHERE');
  }
  await tx.ticketFee.updateMany({ where: { includedInId: p.id, id: { notIn: want } }, data: { includedInId: null } });
  await tx.ticketFee.updateMany({ where: { id: { in: want } }, data: { includedInId: p.id } });
}

/**
 * Checked when a proposal is sent, so nothing is charged twice: the fees in its price must still be unpaid, in its
 * currency and no more than the price; and a price equal to the ticket's separately charged fixed price is refused.
 */
export async function checkIncludedFees(tx: Tx, p: { id: string; number: string; ticketId: string | null; serviceId: string | null; estimatedPrice: Prisma.Decimal | null; currency: string }) {
  if (!p.ticketId || !p.estimatedPrice) return;
  await tx.ticketFee.updateMany({ where: { includedInId: p.id, status: 'CANCELLED' }, data: { includedInId: null } });
  const fees = await tx.ticketFee.findMany({ where: { ticketId: p.ticketId, status: 'OPEN' }, include: withTicket });
  const inside = fees.filter((f) => f.includedInId === p.id);
  const paid = inside.find((f) => f.payments.length);
  if (paid) throw conflict(`${paid.number} was paid meanwhile, so it cannot be part of ${p.number}. Take it out and lower the price by ${money(paid.amount, paid.currency)}.`, 'FEE_PAID');
  const foreign = inside.find((f) => f.currency !== p.currency);
  if (foreign) throw conflict(`${foreign.number} is in ${foreign.currency}, not ${p.currency}, so it cannot be part of this price.`, 'FEE_CURRENCY');
  if (inside.reduce((s, f) => s.add(f.amount), new Prisma.Decimal(0)).gt(p.estimatedPrice)) throw conflict('The fees included in this price add up to more than the price itself.', 'INCLUDED_FEES_EXCEED_PRICE');
  const fixed = fees.find((f) => f.kind === 'FIXED_PRICE' && f.includedInId !== p.id && f.serviceId === p.serviceId && f.currency === p.currency && f.amount.equals(p.estimatedPrice!));
  if (fixed && !coveredBy(fixed)) throw conflict(`The fixed price of this service (${money(fixed.amount, fixed.currency)}, ${fixed.number}) is already charged separately, so this price would charge it twice. Enter only the additional amount${fixed.payments.length ? '' : ', or mark the fixed price as included in it'}.`, 'FIXED_PRICE_CHARGED_TWICE');
}
/** A proposal started or stopped charging for the fees in its price. */
export async function includedFeesChanged(tx: Tx, proposalId: string, included: boolean) {
  if (included) await closeOrders(tx, { ticketFee: { is: { includedInId: proposalId } } }, 'Cancelled: the fee is part of a quotation now');
  await resend(tx, { includedInId: proposalId });
}
