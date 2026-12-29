// Ticket updates sent back to the SocialSell installation a ticket came from. See docs/WEBHOOK.md.
// They are written to the outbox (OutboundEvent) in the same transaction as the change itself, then delivered
// by the existing webhook worker (integration/worker.ts) with its retries. Nothing here sends anything.
import { isDeepStrictEqual } from 'node:util';
import { externalStatus, isFinished, type OutboundEventType, type ProposalStatus, type TicketStatus } from '@sscc/shared';
import { AppError } from '../lib/errors.ts';
import type { Prisma, Tx } from '../lib/prisma.ts';
import type { Service } from '../generated/prisma/client.ts';
import { coveredBy, ended, includedInSelect } from '../services/charges.ts';
import type { Actor } from '../services/context.ts';

export const INSTALLATION_EVENTS = ['ticket.reply.created', 'ticket.status.updated', 'ticket.assigned', 'ticket.closed', 'ticket.reopened', 'proposal.sent', 'proposal.withdrawn', 'proposal.status.updated', 'proposal.deleted', 'proposal.payment.updated', 'ticket.fee.updated', 'ticket.fee.payment.updated', 'service.updated', 'service.deleted'] as const;
export type InstallationEventType = (typeof INSTALLATION_EVENTS)[number];

/**
 * A failed delivery that a newer copy took over, or that must not be sent any more, says so in its lastError. It is kept
 * as history: not counted as a problem, and never sent again.
 */
export const REPLACED = 'Replaced by', NOT_SENT = 'Not sent:';
export const supersededWhere = { status: 'FAILED', OR: [{ lastError: { startsWith: REPLACED } }, { lastError: { startsWith: NOT_SENT } }] } satisfies Prisma.WebhookDeliveryWhereInput;
/** Failed and still worth sending again. (lastError can be empty, which NOT alone would leave out.) */
export const failedWhere = { status: 'FAILED', OR: [{ lastError: null }, { NOT: { OR: supersededWhere.OR } }] } satisfies Prisma.WebhookDeliveryWhereInput;
export const isSuperseded = (d: { status: string; lastError: string | null }) => d.status === 'FAILED' && (!!d.lastError?.startsWith(REPLACED) || !!d.lastError?.startsWith(NOT_SENT));
/**
 * Waiting for a retry that is still some time away. A sooner one may be being sent at this moment (the lease is 2 minutes),
 * so it is left alone.
 */
export const waitsForRetry = (at = new Date()) => ({ status: 'PENDING', attempts: { gt: 0 }, nextAttemptAt: { gt: new Date(at.getTime() + 125_000) } }) satisfies Prisma.WebhookDeliveryWhereInput;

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
      includedFees: { where: { status: 'OPEN' }, select: { id: true, number: true, name: true, amount: true }, orderBy: { number: 'asc' } }, service: { select: { id: true, name: true } }, customServiceName: true, customer: { select: { installationId: true, sourceUserId: true, installation: { select: { outboundUrl: true } } } }, ticket: { select: { id: true, number: true, sourceTicketId: true, installationId: true } },
    },
  });
  const installationId = p.customer.installationId;
  // As for tickets, nothing is queued while the installation has no update address.
  if (!installationId || !p.customer.sourceUserId || !p.customer.installation?.outboundUrl) return null;
  // Only this installation's own ticket is referenced. Without one the proposal is standalone: requesterId names the client.
  const ticket = p.ticket && p.ticket.installationId === installationId && p.ticket.sourceTicketId
    ? { ticketId: p.ticket.id, ticketNumber: p.ticket.number, externalTicketId: p.ticket.sourceTicketId } : { standalone: true };
  return { p, installationId, ref: { proposalId: p.id, ...ticket, requesterId: p.customer.sourceUserId } };
}

/**
 * Whether SocialSell certainly shows the proposal sent in this `proposal.sent`. Before `standalone` was agreed, a
 * SocialSell version could answer 200 to one without a ticket and not keep it; those copies carry neither field.
 */
export const isShownInSocialSell = (payload: unknown) => {
  const d = payload as { externalTicketId?: string; standalone?: boolean } | null;
  return !!(d?.externalTicketId || d?.standalone);
};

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
 * A proposal without one of the customer's SocialSell tickets is sent as standalone, for the customer themselves.
 */
export async function queueProposalForInstallation(tx: Tx, type: OutboundEventType, proposalId: string, previousStatus: ProposalStatus | undefined, actor?: Actor) {
  if (type !== 'proposal.sent' && type !== 'proposal.status_changed') return false;
  const t = await proposalTarget(tx, proposalId);
  if (!t) return false;
  const { p, ref } = t;
  const at = new Date();
  if (type === 'proposal.sent') {
    // SocialSell requires a price and a description; setProposalStatus refuses to send one without them.
    if (p.estimatedPrice == null || !p.description.trim()) throw new AppError(422, 'PROPOSAL_INCOMPLETE', 'Enter the final price and a description before sending this proposal to the customer in SocialSell.');
    await queueProposalEvent(tx, t, 'proposal.sent', {
      ...ref, proposalNumber: p.number, title: p.title, description: p.description,
      currency: p.currency, amount: p.estimatedPrice.toFixed(2),
      ...(p.estimatedDays == null ? {} : { delivery: { estimatedDays: p.estimatedDays } }),
      service: p.service?.name ?? (p.customServiceName || null),
      // The same choice as data: the catalogue service's ID, or the custom service. At most one is set.
      serviceId: p.service?.id ?? null, customService: !p.service && p.customServiceName ? { name: p.customServiceName } : null,
      // Fees of the ticket that this amount already contains; they are not paid separately.
      includedFees: p.includedFees.map((f) => ({ feeId: f.id, feeNumber: f.number, name: f.name, amount: f.amount.toFixed(2) })),
      sentAt: p.sentAt ?? at, sentBy: who(actor),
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

/** The provider's own order or payment ID. One part of a combined payment has its own number behind it (services/payment-groups.ts). */
export const realId = <T extends string | null>(id: T) => (id === null ? null : id.split(':')[0]) as T;

type PaymentRecord = Awaited<ReturnType<Tx['payment']['findUniqueOrThrow']>>;
/** A payment as SocialSell sees it. References only: no keys, card or bank account details. */
const paymentPayload = (pay: PaymentRecord) => ({
  id: pay.id, provider: pay.provider.toLowerCase(), mode: pay.mode, status: pay.status, amount: pay.amount.toFixed(2), currency: pay.currency,
  orderId: realId(pay.orderId), paymentId: realId(pay.providerPaymentId), /** Paid with one order together with other charges. */ combined: !!pay.groupId, method: pay.method, bank: pay.bank, refundedAmount: pay.refundedAmount.toFixed(2),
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
    include: { includedIn: includedInSelect, payments: { where: { status: { in: ['SUCCESSFUL', 'REFUNDED'] } }, select: { id: true }, take: 1 }, ticket: { select: { deletedAt: true, rejectedAt: true, id: true, number: true, status: true, assigneeId: true, sourceTicketId: true, customerId: true, installation: { select: { id: true, outboundUrl: true } } } } },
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
 * A fee on a ticket as it is now, for the installation the ticket came from, so the customer can approve and pay it
 * there. The amount is the fee's own; nothing about the ticket's status changes. `status` is what SocialSell acts on:
 * an unpaid fee that is not charged now (part of a quotation's price, or on a rejected request) is sent as CANCELLED,
 * and as OPEN again if that changes.
 */
export async function queueTicketFee(tx: Tx, feeId: string) {
  const t = await feeTarget(tx, feeId);
  if (!t) return false;
  const f = t.fee, cover = f.payments.length ? null : coveredBy(f), idle = !f.payments.length && (cover || ended(f.ticket));
  await queueFeeEvent(tx, t, 'ticket.fee.updated', {
    ...t.ref,
    fee: {
      id: f.id, number: f.number, name: f.name, description: f.description || null, amount: f.amount.toFixed(2), currency: f.currency,
      kind: f.kind, serviceId: f.serviceId, status: idle ? 'CANCELLED' : f.status, approval: f.approval, approvedAt: f.approval === 'APPROVED' ? f.approvalAt : null,
      includedIn: cover && { proposalId: cover.id, proposalNumber: cover.number },
      appliedAt: f.createdAt, appliedBy: { type: f.kind === 'FIXED_PRICE' && !f.createdById ? 'system' : 'agent', name: f.createdByName }, cancelledAt: f.cancelledAt ?? (idle ? f.updatedAt : null), updatedAt: f.updatedAt,
    },
  });
  return true;
}

/** A catalogue service in SocialSell's field names (its docs/carebridge-services.md). `price` and `deliveryDays` are the earlier names of `basePrice` and `estimatedDays`, always equal to them. */
function servicePayload(s: Service, deletedAt: Date | null) {
  const price = s.basePrice?.toFixed(2) ?? null, at = deletedAt?.toISOString() ?? null;
  return {
    ...(at && { serviceId: s.id, deletedAt: at }),
    service: {
      id: s.id, ...(at && { serviceId: s.id }), name: s.name, description: s.description, category: s.category, basePrice: price, price, currency: s.currency,
      estimatedDays: s.estimatedDays, deliveryDays: s.estimatedDays, isActive: s.isActive && !at, updatedAt: at ?? s.updatedAt.toISOString(), deletedAt: at,
    },
  };
}

/** Installations that catalogue updates are sent to. */
const RECEIVES = { isActive: true, outboundUrl: { not: null }, company: { isActive: true } } satisfies Prisma.InstallationWhereInput;

/**
 * Queues the catalogue service as it is now for SocialSell: `service.updated` (also when it is added or deactivated,
 * with `isActive`) or `service.deleted`. CareBridge is the master catalogue and the same for every company, so it goes
 * to each installation that can receive updates, or only to `installationIds`. It always holds every field, and the
 * same `service.id`, so SocialSell can apply it twice without a second record. An earlier copy that failed, or is
 * waiting for a later retry, is out of date from now on: it is marked replaced instead of being sent again. Returns how
 * many installations get it.
 */
export async function queueService(tx: Tx, s: Service, o: { deleted?: boolean; installationIds?: string[] } = {}) {
  const at = new Date();
  const payload = servicePayload(s, o.deleted ? at : null);
  const targets = await tx.installation.findMany({
    where: {
      OR: [
        RECEIVES,
        // A deleted service is not in the catalogue sent on reconnecting, so its deletion waits for an installation that is switched off.
        ...(o.deleted ? [{ deliveries: { some: { event: { serviceId: s.id } } } }] : []),
      ],
      ...(o.installationIds && { id: { in: o.installationIds } }),
    }, select: { id: true },
  });
  const mine = { installationId: { in: targets.map((i) => i.id) }, event: { serviceId: s.id } };
  await tx.webhookDelivery.updateMany({
    where: { ...mine, event: { serviceId: s.id, type: 'service.updated' }, OR: [failedWhere, waitsForRetry(at)] },
    data: { status: 'FAILED', lastError: `${REPLACED} a newer copy of this service` },
  });
  // What is already on its way is not queued a second time.
  const waiting = await tx.webhookDelivery.findMany({ where: { ...mine, status: 'PENDING' }, orderBy: { event: { seq: 'asc' } }, select: { installationId: true, event: { select: { type: true, payload: true } } } });
  const last = new Map(waiting.map((d) => [d.installationId, d.event]));
  const to = targets.filter((i) => { const e = last.get(i.id); return o.deleted || e?.type !== 'service.updated' || !isDeepStrictEqual(e.payload, payload); });
  if (!to.length) return 0;
  const e = await tx.outboundEvent.create({ data: { type: o.deleted ? 'service.deleted' : 'service.updated', serviceId: s.id, payload } });
  await tx.webhookDelivery.createMany({ data: to.map((i) => ({ eventId: e.id, installationId: i.id })) });
  return to.length;
}

/**
 * Sends failed deliveries again, chosen with `where`. A catalogue update is never replayed with its old values: the
 * service goes out as it is now, and the failed copy is marked replaced. Everything else is sent unchanged with the
 * same event ID, so SocialSell can recognise a repeat. Returns how many were taken up.
 */
export async function redeliverFailed(tx: Tx, where: Prisma.WebhookDeliveryWhereInput) {
  const failed = await tx.webhookDelivery.findMany({
    where: { AND: [where, failedWhere, { installationId: { not: null } }] }, select: { id: true, installationId: true, event: { select: { type: true, serviceId: true } }, installation: { select: { isActive: true, outboundUrl: true, company: { select: { isActive: true } } } } },
  });
  const [stale, same] = [failed.filter((d) => d.event.type === 'service.updated'), failed.filter((d) => d.event.type !== 'service.updated')];
  let count = (await tx.webhookDelivery.updateMany({ where: { id: { in: same.map((d) => d.id) }, status: 'FAILED' }, data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date(), lastError: null } })).count;
  const ids = [...new Set(stale.map((d) => d.event.serviceId!))].sort();
  if (ids.length) await tx.$queryRaw`SELECT "id" FROM "Service" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR UPDATE`;
  const services = new Map((await tx.service.findMany({ where: { id: { in: ids } } })).map((s) => [s.id, s]));
  for (const d of stale) {
    const i = d.installation!, s = services.get(d.event.serviceId!);
    // One that is switched off gets the whole catalogue when it is switched on again.
    if (s && !(i.isActive && i.outboundUrl && i.company.isActive)) continue;
    if (s) await queueService(tx, s, { installationIds: [d.installationId!] });
    else await tx.webhookDelivery.update({ where: { id: d.id }, data: { lastError: `${NOT_SENT} the service was deleted` } });
    count++;
  }
  return count;
}

/** The whole catalogue, active or not: for an installation that starts receiving updates, and for an admin's sync. */
export async function queueCatalogue(tx: Tx, installationIds?: string[]) {
  // Locked, so a change being saved at the same moment is never followed by its older version.
  await tx.$queryRaw`SELECT "id" FROM "Service" ORDER BY "id" FOR UPDATE`;
  const services = await tx.service.findMany({ orderBy: { name: 'asc' } });
  let queued = 0;
  for (const s of services) queued += await queueService(tx, s, { installationIds });
  // Deleted services are not among them: a deletion that was given up on is sent again.
  queued += (await tx.webhookDelivery.updateMany({
    where: { status: 'FAILED', event: { type: 'service.deleted' }, installation: { ...RECEIVES, ...(installationIds && { id: { in: installationIds } }) } },
    data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date(), lastError: null },
  })).count;
  return { services: services.length, queued };
}

/**
 * How far each connected installation is with the current catalogue, counting only what SocialSell confirmed it saved.
 * An update from before CareBridge read that confirmation (it has no `basePrice`) does not count.
 */
export async function catalogueStatus(db: Tx) {
  const [services, installations, latest] = await Promise.all([
    db.service.findMany({ select: { id: true, name: true, updatedAt: true }, orderBy: { name: 'asc' } }),
    db.installation.findMany({ where: RECEIVES, select: { id: true, name: true, company: { select: { name: true } } }, orderBy: { createdAt: 'asc' } }),
    db.$queryRaw<{ installationId: string; serviceId: string; status: string; lastError: string | null; version: string | null }[]>`
      SELECT DISTINCT ON (d."installationId", e."serviceId") d."installationId", e."serviceId", d."status"::text AS "status", d."lastError",
        CASE WHEN jsonb_exists(e."payload"->'service', 'basePrice') THEN e."payload"->'service'->>'updatedAt' END AS "version"
      FROM "OutboundEvent" e JOIN "WebhookDelivery" d ON d."eventId" = e."id"
      WHERE e."type" = 'service.updated' AND d."installationId" IS NOT NULL ORDER BY d."installationId", e."serviceId", e."seq" DESC`,
  ]);
  const of = new Map(latest.map((d) => [`${d.installationId} ${d.serviceId}`, d]));
  return {
    services: services.length,
    installations: installations.map((i) => {
      const out = { id: i.id, name: `${i.company.name} · ${i.name}`, confirmed: 0, waiting: 0, failed: [] as { name: string; error: string | null }[], notSent: 0 };
      for (const s of services) {
        const d = of.get(`${i.id} ${s.id}`), current = d?.version === s.updatedAt.toISOString();
        if (d?.status === 'PENDING') out.waiting++;
        else if (d?.status === 'FAILED') out.failed.push({ name: s.name, error: d.lastError });
        else if (d?.status === 'DELIVERED' && current) out.confirmed++;
        else out.notSent++;
      }
      return out;
    }),
  };
}

/** Catalogue updates count as delivered only when SocialSell's answer says the service was saved. */
export const needsConfirmation = (type: string) => type === 'service.updated' || type === 'service.deleted';

/**
 * What a 2xx answer to a catalogue update means (SocialSell docs/carebridge-services.md, "Acknowledgement"):
 * `{ saved, outcome, serviceId }`. Null when the service was saved, or was already gone for a deletion. Otherwise why
 * not; `final` when sending the same update again cannot help.
 */
export function confirmationProblem(e: { type: string; serviceId: string | null }, answer: string): { error: string; final: boolean } | null {
  let a: Partial<Record<'saved' | 'outcome' | 'serviceId', unknown>> = {};
  try { a = (JSON.parse(answer) ?? {}) as typeof a; } catch { /* not JSON: no confirmation */ }
  if (typeof a.saved !== 'boolean') return { error: 'SocialSell received this but did not confirm that it saved the service', final: false };
  const outcome = typeof a.outcome === 'string' ? a.outcome.replace(/[^\w.-]/g, ' ').slice(0, 60) : 'no reason given';
  if (a.serviceId != null && a.serviceId !== e.serviceId) return { error: 'SocialSell confirmed a different service', final: false };
  if (outcome === 'older_update') return { error: 'Not applied: SocialSell already has a newer version of this service', final: true };
  if (a.saved || (e.type === 'service.deleted' && outcome === 'service_not_found')) return null;
  return { error: `SocialSell did not save the service (${outcome})`, final: false };
}

/** The request body. The same bytes for every attempt, so SocialSell can compare resends. */
export const envelope = (e: { id: string; seq: bigint; type: string; createdAt: Date; payload: unknown }) =>
  JSON.stringify({ id: e.id, type: e.type, createdAt: e.createdAt, sequence: String(e.seq), data: e.payload });
