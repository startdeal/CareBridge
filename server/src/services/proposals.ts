import { PROPOSAL_LABEL, nextProposalStatuses, nextTechnicalStatuses, type NotificationType, type ProposalStatus } from '@sscc/shared';
import { publicProposal } from '../integration/serializers.ts';
import { AppError, badRequest, conflict, forbidden } from '../lib/errors.ts';
import { assertWholeAmount } from '../lib/money.ts';
import type { Prisma, Tx } from '../lib/prisma.ts';
import { closeOrders, covers, lockProposal, lockTicketCharges, settledWhere } from './charges.ts';
import type { Actor } from './context.ts';
import { checkIncludedFees, includedFeesChanged, setIncludedFees } from './fees.ts';
import { addActivity, audit, diff, emitEvent, nextNumber, notify } from './records.ts';
import { usersWith } from './roles.ts';
import { failedWhere, isShownInSocialSell, NOT_SENT, queuePaymentForInstallation, queueProposalDeleted, queueProposalForInstallation, queueProposalWithdrawn, REPLACED } from '../webhooks/outbound.ts';
import { syncFromProposal } from './tickets.ts';

const include = { customer: { select: { id: true, name: true, socialSellAccountId: true } }, ticket: { select: { id: true, number: true, externalRef: true, assigneeId: true, customerId: true } } } satisfies Prisma.ProposalInclude;

export interface ProposalInput {
  customerId: string; ticketId?: string | null; serviceId?: string | null; /** For a service outside the catalogue. */ customServiceName?: string; title: string; description: string;
  estimatedPrice?: number | null; currency: string; estimatedDays?: number | null; internalNotes: string;
  /** Unpaid fees of the ticket whose amounts the price already contains. */
  includedFeeIds?: string[];
}

export async function assertTicketBelongs(tx: Tx, ticketId: string, customerId: string) {
  const t = await tx.ticket.findUnique({ where: { id: ticketId }, select: { customerId: true } });
  if (t?.customerId !== customerId) throw badRequest('That ticket belongs to a different customer.');
}

/** Prices are only ever the ones entered: none is taken from the catalogue or from the customer's request. */
export async function createProposal(tx: Tx, actor: Actor, { includedFeeIds, ...input }: ProposalInput) {
  if (input.ticketId) await assertTicketBelongs(tx, input.ticketId, input.customerId);
  if (includedFeeIds?.length) await lockTicketCharges(tx, [input.ticketId]);
  const p = await tx.proposal.create({ data: { ...input, customServiceName: input.serviceId ? '' : input.customServiceName, number: await nextNumber(tx, 'SP'), createdById: actor.id! } });
  if (includedFeeIds?.length) await setIncludedFees(tx, p, includedFeeIds);
  await addActivity(tx, actor, { customerId: p.customerId, ticketId: p.ticketId, proposalId: p.id, type: 'PROPOSAL_CREATED', summary: `Proposal ${p.number} created: ${p.title}` });
  await audit(tx, actor, 'proposal.create', 'Proposal', { id: p.id, name: p.number });
  return p;
}

export async function updateProposal(tx: Tx, actor: Actor, id: string, input: Partial<Omit<ProposalInput, 'customerId'>>) {
  await lockProposal(tx, id);
  const p = await tx.proposal.findUniqueOrThrow({ where: { id } });
  const { includedFeeIds, ...data } = input;
  if (data.serviceId) data.customServiceName = '';
  // A catalogue service's price does not carry over to a custom one: its price has to be entered.
  if (data.serviceId === null && p.serviceId && data.estimatedPrice === undefined) data.estimatedPrice = null;
  if (p.deletedAt) throw conflict(`Proposal ${p.number} was deleted and can no longer be changed.`, 'PROPOSAL_DELETED');
  const changes = diff(p, data);
  const included = (await tx.ticketFee.findMany({ where: { includedInId: id }, select: { id: true } })).map((f) => f.id).sort();
  // The fees belong to the ticket: another ticket starts without any.
  const fees = includedFeeIds ?? ('ticketId' in changes ? [] : undefined);
  if (fees && String([...new Set(fees)].sort()) !== String(included)) changes.includedFees = { from: included, to: fees };
  if (!Object.keys(changes).length) return;
  // What the customer has been shown must not change underneath them; private notes can.
  if (p.status !== 'DRAFT' && Object.keys(changes).some((k) => k !== 'internalNotes')) throw conflict('Only draft proposals can be edited. Move it back to Draft first.');
  if ('estimatedPrice' in changes || 'currency' in changes) assertWholeAmount(data.estimatedPrice === undefined ? p.estimatedPrice : data.estimatedPrice, data.currency ?? p.currency, 'estimatedPrice');
  if (data.ticketId) await assertTicketBelongs(tx, data.ticketId, p.customerId);
  const next = await tx.proposal.update({ where: { id }, data });
  if (changes.includedFees) await setIncludedFees(tx, next, fees!);
  await audit(tx, actor, 'proposal.update', 'Proposal', { id, name: p.number }, { fields: Object.keys(changes) });
}

/**
 * With `technical`, the person holds only tickets.propose (a Developer): they may send, take back or cancel, never record
 * a decision, and the people who manage proposals are told when one is sent.
 */
export async function setProposalStatus(tx: Tx, actor: Actor, id: string, to: ProposalStatus, o: { technical?: boolean } = {}) {
  await lockProposal(tx, id);
  const p = await tx.proposal.findUniqueOrThrow({ where: { id }, include });
  if (p.status === to) return p;
  if (p.deletedAt) throw conflict(`Proposal ${p.number} was deleted, so its status can no longer change.`, 'PROPOSAL_DELETED');
  if (!nextProposalStatuses(p.status).includes(to)) throw conflict(`A proposal cannot move from ${PROPOSAL_LABEL[p.status]} to ${PROPOSAL_LABEL[to]}.`, 'INVALID_TRANSITION');
  if (o.technical && !nextTechnicalStatuses(p.status).includes(to)) throw forbidden('Only an admin or the people who manage proposals can do this.');
  // A paid proposal keeps its amount: it cannot go back to draft, where the price could be edited.
  if (to === 'DRAFT' && (await tx.payment.count({ where: { proposalId: id, status: { in: ['SUCCESSFUL', 'REFUNDED'] } } }))) {
    throw conflict(`Proposal ${p.number} has been paid, so it cannot go back to draft. Create a new proposal instead.`, 'PROPOSAL_PAID');
  }
  if (to === 'DRAFT' && (await isDecidedInSocialSell(tx, p))) throw conflict(`${p.number} already has a decision, so it cannot be changed. Make a new version instead.`, 'PROPOSAL_DECIDED');
  if (to === 'SENT') {
    // What the customer accepts is the final price, so there has to be one.
    if (p.estimatedPrice == null) throw new AppError(422, 'PROPOSAL_INCOMPLETE', 'Enter the final price and a description before sending this proposal to the customer.');
    assertWholeAmount(p.estimatedPrice, p.currency, 'estimatedPrice');
    await checkIncludedFees(tx, p);
  }
  const at = new Date();
  // A cancelled proposal is no longer offered for payment. A payment the provider still completes later is recorded.
  if (to === 'CANCELLED') await closePendingPayments(tx, id, 'The proposal was cancelled');
  const next = await tx.proposal.update({
    where: { id },
    data: {
      status: to,
      ...(to === 'DRAFT' && { decidedAt: null }),
      ...(to === 'SENT' && { sentAt: at, decidedAt: null }),
      ...((to === 'ACCEPTED' || to === 'REJECTED') && { decidedAt: at }),
      ...(to === 'DELIVERED' && { deliveredAt: at }),
    },
    include,
  });
  await addActivity(tx, actor, { customerId: p.customerId, ticketId: p.ticketId, proposalId: id, type: `PROPOSAL_${to}`, summary: `Proposal ${p.number} ${to === 'DRAFT' ? 'moved back to draft' : PROPOSAL_LABEL[to].toLowerCase()}: ${p.title}` });
  await audit(tx, actor, 'proposal.status', 'Proposal', { id, name: p.number }, { status: { from: p.status, to } });
  const decided = to === 'ACCEPTED' || to === 'REJECTED';
  if (decided || (to === 'SENT' && o.technical)) {
    const type: NotificationType = to === 'ACCEPTED' ? 'PROPOSAL_ACCEPTED' : to === 'REJECTED' ? 'PROPOSAL_REJECTED' : 'PROPOSAL_SENT';
    const managers = (await usersWith(tx, 'services.manage', 'customers.view_all')).map((u) => u.id);
    await notify(tx, actor, [...(decided ? [p.createdById, p.ticket?.assigneeId] : []), ...managers], { type, title: decided ? `Proposal ${to.toLowerCase()}` : `${actor.name} sent a proposal`, body: `${p.number} · ${p.title} · ${p.customer.name}`, customerId: p.customerId, ticketId: p.ticketId, proposalId: id });
  }
  // Customers only hear about proposals that were actually sent to them.
  if (to === 'SENT' || p.sentAt) await emitEvent(tx, to === 'SENT' ? 'proposal.sent' : 'proposal.status_changed', { customerId: p.customerId, ticketId: p.ticketId, proposalId: id }, { proposal: publicProposal(next), previousStatus: p.status }, actor);
  if (p.ticketId && to === 'SENT') await syncFromProposal(tx, actor, p.ticketId, 'PROPOSAL_SENT');
  if (p.ticketId && to === 'ACCEPTED') await syncFromProposal(tx, actor, p.ticketId, 'IN_PROGRESS', ['PROPOSAL_SENT', 'AWAITING_APPROVAL']);
  // A rejected, withdrawn or cancelled offer hands the ticket back for review, unless another proposal on it is still with the customer.
  const released = to === 'REJECTED' || (p.status === 'SENT' && (to === 'DRAFT' || to === 'CANCELLED'));
  if (p.ticketId && released && !(await tx.proposal.count({ where: { ticketId: p.ticketId, status: 'SENT', deletedAt: null, id: { not: id } } }))) {
    await syncFromProposal(tx, actor, p.ticketId, 'UNDER_REVIEW', ['PROPOSAL_SENT', 'AWAITING_APPROVAL']);
  }
  // The fees in its price are charged by the proposal while it is offered or accepted, and by themselves otherwise.
  const charges = async (status: string) => covers({ status, deletedAt: null, payments: await tx.payment.findMany({ where: { proposalId: id, ...settledWhere }, select: { id: true }, take: 1 }) });
  const now = await charges(to);
  if (now !== (await charges(p.status))) await includedFeesChanged(tx, id, now);
  return next;
}

/**
 * Whether SocialSell has this proposal and a decision was made on it. SocialSell treats a decision as final: it ignores
 * any later version with the same ID, so a changed offer has to be a new proposal.
 */
export async function isDecidedInSocialSell(db: Tx, p: { id: string; status: string; decidedAt: Date | null }) {
  if (!(p.status === 'REJECTED' || (p.status === 'CANCELLED' && p.decidedAt))) return false;
  return (await db.webhookDelivery.count({ where: { installationId: { not: null }, status: { not: 'FAILED' }, event: { proposalId: p.id, type: 'proposal.sent' } } })) > 0;
}

/**
 * Moves a proposal back to draft or, once it was decided in SocialSell, makes a new draft with the same details and
 * leaves the decided one as it is. Asking again while that draft is still unsent returns the same draft.
 * Returns the proposal to continue with.
 */
export async function draftAgain(tx: Tx, actor: Actor, id: string, o: { technical?: boolean } = {}) {
  await lockProposal(tx, id);
  const p = await tx.proposal.findUniqueOrThrow({ where: { id } });
  if (p.deletedAt || o.technical || !(await isDecidedInSocialSell(tx, p))) return { ...(await setProposalStatus(tx, actor, id, 'DRAFT', o)), created: false };
  const last = await tx.auditLog.findFirst({ where: { entityType: 'Proposal', entityId: id, action: 'proposal.revise' }, orderBy: { createdAt: 'desc' }, select: { details: true } });
  const lastId = (last?.details as { newId?: string } | null)?.newId;
  const open = lastId ? await tx.proposal.findFirst({ where: { id: lastId, status: 'DRAFT', deletedAt: null } }) : null;
  if (open) return { ...open, created: false };
  // A decision staff recorded is unknown to SocialSell, where the old offer would stay open beside the new one.
  const own = await tx.activity.count({ where: { proposalId: id, actorType: 'CUSTOMER', type: { in: ['PROPOSAL_ACCEPTED', 'PROPOSAL_REJECTED'] } } });
  if (!own) await queueProposalWithdrawn(tx, id, actor);
  const next = await createProposal(tx, actor, {
    customerId: p.customerId, ticketId: p.ticketId, serviceId: p.serviceId, customServiceName: p.customServiceName, title: p.title, description: p.description,
    estimatedPrice: p.estimatedPrice == null ? null : Number(p.estimatedPrice), currency: p.currency, estimatedDays: p.estimatedDays, internalNotes: p.internalNotes,
    includedFeeIds: (await tx.ticketFee.findMany({ where: { includedInId: id, status: 'OPEN', payments: { none: settledWhere } }, select: { id: true } })).map((f) => f.id),
  });
  await addActivity(tx, actor, { customerId: p.customerId, ticketId: p.ticketId, proposalId: id, type: 'PROPOSAL_REVISED', summary: `Proposal ${p.number} is being revised as ${next.number}` });
  await audit(tx, actor, 'proposal.revise', 'Proposal', { id, name: p.number }, { newId: next.id, 'New version': next.number });
  return { ...next, created: true };
}

/**
 * Delivers a sent proposal to the customer's SocialSell installation again, with its current details: for one sent
 * before proposals reached SocialSell, or one whose delivery was refused. Its earlier copies that were not delivered
 * yet are superseded (marked failed, so they no longer hold it up). SocialSell keeps one proposal per ID, so this
 * never creates a second one there. The status, the ticket and notifications are unchanged. Returns how many earlier
 * copies were superseded.
 */
export async function resendProposal(tx: Tx, actor: Actor, id: string) {
  await lockProposal(tx, id);
  const p = await tx.proposal.findUniqueOrThrow({ where: { id }, select: { number: true, status: true, deletedAt: true } });
  if (p.deletedAt) throw conflict(`Proposal ${p.number} was deleted.`, 'PROPOSAL_DELETED');
  if (p.status !== 'SENT') throw conflict(`Only a proposal waiting for the customer can be sent again; ${p.number} is ${PROPOSAL_LABEL[p.status].toLowerCase()}.`, 'PROPOSAL_NOT_OPEN');
  const old = await replaceCopies(tx, actor, id);
  if (!(await queueProposalForInstallation(tx, 'proposal.sent', id, 'SENT', actor))) throw conflict('This customer cannot receive proposals in SocialSell (added in CareBridge, or no update address).', 'NOT_CONNECTED');
  await old.sendPayments();
  await audit(tx, actor, 'proposal.resend', 'Proposal', { id, name: p.number });
  return old.count;
}

/**
 * Marks what has not reached SocialSell about a proposal as replaced, before a fresh copy is queued: everything still
 * waiting (it would hold the fresh copy back), and what failed. Payment updates among what was waiting are not part of the fresh copy, so
 * sendPayments() queues them again after it, as the payments are now.
 */
async function replaceCopies(tx: Tx, actor: Actor, proposalId: string) {
  const old = await tx.webhookDelivery.findMany({
    where: { installationId: { not: null }, event: { proposalId }, OR: [{ status: 'PENDING' }, { AND: [failedWhere, { event: { type: { not: 'proposal.payment.updated' } } }] }] },
    select: { id: true, event: { select: { type: true, payload: true } } },
  });
  const { count } = await tx.webhookDelivery.updateMany({ where: { id: { in: old.map((d) => d.id) }, status: { not: 'DELIVERED' } }, data: { status: 'FAILED', lastError: `${REPLACED} a new copy sent by ${actor.name}` } });
  const payments = new Set(old.filter((d) => d.event.type === 'proposal.payment.updated').map((d) => (d.event.payload as { payment: { id: string } }).payment.id));
  return { count, sendPayments: async () => { for (const id of payments) await queuePaymentForInstallation(tx, id); } };
}

const closePendingPayments = (tx: Tx, proposalId: string, reason: string) => closeOrders(tx, { proposalId }, reason);

/**
 * Deletes (archives) a proposal: it stays in the database with its history, audit entries and payments, but is left
 * out of lists, can no longer change, and SocialSell stops showing it. Not the same as cancelling, which keeps it
 * visible with the status Cancelled. Refused once it has been paid. The caller checks who may do it.
 */
export async function deleteProposal(tx: Tx, actor: Actor, id: string, reason: string) {
  await lockProposal(tx, id);
  const p = await tx.proposal.findUniqueOrThrow({ where: { id }, select: { id: true, number: true, title: true, status: true, sentAt: true, deletedAt: true, customerId: true, ticketId: true } });
  if (p.deletedAt) return false;
  const paid = await tx.payment.findFirst({ where: { proposalId: id, status: 'SUCCESSFUL' }, select: { id: true } });
  if (paid) throw conflict(`Proposal ${p.number} has a completed payment, so it cannot be deleted. Refund the payment first (with the payment provider), or cancel the proposal instead.`, 'PROPOSAL_PAID');
  await closePendingPayments(tx, id, 'The proposal was deleted');
  await tx.proposal.update({ where: { id }, data: { deletedAt: new Date(), deletedById: actor.id, deletedByName: actor.name } });
  await addActivity(tx, actor, { customerId: p.customerId, ticketId: p.ticketId, proposalId: id, type: 'PROPOSAL_DELETED', summary: `Proposal ${p.number} deleted: ${p.title}${reason ? ` (${reason})` : ''}`, isInternal: true });
  await audit(tx, actor, 'proposal.delete', 'Proposal', { id, name: p.number }, { status: p.status, ...(reason ? { reason } : {}) });
  // Earlier copies not delivered yet are not sent after the deletion.
  await tx.webhookDelivery.updateMany({ where: { status: 'PENDING', installationId: { not: null }, event: { proposalId: id } }, data: { status: 'FAILED', lastError: `${NOT_SENT} the proposal was deleted by ${actor.name}` } });
  await queueProposalDeleted(tx, id, actor);
  // An offer the customer was still considering no longer holds the ticket.
  if (p.ticketId && p.status === 'SENT' && !(await tx.proposal.count({ where: { ticketId: p.ticketId, status: 'SENT', deletedAt: null, id: { not: id } } }))) {
    await syncFromProposal(tx, actor, p.ticketId, 'UNDER_REVIEW', ['PROPOSAL_SENT', 'AWAITING_APPROVAL']);
  }
  await includedFeesChanged(tx, id, false);
  return true;
}

/** `waiting`: nothing to send, but SocialSell has not received everything yet (it is delivered by itself). */
export interface HistoricalSync { checked: number; queued: { number: string; sent: boolean; status: boolean }[]; waiting: string[]; skipped: { number: string; reason: string }[] }

/**
 * Brings SocialSell up to date with proposals sent before proposals reached it, or whose delivery was refused or
 * stopped: every sent, not deleted proposal of a customer who came from SocialSell (only to that customer's own
 * installation). One that never arrived is sent again with its current details, followed by its current status if
 * that is no longer Sent; one that arrived but whose later status never did gets that status. One withdrawn and sent
 * again counts as arrived only if the copy from the last sending did, not an earlier one. Earlier copies still
 * waiting are replaced. One with no ticket that was delivered before SocialSell supported those is sent once
 * more, as it may not have been kept. SocialSell keeps one proposal per ID, so running this again, or after a retry, never creates a
 * second one. With dryRun nothing is queued. Internal notes are never sent.
 */
export async function syncHistoricalProposals(tx: Tx, actor: Actor, o: { dryRun: boolean; proposalIds?: string[] }): Promise<HistoricalSync> {
  const list = await tx.proposal.findMany({
    where: { deletedAt: null, sentAt: { not: null }, status: { not: 'DRAFT' }, customer: { installationId: { not: null }, sourceUserId: { not: null } }, ...(o.proposalIds && { id: { in: o.proposalIds } }) },
    orderBy: { sentAt: 'asc' },
    select: { id: true, number: true, status: true, sentAt: true, description: true, estimatedPrice: true, customer: { select: { installation: { select: { outboundUrl: true } } } } },
  });
  const out: HistoricalSync = { checked: list.length, queued: [], waiting: [], skipped: [] };
  for (const p of list) {
    if (!p.customer.installation?.outboundUrl) { out.skipped.push({ number: p.number, reason: 'The installation has no update address' }); continue; }
    if (p.estimatedPrice == null || !p.description.trim()) { out.skipped.push({ number: p.number, reason: 'No price or description; SocialSell would refuse it' }); continue; }
    const events = await tx.webhookDelivery.findMany({
      where: { installationId: { not: null }, event: { proposalId: p.id, type: { in: ['proposal.sent', 'proposal.withdrawn', 'proposal.status.updated'] } } },
      orderBy: { event: { seq: 'desc' } }, select: { status: true, attempts: true, event: { select: { type: true, payload: true } } },
    });
    // Delivered, or waiting and not refused yet. A copy that keeps being refused is replaced.
    const live = events.filter((d) => d.status === 'DELIVERED' || (d.status === 'PENDING' && d.attempts === 0));
    // A waiting copy that keeps being refused (e.g. one in the format SocialSell rejected) holds every later update
    // for the proposal behind it, so the proposal is sent afresh and everything still waiting is replaced.
    const stuck = events.some((d) => d.status === 'PENDING' && d.attempts > 0);
    const current = (payload: unknown) => { const at = (payload as { sentAt?: string } | null)?.sentAt; return !at || !p.sentAt || new Date(at) >= p.sentAt; };
    const needSent = stuck || !live.some((d) => d.event.type === 'proposal.sent' && isShownInSocialSell(d.event.payload) && current(d.event.payload));
    // The last status SocialSell has (or will have, once what is waiting arrives). Withdrawn there is Cancelled here.
    const latest = live[0];
    let known: ProposalStatus = needSent || !latest || latest.event.type === 'proposal.sent' ? 'SENT'
      : latest.event.type === 'proposal.withdrawn' ? 'CANCELLED' : (latest.event.payload as { status: ProposalStatus }).status;
    // A decision the customer made in SocialSell is already there (it is not echoed back).
    if (known === 'SENT' && !needSent) {
      const own = await tx.activity.findFirst({ where: { proposalId: p.id, actorType: 'CUSTOMER', type: { in: ['PROPOSAL_ACCEPTED', 'PROPOSAL_REJECTED'] } }, orderBy: { createdAt: 'desc' }, select: { type: true } });
      if (own) known = own.type === 'PROPOSAL_ACCEPTED' ? 'ACCEPTED' : 'REJECTED';
    }
    const needStatus = p.status !== 'SENT' && known !== p.status;
    if (!needSent && !needStatus) { if (live.some((d) => d.status === 'PENDING')) out.waiting.push(p.number); continue; }
    out.queued.push({ number: p.number, sent: needSent, status: needStatus });
    if (o.dryRun) continue;
    const old = needSent ? await replaceCopies(tx, actor, p.id) : null;
    if (needSent) await queueProposalForInstallation(tx, 'proposal.sent', p.id, 'SENT', actor);
    if (needStatus) await queueProposalForInstallation(tx, 'proposal.status_changed', p.id, known, actor);
    await old?.sendPayments();
  }
  if (!o.dryRun && out.queued.length) await audit(tx, actor, 'proposal.sync_socialsell', 'Proposal', { name: `${out.queued.length} proposals` }, { proposals: out.queued.map((q) => q.number) });
  return out;
}
