// Fixed-price support (docs/PAYMENTS.md, "Ticket fees"). Admins keep a list of fixed fees (SupportFee); authorised
// staff apply one to a ticket raised in SocialSell, and the customer pays it there through the same payment workflow
// as proposals (services/payments.ts). Only fees from the list can be applied: custom work is priced with a proposal
// the customer accepts, never with a free-form amount on a ticket.
//
// Applying a fee copies its name and amount, so a later change to the list never changes what a customer was asked
// to pay. A fee never changes the ticket's status, and paying it does not complete the ticket.
import { REQUEST_MODULE } from '@sscc/shared';
import { AppError, conflict } from '../lib/errors.ts';
import { assertWholeAmount } from '../lib/money.ts';
import type { Tx } from '../lib/prisma.ts';
import { queuePaymentForInstallation, queueTicketFee } from '../webhooks/outbound.ts';
import type { Actor } from './context.ts';
import { addActivity, audit, nextNumber } from './records.ts';
import { lockTicket } from './tickets.ts';

const money = (amount: { toFixed(n: number): string }, currency: string) => `${currency} ${amount.toFixed(2)}`;

/** Applies an active fee from the list to a ticket. The same fee cannot be open on the ticket twice. */
export async function applyFee(tx: Tx, actor: Actor, ticketId: string, supportFeeId: string) {
  const t = await lockTicket(tx, ticketId);
  const where = await tx.ticket.findUniqueOrThrow({ where: { id: ticketId }, select: { sourceTicketId: true, installation: { select: { outboundUrl: true, isActive: true } } } });
  if (!where.sourceTicketId || !where.installation?.outboundUrl) {
    throw new AppError(422, 'FEE_NOT_PAYABLE_HERE', 'Fees can only be applied to tickets raised in SocialSell, where the customer pays them.');
  }
  // SocialSell shows fees (and a way to pay them) on support tickets, not on update requests.
  if (t.module === REQUEST_MODULE) throw new AppError(422, 'FEE_NOT_PAYABLE_HERE', 'Fees can be applied to support tickets only. For an update request, send a proposal.');
  const fee = await tx.supportFee.findUnique({ where: { id: supportFeeId } });
  if (!fee || !fee.isActive) throw new AppError(404, 'NOT_FOUND', 'This fee is not in the list of active fees.');
  assertWholeAmount(fee.amount, fee.currency, 'supportFeeId');
  const open = await tx.ticketFee.findFirst({ where: { ticketId, supportFeeId, status: 'OPEN', payments: { none: { status: { in: ['SUCCESSFUL', 'REFUNDED'] } } } }, select: { number: true } });
  if (open) throw conflict(`${fee.name} is already waiting to be paid on this ticket (${open.number}).`, 'FEE_ALREADY_APPLIED');
  const f = await tx.ticketFee.create({
    data: { number: await nextNumber(tx, 'SF'), ticketId, supportFeeId, name: fee.name, description: fee.description, amount: fee.amount, currency: fee.currency, createdById: actor.id, createdByName: actor.name },
  });
  await addActivity(tx, actor, { customerId: t.customerId, ticketId, type: 'TICKET_FEE', summary: `${f.number}: ${f.name} (${money(f.amount, f.currency)}) applied to ${t.number} for the customer to pay` });
  await audit(tx, actor, 'ticket.fee.apply', 'TicketFee', { id: f.id, name: f.number }, { ticket: t.number, fee: f.name, amount: f.amount.toFixed(2), currency: f.currency });
  await queueTicketFee(tx, f.id);
  return f;
}

/**
 * Cancels a fee that has not been paid. An order the customer opened for it is closed as failed. A paid fee is not
 * cancelled: its payment is refunded instead.
 */
export async function cancelFee(tx: Tx, actor: Actor, feeId: string) {
  await tx.$queryRaw`SELECT "id" FROM "TicketFee" WHERE "id" = ${feeId} FOR UPDATE`;
  const f = await tx.ticketFee.findUniqueOrThrow({ where: { id: feeId }, include: { payments: true, ticket: { select: { number: true, customerId: true } } } });
  if (f.status === 'CANCELLED') return false;
  if (f.payments.some((p) => p.status === 'SUCCESSFUL' || p.status === 'REFUNDED')) throw conflict(`${f.number} is paid, so it cannot be cancelled. Refund the payment instead.`, 'FEE_PAID');
  const at = new Date();
  for (const p of f.payments.filter((x) => x.status === 'PENDING')) {
    await tx.payment.update({ where: { id: p.id }, data: { status: 'FAILED', failedAt: at, failureReason: 'Cancelled: the fee was cancelled' } });
    await queuePaymentForInstallation(tx, p.id);
  }
  await tx.ticketFee.update({ where: { id: feeId }, data: { status: 'CANCELLED', cancelledAt: at, cancelledBy: actor.name } });
  await addActivity(tx, actor, { customerId: f.ticket.customerId, ticketId: f.ticketId, type: 'TICKET_FEE', summary: `${f.number}: ${f.name} cancelled on ${f.ticket.number}` });
  await audit(tx, actor, 'ticket.fee.cancel', 'TicketFee', { id: f.id, name: f.number }, { ticket: f.ticket.number, fee: f.name });
  await queueTicketFee(tx, f.id);
  return true;
}
