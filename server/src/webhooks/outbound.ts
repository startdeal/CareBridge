// Ticket updates sent back to the SocialSell installation a ticket came from. See docs/WEBHOOK.md.
// They are written to the outbox (OutboundEvent) in the same transaction as the change itself, then delivered
// by the existing webhook worker (integration/worker.ts) with its retries. Nothing here sends anything.
import { externalStatus, isFinished, type OutboundEventType, type ProposalStatus, type TicketStatus } from '@sscc/shared';
import { AppError } from '../lib/errors.ts';
import type { Prisma, Tx } from '../lib/prisma.ts';
import type { Actor } from '../services/context.ts';

export const INSTALLATION_EVENTS = ['ticket.reply.created', 'ticket.status.updated', 'ticket.assigned', 'ticket.closed', 'ticket.reopened', 'proposal.sent', 'proposal.withdrawn', 'proposal.status.updated', 'proposal.deleted', 'proposal.payment.updated', 'ticket.estimate.updated', 'ticket.fee.updated', 'ticket.fee.payment.updated'] as const;
export type InstallationEventType = (typeof INSTALLATION_EVENTS)[number];

/** Who made the change, as SocialSell should see it. Internal user IDs are not shared. */
const who = (a?: Actor) => ({ type: !a || a.type === 'SYSTEM' ? 'system' : a.type === 'USER' ? 'agent' : 'customer', name: a?.name ?? 'CareBridge' });

interface PublicReply { id: string; body: string; authorName: string; createdAt: Date | string }

/**
 * Queues the installation's version of an internal ticket event. Only the installation that created the ticket
 * is ever considered; a ticket made in CareBridge itself has none, so nothing is sent for it.
 */
export async function queueForInstallation(tx: Tx, type: OutboundEventType, ticketId: string, data: Record<string, unknown>, actor?: Actor) {
  const t = await tx.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    select: { id: true, number: true, status: true, resolution: true, reopenCount: true, sourceTicketId: true, customerId: true, assignee: { select: { id: true, name: true } }, installation: { select: { id: true, outboundUrl: true } } },
  });
  if (!t.installation?.outboundUrl) return;
  const at = new Date();
  const by = who(actor);
  // SocialSell knows only EXTERNAL_TICKET_STATUSES: Fixed and Reopened go out as the work still going on.
  const status = externalStatus(t.status, !!t.assignee);
  const ticket = { ticketId: t.id, ticketNumber: t.number, externalTicketId: t.sourceTicketId, status };
  const events: [InstallationEventType, Record<string, unknown>][] = [];

  if (type === 'ticket.reply_added') {
    const r = data.reply as PublicReply;
    events.push(['ticket.reply.created', { ...ticket, reply: { id: r.id, message: r.body, createdAt: r.createdAt, responder: { type: 'agent', name: r.authorName } } }]);
  } else if (type === 'ticket.assigned' && t.assignee) {
    events.push(['ticket.assigned', { ...ticket, assignee: { id: t.assignee.id, name: t.assignee.name }, assignedAt: at, assignedBy: by }]);
  } else if (type === 'ticket.status_changed') {
    // Already in SocialSell's terms (tickets.ts publishes it so). A change it cannot see, such as In Progress to Fixed, is not sent.
    const previous = data.previousStatus as TicketStatus;
    if (previous !== status) events.push(['ticket.status.updated', { ...ticket, previousStatus: previous, newStatus: status, updatedAt: at, updatedBy: by }]);
    if (!isFinished(previous) && isFinished(t.status)) events.push(['ticket.closed', { ...ticket, resolution: { outcome: t.status, summary: t.resolution }, closedAt: at, closedBy: by }]);
    if (isFinished(previous) && !isFinished(t.status)) events.push(['ticket.reopened', { ...ticket, previousStatus: previous, reopenCount: t.reopenCount, reopenedAt: at, reopenedBy: by }]);
  }

  for (const [eventType, payload] of events) {
    const e = await tx.outboundEvent.create({ data: { type: eventType, customerId: t.customerId, ticketId: t.id, createdAt: at, payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue } });
    await tx.webhookDelivery.create({ data: { eventId: e.id, installationId: t.installation.id } });
  }
}

/** Where a staff reply got to: waiting to be sent to SocialSell, received by it, given up on, or never sent because nothing could receive it. */
export type ReplyDelivery = 'QUEUED' | 'DELIVERED' | 'FAILED' | 'NOT_SENT';
/**
 * What became of each staff reply on a ticket, read from the deliveries queued for it. An older webhook endpoint also
 * receives replies for customers it does not know (added in CareBridge itself); that reaches nobody, so it is not counted.
 */
export async function replyDeliveries(db: Tx, ticketId: string): Promise<(replyId: string) => ReplyDelivery> {
  const rows = await db.$queryRaw<{ id: string; status: 'PENDING' | 'DELIVERED' | 'FAILED' }[]>`
    SELECT e."payload"->'reply'->>'id' AS "id", d."status"::text AS "status"
    FROM "OutboundEvent" e JOIN "WebhookDelivery" d ON d."eventId" = e."id" JOIN "Customer" c ON c."id" = e."customerId"
    WHERE e."ticketId" = ${ticketId} AND e."type" IN ('ticket.reply.created', 'ticket.reply_added')
      AND (d."installationId" IS NOT NULL OR c."socialSellAccountId" IS NOT NULL)`;
  return (replyId) => {
    const got = new Set(rows.filter((r) => r.id === replyId).map((r) => r.status));
    return got.has('DELIVERED') ? 'DELIVERED' : got.has('PENDING') ? 'QUEUED' : got.has('FAILED') ? 'FAILED' : 'NOT_SENT';
  };
}

/**
 * Sends the corrected resolution of a finished ticket: `ticket.closed` again, with the time it was finished.
 * SocialSell replaces the resolution it shows; the ticket's status does not change there.
 */
export async function queueResolutionForInstallation(tx: Tx, ticketId: string, actor: Actor) {
  const t = await tx.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    select: { id: true, number: true, status: true, resolution: true, sourceTicketId: true, customerId: true, assigneeId: true, resolvedAt: true, closedAt: true, installation: { select: { id: true, outboundUrl: true } } },
  });
  if (!t.installation?.outboundUrl) return;
  const at = new Date();
  const payload = {
    ticketId: t.id, ticketNumber: t.number, externalTicketId: t.sourceTicketId, status: externalStatus(t.status, !!t.assigneeId),
    resolution: { outcome: t.status, summary: t.resolution }, closedAt: t.closedAt ?? t.resolvedAt ?? at, closedBy: who(actor),
  };
  const e = await tx.outboundEvent.create({ data: { type: 'ticket.closed', customerId: t.customerId, ticketId: t.id, createdAt: at, payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue } });
  await tx.webhookDelivery.create({ data: { eventId: e.id, installationId: t.installation.id } });
}

/** Who the proposal is for, in SocialSell's terms, or null when its customer cannot receive anything there. */
async function proposalTarget(tx: Tx, proposalId: string) {
  const p = await tx.proposal.findUniqueOrThrow({
    where: { id: proposalId },
    select: {
      id: true, number: true, title: true, description: true, estimatedPrice: true, currency: true, estimatedDays: true, status: true, sentAt: true, customerId: true,
      service: { select: { name: true } }, customer: { select: { installationId: true, sourceUserId: true, installation: { select: { outboundUrl: true } } } }, ticket: { select: { id: true, number: true, sourceTicketId: true, installationId: true } },
    },
  });
  const installationId = p.customer.installationId;
  // As for tickets, nothing is queued while the installation has no update address.
  if (!installationId || !p.customer.sourceUserId || !p.customer.installation?.outboundUrl) return null;
  // SocialSell shows a proposal only to the client of the ticket it was made for. Only this installation's own ticket is referenced.
  const ticket = p.ticket && p.ticket.installationId === installationId && p.ticket.sourceTicketId
    ? { ticketId: p.ticket.id, ticketNumber: p.ticket.number, externalTicketId: p.ticket.sourceTicketId } : {};
  return { p, installationId, ref: { proposalId: p.id, ...ticket, requesterId: p.customer.sourceUserId } };
}

async function queueProposalEvent(tx: Tx, t: NonNullable<Awaited<ReturnType<typeof proposalTarget>>>, type: InstallationEventType, payload: Record<string, unknown>, at = new Date()) {
  const e = await tx.outboundEvent.create({ data: { type, customerId: t.p.customerId, ticketId: t.p.ticket?.id ?? null, proposalId: t.p.id, createdAt: at, payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue } });
  await tx.webhookDelivery.create({ data: { eventId: e.id, installationId: t.installationId } });
}

/**
 * Queues a proposal for the customer's own SocialSell installation, in the fields SocialSell's receiver expects
 * (SocialSell docs/carebridge-proposals.md): `proposal.sent` when it is sent (again); `proposal.withdrawn` when a
 * sent proposal is moved back to draft or cancelled before the customer decided; `proposal.status.updated` for every
 * later change staff make (a decision they record, in progress, delivered, cancelled). The customer's own decision is
 * not echoed: SocialSell made it. Internal notes are never included. Customers added in
 * CareBridge itself have no installation, so nothing is sent for them. Returns whether anything was queued.
 * Sending needs one of the customer's SocialSell tickets: SocialSell ignores a proposal without one.
 */
export async function queueProposalForInstallation(tx: Tx, type: OutboundEventType, proposalId: string, previousStatus: ProposalStatus | undefined, actor?: Actor) {
  if (type !== 'proposal.sent' && type !== 'proposal.status_changed') return false;
  const t = await proposalTarget(tx, proposalId);
  if (!t) return false;
  const { p, ref } = t;
  const at = new Date();
  if (type === 'proposal.sent') {
    if (!('externalTicketId' in ref)) throw new AppError(422, 'PROPOSAL_NEEDS_TICKET', "Choose one of this customer's SocialSell tickets as the related ticket before sending. SocialSell shows a proposal only with the ticket it is for.");
    // SocialSell requires a price and a description; setProposalStatus refuses to send one without them.
    if (p.estimatedPrice == null || !p.description.trim()) throw new AppError(422, 'PROPOSAL_INCOMPLETE', 'Add an estimated price and a description before sending this proposal to the customer in SocialSell.');
    await queueProposalEvent(tx, t, 'proposal.sent', {
      ...ref, proposalNumber: p.number, title: p.title, description: p.description,
      currency: p.currency, amount: p.estimatedPrice.toFixed(2),
      ...(p.estimatedDays == null ? {} : { delivery: { estimatedDays: p.estimatedDays } }),
      service: p.service?.name ?? null, sentAt: p.sentAt ?? at, sentBy: who(actor),
    }, at);
  } else if (previousStatus === 'SENT' && (p.status === 'DRAFT' || p.status === 'CANCELLED')) {
    await queueProposalEvent(tx, t, 'proposal.withdrawn', { ...ref, withdrawnAt: at, withdrawnBy: who(actor) }, at);
  } else if (actor?.type !== 'CUSTOMER' && previousStatus && previousStatus !== 'DRAFT' && p.status !== 'DRAFT' && p.status !== 'SENT') {
    await queueProposalEvent(tx, t, 'proposal.status.updated', { ...ref, previousStatus, status: p.status, updatedAt: at, updatedBy: who(actor) }, at);
  } else {
    return false;
  }
  return true;
}

/** Takes an offer back in SocialSell. It has no effect there once the customer has decided. */
export async function queueProposalWithdrawn(tx: Tx, proposalId: string, actor: Actor) {
  const t = await proposalTarget(tx, proposalId);
  if (!t || !t.p.sentAt) return false;
  const at = new Date();
  await queueProposalEvent(tx, t, 'proposal.withdrawn', { ...t.ref, withdrawnAt: at, withdrawnBy: who(actor) }, at);
  return true;
}

/**
 * Tells SocialSell a proposal was deleted (archived) in CareBridge. It is withdrawn first: SocialSell acts on that, so
 * the customer can no longer accept it. A draft that was sent before has been withdrawn already.
 */
export async function queueProposalDeleted(tx: Tx, proposalId: string, actor: Actor) {
  const t = await proposalTarget(tx, proposalId);
  if (!t || !t.p.sentAt) return false;
  if (t.p.status !== 'DRAFT') await queueProposalWithdrawn(tx, proposalId, actor);
  const at = new Date();
  await queueProposalEvent(tx, t, 'proposal.deleted', { ...t.ref, deletedAt: at, deletedBy: who(actor) }, at);
  return true;
}

type PaymentRecord = Awaited<ReturnType<Tx['payment']['findUniqueOrThrow']>>;
/** A payment as SocialSell sees it. References only: no keys, card or bank account details. */
const paymentPayload = (pay: PaymentRecord) => ({
  id: pay.id, provider: pay.provider.toLowerCase(), mode: pay.mode, status: pay.status, amount: pay.amount.toFixed(2), currency: pay.currency,
  orderId: pay.orderId, paymentId: pay.providerPaymentId, method: pay.method, bank: pay.bank, refundedAmount: pay.refundedAmount.toFixed(2),
  failureReason: pay.failureReason || null, paidAt: pay.paidAt, failedAt: pay.failedAt, refundedAt: pay.refundedAt, updatedAt: pay.updatedAt,
});

/**
 * The payment's current state, for the SocialSell installation of its customer: `proposal.payment.updated` for a
 * proposal, `ticket.fee.payment.updated` for a ticket fee.
 */
export async function queuePaymentForInstallation(tx: Tx, paymentId: string) {
  const pay = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
  if (pay.ticketFeeId) {
    const t = await feeTarget(tx, pay.ticketFeeId);
    if (!t) return false;
    await queueFeeEvent(tx, t, 'ticket.fee.payment.updated', { ...t.ref, feeId: t.fee.id, feeNumber: t.fee.number, payment: paymentPayload(pay) });
    return true;
  }
  const t = await proposalTarget(tx, pay.proposalId!);
  if (!t || !t.p.sentAt) return false;
  await queueProposalEvent(tx, t, 'proposal.payment.updated', { ...t.ref, payment: paymentPayload(pay) });
  return true;
}

/** The fee's ticket, when it came from a SocialSell installation that can receive updates; otherwise null. */
async function feeTarget(tx: Tx, feeId: string) {
  const fee = await tx.ticketFee.findUniqueOrThrow({
    where: { id: feeId },
    include: { ticket: { select: { id: true, number: true, status: true, assigneeId: true, sourceTicketId: true, customerId: true, installation: { select: { id: true, outboundUrl: true } } } } },
  });
  const t = fee.ticket;
  if (!t.installation?.outboundUrl || !t.sourceTicketId) return null;
  return { fee, installationId: t.installation.id, customerId: t.customerId, ticketId: t.id, ref: { ticketId: t.id, ticketNumber: t.number, externalTicketId: t.sourceTicketId, status: externalStatus(t.status, !!t.assigneeId) } };
}

async function queueFeeEvent(tx: Tx, t: NonNullable<Awaited<ReturnType<typeof feeTarget>>>, type: InstallationEventType, payload: Record<string, unknown>) {
  const e = await tx.outboundEvent.create({ data: { type, customerId: t.customerId, ticketId: t.ticketId, payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue } });
  await tx.webhookDelivery.create({ data: { eventId: e.id, installationId: t.installationId } });
}

/**
 * A fixed fee applied to (or cancelled on) a ticket, for the installation the ticket came from, so the customer can
 * pay it there. The amount is the fee's own; nothing about the ticket's status changes.
 */
export async function queueTicketFee(tx: Tx, feeId: string) {
  const t = await feeTarget(tx, feeId);
  if (!t) return false;
  const f = t.fee;
  await queueFeeEvent(tx, t, 'ticket.fee.updated', {
    ...t.ref,
    fee: {
      id: f.id, number: f.number, name: f.name, description: f.description || null, amount: f.amount.toFixed(2), currency: f.currency,
      status: f.status, appliedAt: f.createdAt, appliedBy: { type: 'agent', name: f.createdByName }, cancelledAt: f.cancelledAt, updatedAt: f.updatedAt,
    },
  });
  return true;
}

/**
 * The ticket's indicative cost estimate, for the installation the ticket came from. Marked indicative: it is not a
 * quote, a proposal or an amount to pay. `estimate` is null once it is removed.
 */
export async function queueTicketEstimate(tx: Tx, ticketId: string) {
  const t = await tx.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    select: { id: true, number: true, status: true, assigneeId: true, sourceTicketId: true, customerId: true, estimateAmount: true, estimateCurrency: true, estimateNote: true, estimateUpdatedAt: true, estimateUpdatedBy: true, installation: { select: { id: true, outboundUrl: true } } },
  });
  if (!t.installation?.outboundUrl || !t.sourceTicketId) return false;
  const estimate = t.estimateAmount == null ? null : {
    indicative: true, amount: t.estimateAmount.toFixed(2), currency: t.estimateCurrency, note: t.estimateNote || null,
    updatedAt: t.estimateUpdatedAt, updatedBy: { type: 'agent', name: t.estimateUpdatedBy ?? 'CareBridge' },
  };
  const e = await tx.outboundEvent.create({ data: { type: 'ticket.estimate.updated', customerId: t.customerId, ticketId: t.id, payload: JSON.parse(JSON.stringify({ ticketId: t.id, ticketNumber: t.number, externalTicketId: t.sourceTicketId, status: externalStatus(t.status, !!t.assigneeId), estimate })) as Prisma.InputJsonValue } });
  await tx.webhookDelivery.create({ data: { eventId: e.id, installationId: t.installation.id } });
  return true;
}

/** The request body. The same bytes for every attempt, so SocialSell can compare resends. */
export const envelope = (e: { id: string; seq: bigint; type: string; createdAt: Date; payload: unknown }) =>
  JSON.stringify({ id: e.id, type: e.type, createdAt: e.createdAt, sequence: String(e.seq), data: e.payload });
