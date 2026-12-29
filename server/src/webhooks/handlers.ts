// What each event does. Runs inside the transaction that also marks the event done, so it takes effect exactly once.
// Records are only ever looked up together with the installation the key belongs to.
import { PROPOSAL_LABEL } from '@sscc/shared';
import { AppError, conflict } from '../lib/errors.ts';
import { prisma, transaction, type Tx } from '../lib/prisma.ts';
import { removeStored, storeReceived } from '../lib/uploads.ts';
import type { Actor } from '../services/context.ts';
import { createCustomer } from '../services/customers.ts';
import { lockProposal, lockTicketCharges } from '../services/charges.ts';
import { approveFee, declineFee, fixedPriceFor } from '../services/fees.ts';
import { ownFee } from '../services/payments.ts';
import { setProposalStatus } from '../services/proposals.ts';
import { addActivity } from '../services/records.ts';
import { requestTypeOf } from '../services/request-type.ts';
import * as tickets from '../services/tickets.ts';
import type { EventData, EventType } from './events.ts';

export interface Job { installationId: string; type: EventType; payload: unknown; /** Allocated beforehand for new tickets. */ ticketNumber?: string }

/** Worth another try: the event it depends on may still be on its way. */
export class NotYet extends AppError {
  constructor() { super(404, 'TICKET_NOT_FOUND', 'No ticket with this ID has arrived from this installation.'); }
}

const asCustomer = (name: string): Actor => ({ type: 'CUSTOMER', id: null, name });

async function ownCustomer(tx: Tx, installationId: string, r: EventData['ticket.created']['requester']) {
  const where = { installationId_sourceUserId: { installationId, sourceUserId: r.id } };
  const known = await tx.customer.findUnique({ where });
  if (known) return known;
  // Two first tickets from the same person can be processed at once: the second waits here, then finds the customer.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${installationId}:${r.id}`}, 0))::text`;
  const again = await tx.customer.findUnique({ where });
  if (again) return again;
  const { company } = await tx.installation.findUniqueOrThrow({ where: { id: installationId }, select: { company: { select: { name: true } } } });
  return createCustomer(tx, { type: 'SYSTEM', id: null, name: `SocialSell (${company.name})` }, {
    installationId, sourceUserId: r.id, name: r.name, email: r.email, phone: r.phone, company: company.name, source: 'SOCIALSELL',
  });
}

/**
 * The requested service as ticket fields, or nothing when SocialSell did not say (an older version, or an edit that
 * leaves it alone). A catalogue service that no longer exists never loses the request: the ticket is kept without it.
 */
async function requestedService(tx: Tx, d: Pick<EventData['ticket.created'], 'serviceId' | 'customService'>) {
  if (d.serviceId === undefined && d.customService === undefined) return {};
  const known = d.serviceId ? await tx.service.findUnique({ where: { id: d.serviceId }, select: { id: true } }) : null;
  return { serviceId: known?.id ?? null, customServiceName: d.customService?.name ?? '', customServiceDescription: d.customService?.description ?? '' };
}

async function ownTicket(tx: Tx, installationId: string, sourceTicketId: string, requesterId: string) {
  const t = await tx.ticket.findUnique({ where: { installationId_sourceTicketId: { installationId, sourceTicketId } }, select: { id: true, status: true, customer: { select: { name: true, sourceUserId: true } } } });
  if (!t) throw new NotYet();
  if (t.customer.sourceUserId !== requesterId) throw new AppError(403, 'NOT_OWNER', 'This ticket belongs to a different person.');
  return t;
}

/**
 * The ticket this installation created under this ID, locked for the change. Edits and deletions carry no requester:
 * SocialSell decides who may make them, and the key already limits them to this installation's own tickets.
 */
async function sourceTicket(tx: Tx, installationId: string, sourceTicketId: string) {
  const found = await tx.ticket.findUnique({ where: { installationId_sourceTicketId: { installationId, sourceTicketId } }, select: { id: true } });
  if (!found) throw new NotYet();
  await lockTicketCharges(tx, [found.id]); // the change may add, cancel or end a charge
  await tx.$queryRaw`SELECT "id" FROM "Ticket" WHERE "id" = ${found.id} FOR UPDATE`;
  return tx.ticket.findUniqueOrThrow({ where: { id: found.id }, select: { id: true, deletedAt: true, sourceUpdatedAt: true, module: true, category: true, serviceId: true, customServiceName: true, requestType: true, requestTypeSetBy: true, customer: { select: { name: true } } } });
}

type ProposalAction = EventData['proposal.viewed'] | EventData['proposal.accepted'] | EventData['proposal.rejected'];

/**
 * A proposal sent to this installation's customer, locked for the change. Nothing else can be reached. SocialSell
 * names its own ticket or request (`ticketId`); when it does, it must be the one the proposal was sent for.
 */
/** The proposal, locked, if it was sent to this installation's customer (and to this person and ticket when given). */
export async function ownProposal(tx: Tx, installationId: string, d: Pick<ProposalAction, 'proposalId' | 'requesterId' | 'ticketId'>) {
  await lockProposal(tx, d.proposalId);
  const p = await tx.proposal.findUnique({ where: { id: d.proposalId }, select: { id: true, number: true, title: true, status: true, sentAt: true, deletedAt: true, customerId: true, ticketId: true, estimatedPrice: true, currency: true, customer: { select: { name: true, installationId: true, sourceUserId: true } }, ticket: { select: { installationId: true, sourceTicketId: true } } } });
  if (!p || !p.sentAt || p.customer.installationId !== installationId) throw new AppError(404, 'PROPOSAL_NOT_FOUND', 'No proposal with this ID was sent to this installation.');
  if (d.requesterId !== undefined && p.customer.sourceUserId !== d.requesterId) throw new AppError(403, 'NOT_OWNER', 'This proposal belongs to a different person.');
  const sentFor = p.ticket?.installationId === installationId ? p.ticket.sourceTicketId : null;
  if (d.ticketId !== undefined && d.ticketId !== sentFor) throw new AppError(403, 'NOT_OWNER', 'This proposal was not sent for this ticket.');
  return p;
}

/** The customer's decision. A repeat changes nothing; a proposal no longer open for a decision is refused. */
async function decide(tx: Tx, installationId: string, d: EventData['proposal.accepted'] | EventData['proposal.rejected'], to: 'ACCEPTED' | 'REJECTED') {
  const p = await ownProposal(tx, installationId, d);
  if (p.status === to) return p.ticketId;
  if (p.deletedAt) throw conflict(`Proposal ${p.number} was deleted, so it can no longer be ${to === 'ACCEPTED' ? 'accepted' : 'rejected'}.`, 'PROPOSAL_DELETED');
  if (p.status !== 'SENT') throw conflict(`Proposal ${p.number} is ${PROPOSAL_LABEL[p.status].toLowerCase()}, so it can no longer be ${to === 'ACCEPTED' ? 'accepted' : 'rejected'}.`, 'PROPOSAL_NOT_OPEN');
  // A decision on a price the customer was not shown (it changed and was sent again meanwhile) is not recorded.
  const shownOther = (d.currency !== undefined && d.currency.toUpperCase() !== p.currency)
    || (d.amount !== undefined && (p.estimatedPrice == null || !p.estimatedPrice.equals(d.amount)));
  if (shownOther) throw conflict(`Proposal ${p.number} was changed after the customer saw it. SocialSell has the new version.`, 'PROPOSAL_CHANGED');
  const actor = asCustomer(d.decidedBy?.name || p.customer.name);
  await setProposalStatus(tx, actor, p.id, to);
  // The customer's note: their reason when rejecting, or a message with their acceptance.
  const note = d.note ?? ('reason' in d ? d.reason : undefined);
  if (note) await addActivity(tx, actor, { customerId: p.customerId, ticketId: p.ticketId, proposalId: p.id, type: 'PROPOSAL_FEEDBACK', summary: to === 'REJECTED' ? `Customer's reason for rejecting ${p.number}: ${note}` : `Customer's note on accepting ${p.number}: ${note}` });
  return p.ticketId;
}

/** The customer's answer to an additional fee. A repeat changes nothing; an answer to another amount than the fee's is refused. */
async function decideFee(tx: Tx, installationId: string, d: EventData['ticket.fee.approved'], approved: boolean) {
  const f = await ownFee(tx, installationId, d);
  if ((d.amount !== undefined && !f.amount.equals(d.amount)) || (d.currency !== undefined && d.currency.toUpperCase() !== f.currency)) throw conflict(`Fee ${f.number} is not the amount the customer was shown.`, 'FEE_CHANGED');
  const actor = asCustomer(d.decidedBy?.name || f.ticket.customer.name);
  if (approved) await approveFee(tx, actor, f.id);
  else await declineFee(tx, actor, f.id, d.note);
  return f.ticketId;
}

const handlers: { [T in EventType]: (tx: Tx, job: Job, d: EventData[T]) => Promise<string | null> } = {
  'connection.test': async () => null,

  /** Recorded once per sending, in the proposal's history. Changes nothing else. */
  async 'proposal.viewed'(tx, { installationId }, d) {
    const p = await ownProposal(tx, installationId, d);
    const seen = await tx.activity.findFirst({ where: { proposalId: p.id, type: 'PROPOSAL_VIEWED', createdAt: { gte: p.sentAt! } }, select: { id: true } });
    if (!seen && p.status !== 'DRAFT' && !p.deletedAt) await addActivity(tx, asCustomer(d.viewedBy?.name || p.customer.name), { customerId: p.customerId, ticketId: p.ticketId, proposalId: p.id, type: 'PROPOSAL_VIEWED', summary: `Customer viewed proposal ${p.number}: ${p.title}` });
    return p.ticketId;
  },
  'proposal.accepted': (tx, { installationId }, d) => decide(tx, installationId, d, 'ACCEPTED'),
  'proposal.rejected': (tx, { installationId }, d) => decide(tx, installationId, d, 'REJECTED'),
  'ticket.fee.approved': (tx, { installationId }, d) => decideFee(tx, installationId, d, true),
  'ticket.fee.declined': (tx, { installationId }, d) => decideFee(tx, installationId, d, false),

  async 'ticket.created'(tx, { installationId, ticketNumber }, d) {
    const customer = await ownCustomer(tx, installationId, d.requester);
    const existing = await tx.ticket.findUnique({ where: { installationId_sourceTicketId: { installationId, sourceTicketId: d.ticketId } }, select: { id: true, customerId: true } });
    if (existing) {
      if (existing.customerId !== customer.id) throw new AppError(409, 'DUPLICATE_TICKET_ID', 'This ticket ID is already used by a different person.');
      return existing.id;
    }
    const { ticketId, requester: _requester, serviceId: _serviceId, customService: _customService, ...rest } = d;
    // A service CareBridge no longer has still makes it a service request.
    const requestType = d.requestType ?? requestTypeOf({ ...rest, hasService: !!(d.serviceId || d.customService) });
    const t = await tickets.createTicket(tx, asCustomer(customer.name), { ...rest, requestType, ...(await requestedService(tx, d)), customerId: customer.id, source: 'SOCIALSELL', installationId, sourceTicketId: ticketId, number: ticketNumber });
    await fixedPriceFor(tx, t.id);
    return t.id;
  },

  /** Overwrites the details with SocialSell's current values. Ignored once deleted, or if a later edit was already applied. */
  async 'ticket.updated'(tx, { installationId }, d) {
    const t = await sourceTicket(tx, installationId, d.ticketId);
    const at = new Date(d.updatedAt);
    if (t.deletedAt || (t.sourceUpdatedAt && t.sourceUpdatedAt >= at)) return t.id;
    const actor = asCustomer(t.customer.name), service = await requestedService(tx, d);
    // What it is follows the edit, unless staff corrected it here, or nothing it depends on was changed.
    const hasService = 'serviceId' in service ? !!(d.serviceId || d.customService) : !!(t.serviceId || t.customServiceName);
    const same = d.module === t.module && d.category === t.category && (!('serviceId' in service) || (service.serviceId === t.serviceId && service.customServiceName === t.customServiceName));
    const requestType = t.requestTypeSetBy || (!d.requestType && same) ? t.requestType : d.requestType ?? requestTypeOf({ ...d, hasService });
    await tickets.updateTicket(tx, actor, t.id, { subject: d.subject, description: d.description, category: d.category, module: d.module, ...service, requestType });
    if ('serviceId' in service && service.serviceId !== t.serviceId) await fixedPriceFor(tx, t.id, { changed: true });
    await tickets.changePriority(tx, actor, t.id, d.priority);
    await tx.ticket.update({ where: { id: t.id }, data: { sourceUpdatedAt: at } });
    return t.id;
  },

  async 'ticket.deleted'(tx, { installationId }, d) {
    const t = await sourceTicket(tx, installationId, d.ticketId);
    await tickets.markDeleted(tx, { type: 'SYSTEM', id: null, name: 'SocialSell' }, t.id, new Date(d.deletedAt));
    return t.id;
  },

  async 'ticket.reply_added'(tx, { installationId }, d) {
    const t = await ownTicket(tx, installationId, d.ticketId, d.requesterId);
    const seen = await tx.ticketReply.findUnique({ where: { ticketId_externalRef: { ticketId: t.id, externalRef: d.replyId } }, select: { id: true } });
    if (!seen) await tickets.addReply(tx, asCustomer(t.customer.name), t.id, { body: d.body, externalRef: d.replyId, fromCustomer: true });
    return t.id;
  },

  /**
   * The requester's reply, added once per reply ID. A reply on a closed or rejected ticket reopens it, so the message
   * is never lost and reaches the team's open queue. Customer messages are never sent back to SocialSell.
   * One from SocialSell's support team (`authorRole`) is not the requester's: it is kept as a support reply.
   */
  async 'ticket.reply.created'(tx, { installationId }, d) {
    if (d.reply.authorRole === 'support') {
      const { id } = await sourceTicket(tx, installationId, d.ticketId);
      const had = await tx.ticketReply.findUnique({ where: { ticketId_externalRef: { ticketId: id, externalRef: d.reply.id } }, select: { id: true } });
      if (!had) await tickets.addSocialSellReply(tx, id, { body: d.reply.message, externalRef: d.reply.id, author: d.reply.author, writtenAt: new Date(d.reply.createdAt) });
      return id;
    }
    const t = await ownTicket(tx, installationId, d.ticketId, d.reply.author.id);
    const seen = await tx.ticketReply.findUnique({ where: { ticketId_externalRef: { ticketId: t.id, externalRef: d.reply.id } }, select: { id: true } });
    if (seen) return t.id;
    const actor = asCustomer(t.customer.name);
    if (t.status === 'CLOSED' || t.status === 'REJECTED') await tickets.reopenTicket(tx, actor, t.id);
    await tickets.addReply(tx, actor, t.id, { body: d.reply.message, externalRef: d.reply.id, fromCustomer: true, writtenAt: new Date(d.reply.createdAt) });
    return t.id;
  },

  async 'ticket.closed'(tx, { installationId }, d) {
    const t = await ownTicket(tx, installationId, d.ticketId, d.requesterId);
    await tickets.changeStatus(tx, asCustomer(t.customer.name), t.id, 'CLOSED');
    return t.id;
  },

  async 'ticket.reopened'(tx, { installationId }, d) {
    const t = await ownTicket(tx, installationId, d.ticketId, d.requesterId);
    if (['COMPLETED', 'REJECTED', 'CLOSED'].includes(t.status)) await tickets.reopenTicket(tx, asCustomer(t.customer.name), t.id);
    return t.id;
  },
};

/** Returns the ticket concerned. */
export const handle = (tx: Tx, job: Job) => (handlers[job.type] as (tx: Tx, job: Job, d: unknown) => Promise<string | null>)(tx, job, job.payload);

export interface ReceivedFile { ticketId: string; requesterId: string; attachment: { id: string; fileName: string; contentType: string; size: number; sha256: string; content: string } }

/**
 * A file the customer attached to a ticket or request in SocialSell (POST /api/webhooks/socialsell/attachments). Only
 * this installation's own ticket can be reached, and only for the person who raised it. 404 TICKET_NOT_FOUND while
 * the ticket's ticket.created is still being processed (worth retrying). The bytes are checked, stored, then linked;
 * the same content twice is stored once.
 */
export async function receiveCustomerFile(installationId: string, d: ReceivedFile) {
  const t = await prisma.ticket.findUnique({ where: { installationId_sourceTicketId: { installationId, sourceTicketId: d.ticketId } }, select: { id: true, number: true, deletedAt: true, customer: { select: { name: true, sourceUserId: true } } } });
  if (!t) throw new NotYet();
  if (t.customer.sourceUserId !== d.requesterId) throw new AppError(403, 'NOT_OWNER', 'This ticket belongs to a different person.');
  if (t.deletedAt) throw conflict('This ticket was deleted in SocialSell, so files can no longer be added.', 'TICKET_DELETED');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(d.attachment.content) || d.attachment.content.length % 4) throw new AppError(422, 'UPLOAD', 'The file content is not valid base64.');
  const stored = await storeReceived({ ...d.attachment, content: Buffer.from(d.attachment.content, 'base64') });
  try {
    const r = await transaction((tx) => tickets.addCustomerFile(tx, asCustomer(t.customer.name), t.id, stored, d.attachment.id));
    return { status: r.duplicate ? 'duplicate' as const : 'stored' as const, attachmentId: r.attachmentId, fileName: r.fileName, ticketId: t.id, ticketNumber: t.number };
  } catch (e) {
    await removeStored(stored.storageKey);
    throw e;
  }
}

export interface RemovedFile { ticketId: string; requesterId: string; attachment: { id: string; careBridgeId?: string; sha256: string } }

/**
 * A file the customer removed in SocialSell (POST /api/webhooks/socialsell/attachments/remove). Same reach as
 * receiveCustomerFile: this installation's own ticket, for the person who raised it, and only a customer file on it.
 * Answers once the file is gone (removed, or already removed); the stored bytes are deleted after the commit.
 */
export async function removeCustomerFile(installationId: string, d: RemovedFile) {
  const t = await prisma.ticket.findUnique({ where: { installationId_sourceTicketId: { installationId, sourceTicketId: d.ticketId } }, select: { id: true, number: true, deletedAt: true, customer: { select: { name: true, sourceUserId: true } } } });
  if (!t) throw new NotYet();
  if (t.customer.sourceUserId !== d.requesterId) throw new AppError(403, 'NOT_OWNER', 'This ticket belongs to a different person.');
  if (t.deletedAt) throw conflict('This ticket was deleted in SocialSell, so its files can no longer be changed.', 'TICKET_DELETED');
  const r = await transaction((tx) => tickets.removeCustomerFile(tx, asCustomer(t.customer.name), t.id, d.attachment));
  if (r.storageKey) await removeStored(r.storageKey).catch((e: unknown) => console.error(`removing stored file of attachment ${r.attachmentId}`, e));
  return { status: r.removed ? 'removed' as const : 'already_removed' as const, attachmentId: r.attachmentId, fileName: r.fileName, ticketId: t.id, ticketNumber: t.number };
}
