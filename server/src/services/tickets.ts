// All ticket changes. Used by the admin API and the integration API alike, so both follow the same rules.
// Every function expects to run inside a transaction.
import { PRIORITY_LABEL, STATUS_LABEL, externalStatus, isFinished, nextStatuses, type NotificationType, type OutboundEventType, type Priority, type RequestType, type TicketCategory, type TicketStatus } from '@sscc/shared';
import { publicReply, publicTicket, publicTicketSelect } from '../integration/serializers.ts';
import { AppError, badRequest, conflict } from '../lib/errors.ts';
import { Prisma, type Tx } from '../lib/prisma.ts';
import { removeStored, type StoredFile } from '../lib/uploads.ts';
import { ticketReaders } from './access.ts';
import type { Actor } from './context.ts';
import { signalTicket } from './live.ts';
import { addActivity, audit, diff, emitEvent, nextNumber, notify } from './records.ts';
import { closeOrders, lockTicketCharges } from './charges.ts';
import { ticketEnded } from './fees.ts';
import { requestTypeOf } from './request-type.ts';
import { usersWith } from './roles.ts';
import { queueResolutionForInstallation, replyDeliveries } from '../webhooks/outbound.ts';

const include = { customer: { select: { id: true, name: true, accountManagerId: true } }, assignee: { select: { id: true, name: true } } } satisfies Prisma.TicketInclude;
export type LoadedTicket = Prisma.TicketGetPayload<{ include: typeof include }>;

/**
 * Locks the row so concurrent edits are applied one after another. A ticket deleted in SocialSell is read-only:
 * the customer can no longer see it, so nothing more may be said or changed on it.
 */
export async function lockTicket(tx: Tx, id: string, o: { deleted?: 'allow' } = {}): Promise<LoadedTicket> {
  await tx.$queryRaw`SELECT "id" FROM "Ticket" WHERE "id" = ${id} FOR UPDATE`;
  const t = await tx.ticket.findUniqueOrThrow({ where: { id }, include });
  if (t.deletedAt && o.deleted !== 'allow') throw conflict('This ticket was deleted in SocialSell, so it can no longer be changed.', 'TICKET_DELETED');
  return t;
}

const oversight = async (tx: Tx) => (await usersWith(tx, 'tickets.view_all', 'tickets.assign')).map((u) => u.id);
/** People who follow a ticket: its assignee, the customer's account manager, and whoever oversees assignment. */
const followers = async (tx: Tx, t: LoadedTicket) => [t.assigneeId, t.customer.accountManagerId, ...(await oversight(tx))];

const ids = (t: { id: string; customerId: string }) => ({ customerId: t.customerId, ticketId: t.id });
const entity = (t: { id: string; number: string }) => ({ id: t.id, name: t.number });

/** The person a ticket is assigned to, or null when they were deactivated or their role no longer opens tickets. */
export async function workingAssignee(tx: Tx, assigneeId: string | null) {
  return assigneeId && (await usersWith(tx, 'tickets.view')).some((u) => u.id === assigneeId) ? assigneeId : null;
}

/** Only people who may open the ticket are told about it. */
async function tell(tx: Tx, actor: Actor, t: LoadedTicket, to: (string | null | undefined)[], type: NotificationType, title: string) {
  await notify(tx, actor, await ticketReaders(tx, t.id, to), { type, title, body: `${t.number} · ${t.subject} · ${t.customer.name}`, ...ids(t) });
}
async function publish(tx: Tx, actor: Actor, type: OutboundEventType, t: { id: string; customerId: string }, extra: Record<string, unknown> = {}) {
  const fresh = await tx.ticket.findUniqueOrThrow({ where: { id: t.id }, select: publicTicketSelect });
  await emitEvent(tx, type, ids(t), { ticket: publicTicket(fresh), ...extra }, actor);
}
const now = () => ({ lastActivityAt: new Date() });

/** Open screens of everyone who may open this ticket (as ticketAccess in access.ts) reload it once the change is saved. */
async function refreshScreens(tx: Tx, t: LoadedTicket) {
  const own = [t.assigneeId, t.createdById, t.customer.accountManagerId];
  const all = await usersWith(tx, 'tickets.view', 'tickets.view_all');
  await signalTicket(tx, t.id, [...all, ...(await usersWith(tx, 'tickets.view')).filter((u) => own.includes(u.id))].map((u) => u.id));
}

/**
 * Stores each file once: the same content twice in one upload, or a file already attached to the ticket's request
 * (when adding to the request itself), is skipped and its upload removed. Returns what was kept and what was skipped.
 */
async function attach(tx: Tx, actor: Actor, ticketId: string, files: StoredFile[], link: { replyId?: string; noteId?: string } = {}) {
  if (!files.length) return { added: [] as StoredFile[], skipped: [] as StoredFile[] };
  const onRequest = !link.replyId && !link.noteId;
  const seen = new Set(onRequest
    ? (await tx.attachment.findMany({ where: { ticketId, replyId: null, noteId: null, sha256: { in: files.map((f) => f.sha256) } }, select: { sha256: true } })).map((a) => a.sha256)
    : []);
  const added: StoredFile[] = [], skipped: StoredFile[] = [];
  for (const f of files) (seen.has(f.sha256) ? skipped : added).push(f), seen.add(f.sha256);
  const at = Date.now(); // a millisecond apart, so files sent together keep the order they were chosen in
  if (added.length) await tx.attachment.createMany({ data: added.map((f, i) => ({ ...f, ...link, ticketId, uploadedById: actor.id, createdAt: new Date(at + i) })) });
  await Promise.all(skipped.map((f) => removeStored(f.storageKey)));
  return { added, skipped };
}

/** The assignee must be active and able to open tickets. */
export async function assertAssignable(tx: Tx, userId: string) {
  if (!(await usersWith(tx, 'tickets.view')).some((u) => u.id === userId)) throw badRequest('That person cannot be assigned tickets. They may be inactive or lack ticket access.');
}

export interface NewTicket {
  customerId: string; subject: string; description: string; category: TicketCategory; priority: Priority; module: string;
  assigneeId?: string | null; source?: 'MANUAL' | 'SOCIALSELL'; externalRef?: string | null; clientRequestId?: string | null;
  installationId?: string; sourceTicketId?: string;
  /** What the customer asked for in SocialSell: a catalogue service, or one they described. */
  serviceId?: string | null; customServiceName?: string; customServiceDescription?: string;
  /** Worked out from the rest when it is not given. */
  requestType?: RequestType;
  /** Already allocated; otherwise the next one is taken. */
  number?: string;
}
export async function createTicket(tx: Tx, actor: Actor, input: NewTicket, files: StoredFile[] = []) {
  if (input.assigneeId) await assertAssignable(tx, input.assigneeId);
  const t = await tx.ticket.create({
    data: { ...input, requestType: input.requestType ?? requestTypeOf({ ...input, hasService: !!(input.serviceId || input.customServiceName) }), number: input.number ?? await nextNumber(tx, 'SS'), status: input.assigneeId ? 'ASSIGNED' : 'NEW', createdById: actor.type === 'USER' ? actor.id : null },
    include,
  });
  await attach(tx, actor, t.id, files);
  await addActivity(tx, actor, { ...ids(t), type: 'TICKET_CREATED', summary: `Ticket ${t.number} submitted: ${t.subject}` });
  await audit(tx, actor, 'ticket.create', 'Ticket', entity(t), { priority: t.priority, source: t.source });
  const urgent = t.priority === 'URGENT';
  const watchers = [...(await usersWith(tx, 'tickets.view_all')).map((u) => u.id), t.customer.accountManagerId].filter((u) => u !== t.assigneeId);
  await tell(tx, actor, t, watchers, urgent ? 'TICKET_URGENT' : 'TICKET_NEW', urgent ? 'Urgent ticket received' : 'New ticket received');
  if (t.assignee) {
    await addActivity(tx, actor, { ...ids(t), type: 'TICKET_ASSIGNED', summary: `${t.number} assigned to ${t.assignee.name}` });
    await tell(tx, actor, t, [t.assigneeId], 'TICKET_ASSIGNED', 'Ticket assigned to you');
  }
  await publish(tx, actor, 'ticket.created', t);
  return t;
}

export async function updateTicket(tx: Tx, actor: Actor, id: string, data: { subject?: string; description?: string; category?: TicketCategory; module?: string; resolution?: string; serviceId?: string | null; customServiceName?: string; customServiceDescription?: string; requestType?: RequestType; requestTypeSetBy?: string }) {
  const t = await lockTicket(tx, id);
  const { requestTypeSetBy, ...details } = data;
  const changes = diff(t, details);
  if (!Object.keys(changes).length) return;
  await tx.ticket.update({ where: { id }, data: { ...details, ...(changes.requestType && requestTypeSetBy && { requestTypeSetBy }), ...now() } });
  await addActivity(tx, actor, { ...ids(t), type: 'TICKET_UPDATED', summary: `${t.number} details updated (${[...new Set(Object.keys(changes).map((k) => (/service/i.test(k) ? 'requested service' : k === 'requestType' ? 'request type' : k)))].join(', ')})` });
  await audit(tx, actor, 'ticket.update', 'Ticket', entity(t), changes);
  // The customer was sent the resolution when the ticket was finished, so a correction has to follow it.
  if (changes.resolution && isFinished(t.status)) await queueResolutionForInstallation(tx, id, actor);
}

/**
 * `notifyAssignee: false` is for bulk assignment, which tells each new assignee once for the whole batch.
 * `from` refuses a ticket that is not (or no longer) with that person, checked once the ticket is locked.
 */
export async function assignTicket(tx: Tx, actor: Actor, id: string, assigneeId: string | null, o: { notifyAssignee?: boolean; from?: string } = {}) {
  const t = await lockTicket(tx, id);
  if (o.from && t.assigneeId !== o.from) throw conflict('This ticket is not assigned to you.');
  if (t.assigneeId === assigneeId) return;
  if (isFinished(t.status)) throw conflict('Reopen this ticket before assigning it.');
  if (assigneeId) await assertAssignable(tx, assigneeId);
  const was = t.assignee;
  const next = await tx.ticket.update({ where: { id }, data: { assigneeId, ...now() }, include });
  const who = next.assignee?.name;
  const summary = !who ? `${t.number} unassigned from ${was!.name}` : was ? `${t.number} reassigned from ${was.name} to ${who}` : `${t.number} assigned to ${who}`;
  await addActivity(tx, actor, { ...ids(t), type: !who ? 'TICKET_UNASSIGNED' : was ? 'TICKET_REASSIGNED' : 'TICKET_ASSIGNED', summary });
  await audit(tx, actor, 'ticket.assign', 'Ticket', entity(t), { assignee: { from: was?.name ?? null, to: who ?? null } });
  if (assigneeId && o.notifyAssignee !== false) await tell(tx, actor, next, [assigneeId], was ? 'TICKET_REASSIGNED' : 'TICKET_ASSIGNED', was ? 'Ticket reassigned to you' : 'Ticket assigned to you');
  if (was) await tell(tx, actor, next, [was.id], 'TICKET_REASSIGNED', who ? `Ticket reassigned to ${who}` : 'Ticket unassigned from you');
  if (who && (t.status === 'NEW' || t.status === 'UNDER_REVIEW')) await applyStatus(tx, actor, next, 'ASSIGNED', { quiet: true });
  else if (!who && t.status === 'ASSIGNED') await applyStatus(tx, actor, next, 'UNDER_REVIEW', { quiet: true });
  if (who) await publish(tx, actor, 'ticket.assigned', t);
}

export async function changePriority(tx: Tx, actor: Actor, id: string, priority: Priority) {
  const t = await lockTicket(tx, id);
  if (t.priority === priority) return;
  await tx.ticket.update({ where: { id }, data: { priority, ...now() } });
  const change = `${PRIORITY_LABEL[t.priority]} to ${PRIORITY_LABEL[priority]}`;
  await addActivity(tx, actor, { ...ids(t), type: 'PRIORITY_CHANGED', summary: `${t.number} priority changed from ${change}` });
  await audit(tx, actor, 'ticket.priority', 'Ticket', entity(t), { priority: { from: t.priority, to: priority } });
  await tell(tx, actor, t, await followers(tx, t), 'PRIORITY_CHANGED', `Priority changed from ${change}`);
  await publish(tx, actor, 'ticket.priority_changed', t, { previousPriority: t.priority });
}

/** Writes a status and everything that follows from it. Callers check that the move is allowed. */
async function applyStatus(tx: Tx, actor: Actor, t: LoadedTicket, to: TicketStatus, o: { resolution?: string; reopen?: boolean; quiet?: boolean } = {}) {
  const at = new Date();
  await tx.ticket.update({
    where: { id: t.id },
    data: {
      status: to, ...now(),
      ...(o.resolution ? { resolution: o.resolution } : {}),
      ...(o.reopen ? { resolvedAt: null, closedAt: null, reopenCount: { increment: 1 } } : {}),
      ...(to === 'COMPLETED' || (to === 'CLOSED' && o.resolution && !t.resolvedAt) ? { resolvedAt: at } : {}),
      ...(to === 'CLOSED' || to === 'REJECTED' ? { closedAt: at } : {}),
      ...(to === 'REJECTED' ? { rejectedAt: at } : o.reopen ? { rejectedAt: null } : {}),
    },
  });
  const done = to === 'COMPLETED';
  const change = `${STATUS_LABEL[t.status]} to ${STATUS_LABEL[to]}`;
  await addActivity(tx, actor, {
    ...ids(t), type: o.reopen ? 'TICKET_REOPENED' : done ? 'TICKET_RESOLVED' : 'STATUS_CHANGED',
    summary: o.reopen ? `${t.number} reopened (${change})` : done ? `${t.number} resolved` : `${t.number} status changed from ${change}`,
  });
  await audit(tx, actor, o.reopen ? 'ticket.reopen' : 'ticket.status', 'Ticket', entity(t), { status: { from: t.status, to } });
  if (!o.quiet) await tell(tx, actor, t, await followers(tx, t), done ? 'TICKET_COMPLETED' : 'STATUS_CHANGED', done ? 'Ticket completed' : o.reopen ? 'Ticket reopened' : `Status changed from ${change}`);
  // Outside CareBridge, Fixed and Reopened read as the statuses SocialSell knows (externalStatus). A change that looks
  // the same from outside (In Progress to Fixed) is not published; finished statuses map to themselves, so closing and
  // reopening are always published.
  const previousStatus = externalStatus(t.status, !!t.assigneeId);
  if (previousStatus !== externalStatus(to, !!t.assigneeId)) await publish(tx, actor, 'ticket.status_changed', t, { previousStatus });
  // Nothing unpaid is charged on a rejected ticket; it is again once the ticket is reopened.
  if (to === 'REJECTED' || (o.reopen && t.rejectedAt)) await ticketEnded(tx, t.id, to === 'REJECTED');
}

export async function changeStatus(tx: Tx, actor: Actor, id: string, to: TicketStatus, resolution?: string) {
  if (to === 'REJECTED') await lockTicketCharges(tx, [id]); // it ends the ticket's charges
  const t = await lockTicket(tx, id);
  if (t.status === to) return;
  if (!nextStatuses(t.status).includes(to)) throw conflict(isFinished(t.status) ? 'Reopen this ticket before changing its status.' : `A ticket cannot move from ${STATUS_LABEL[t.status]} to ${STATUS_LABEL[to]}.`, 'INVALID_TRANSITION');
  if (to === 'ASSIGNED' && !t.assigneeId) throw badRequest('Choose who to assign this ticket to first.');
  if (to === 'COMPLETED' && !resolution && !t.resolution) throw new AppError(400, 'RESOLUTION_REQUIRED', 'Describe how this was resolved before completing the ticket.');
  await applyStatus(tx, actor, t, to, { resolution });
}

export async function reopenTicket(tx: Tx, actor: Actor, id: string) {
  await lockTicketCharges(tx, [id]);
  const t = await lockTicket(tx, id);
  if (!isFinished(t.status)) throw conflict('This ticket is already open.');
  await applyStatus(tx, actor, t, 'REOPENED', { reopen: true });
}

/**
 * Adds to the customer-visible conversation. `fromCustomer` is set when the message is the customer's own,
 * either received through SocialSell or logged by a team member, who is then kept in `authorId` (see recorders).
 * For a staff reply, `delivery` says whether it was queued for SocialSell or only saved here (NOT_SENT: a manual ticket, or no update address); otherwise it is null.
 */
export async function addReply(tx: Tx, actor: Actor, id: string, m: { body: string; files?: StoredFile[]; fromCustomer?: boolean; externalRef?: string; /** When it was written elsewhere; never later than now. */ writtenAt?: Date }) {
  const t = await lockTicket(tx, id);
  if (t.status === 'CLOSED' || t.status === 'REJECTED') throw conflict('This ticket is closed. Reopen it to continue the conversation.', 'TICKET_CLOSED');
  const customer = !!m.fromCustomer;
  const createdAt = m.writtenAt && m.writtenAt < new Date() ? m.writtenAt : undefined;
  const reply = await tx.ticketReply.create({
    data: { ticketId: id, body: m.body, externalRef: m.externalRef, authorType: customer ? 'CUSTOMER' : 'USER', authorId: actor.type === 'USER' ? actor.id : null, authorName: customer ? t.customer.name : actor.name, createdAt },
  });
  await attach(tx, actor, id, m.files ?? [], { replyId: reply.id });
  await tx.ticket.update({ where: { id }, data: { ...now(), ...(!customer && !t.firstResponseAt ? { firstResponseAt: new Date() } : {}) } });
  const recorded = customer && actor.type === 'USER';
  if (customer) await addActivity(tx, actor, { ...ids(t), type: 'CUSTOMER_REPLIED', summary: recorded ? `Customer message on ${t.number} recorded by ${actor.name}` : `Customer replied on ${t.number}` });
  await audit(tx, actor, customer ? 'ticket.customer_reply' : 'ticket.reply', 'Ticket', entity(t));
  if (customer) {
    // A ticket still with someone who can no longer answer it is treated as unassigned, so the reply is not missed.
    await tell(tx, actor, t, (await workingAssignee(tx, t.assigneeId)) ? [t.assigneeId, t.customer.accountManagerId] : await followers(tx, t), 'CUSTOMER_REPLIED', recorded ? `${actor.name} recorded a customer message` : 'Customer replied');
    const back: TicketStatus = t.assigneeId ? 'IN_PROGRESS' : 'UNDER_REVIEW';
    if (t.status === 'WAITING_FOR_CUSTOMER') await applyStatus(tx, actor, t, back, { quiet: true });
    else if (t.status === 'COMPLETED') await applyStatus(tx, actor, t, 'REOPENED', { reopen: true });
    return { ...reply, delivery: null };
  }
  const full = await tx.ticketReply.findUniqueOrThrow({ where: { id: reply.id }, include: { attachments: true } });
  await publish(tx, actor, 'ticket.reply_added', t, { reply: publicReply(full) });
  const delivery = (await replyDeliveries(tx, id))(reply.id), saved = delivery === 'NOT_SENT';
  await addActivity(tx, actor, { ...ids(t), type: 'MANAGER_REPLIED', summary: saved ? `Reply saved on ${t.number}; the customer was not notified` : `Reply queued for SocialSell on ${t.number}` });
  await tell(tx, actor, t, await followers(tx, t), 'MANAGER_REPLIED', saved ? `${actor.name} saved a reply; the customer was not notified` : `${actor.name} replied to the customer`);
  return { ...reply, delivery };
}

/**
 * A reply SocialSell's own support team wrote there. The customer has it already, so it is only added to the
 * conversation: never sent back, and the ticket's status stays, also on a finished ticket. It is a staff reply with an
 * `externalRef`, which CareBridge's own never have. SocialSell's ID for the author goes to the audit log.
 */
export async function addSocialSellReply(tx: Tx, id: string, m: { body: string; externalRef: string; author: { id: string; name: string }; writtenAt: Date }) {
  const t = await lockTicket(tx, id), at = m.writtenAt < new Date() ? m.writtenAt : new Date();
  const actor: Actor = { type: 'SYSTEM', id: null, name: `${m.author.name} (SocialSell support)` };
  await tx.ticketReply.create({ data: { ticketId: id, body: m.body, externalRef: m.externalRef, authorType: 'USER', authorName: m.author.name, createdAt: at } });
  await tx.ticket.update({ where: { id }, data: { ...now(), ...(!t.firstResponseAt && { firstResponseAt: at }) } });
  await addActivity(tx, actor, { ...ids(t), type: 'MANAGER_REPLIED', summary: `${actor.name} replied on ${t.number}` });
  await audit(tx, actor, 'ticket.reply', 'Ticket', entity(t), { 'SocialSell user ID': m.author.id });
  await tell(tx, actor, t, await followers(tx, t), 'MANAGER_REPLIED', `${actor.name} replied to the customer`);
}
/** Whether a reply was written by SocialSell's support team (addSocialSellReply). */
export const isSocialSellReply = (r: { authorType: string; externalRef: string | null }) => r.authorType !== 'CUSTOMER' && !!r.externalRef;

/**
 * Who on the team recorded each customer message, by reply ID. Messages the customer sent are left out. Those recorded
 * before `authorId` was kept for them are found through the audit entry written with each, moments after the message.
 */
export async function recorders(db: Tx, ticketId: string, replies: { id: string; authorType: string; authorId: string | null; externalRef: string | null; createdAt: Date }[]) {
  const customer = replies.filter((r) => r.authorType === 'CUSTOMER'), out = new Map<string, { id: string | null; name: string }>();
  const known = customer.flatMap((r) => r.authorId ?? []), older = customer.filter((r) => !r.authorId && !r.externalRef);
  const [people, log] = await Promise.all([
    known.length ? db.user.findMany({ where: { id: { in: known } }, select: { id: true, name: true } }) : [],
    older.length ? db.auditLog.findMany({ where: { entityType: 'Ticket', entityId: ticketId, action: 'ticket.customer_reply' }, orderBy: { createdAt: 'asc' }, select: { actorType: true, actorId: true, actorName: true, createdAt: true } }) : [],
  ]);
  for (const r of customer) { const p = people.find((x) => x.id === r.authorId); if (p) out.set(r.id, p); }
  for (const r of older) {
    const x = log.find((l) => l.createdAt >= r.createdAt);
    if (x?.actorType === 'USER' && x.createdAt.getTime() - r.createdAt.getTime() < 60_000) out.set(r.id, { id: x.actorId, name: x.actorName });
  }
  return out;
}

/** Private to the team: no outbound event is ever produced here. */
export async function addNote(tx: Tx, actor: Actor, id: string, body: string, files: StoredFile[] = []) {
  const t = await lockTicket(tx, id, { deleted: 'allow' }); // the team may still record why, after a deletion
  const note = await tx.ticketNote.create({ data: { ticketId: id, authorId: actor.id!, body } });
  await attach(tx, actor, id, files, { noteId: note.id });
  await tx.ticket.update({ where: { id }, data: now() });
  await addActivity(tx, actor, { ...ids(t), type: 'INTERNAL_NOTE', summary: `Internal note added on ${t.number}`, isInternal: true });
  await audit(tx, actor, 'ticket.note', 'Ticket', entity(t));
  return note;
}

export async function addAttachments(tx: Tx, actor: Actor, id: string, files: StoredFile[]) {
  const t = await lockTicket(tx, id);
  const { added, skipped } = await attach(tx, actor, id, files);
  if (!added.length) throw conflict(`${files.length === 1 ? 'This file is' : 'These files are'} already attached to ${t.number}.`, 'ALREADY_ATTACHED');
  await tx.ticket.update({ where: { id }, data: now() });
  await addActivity(tx, actor, { ...ids(t), type: 'ATTACHMENT_ADDED', summary: `${added.length} file${added.length === 1 ? '' : 's'} attached to ${t.number}` });
  await audit(tx, actor, 'ticket.attach', 'Ticket', entity(t), { files: added.map((f) => f.fileName) });
  return { added: added.map((f) => f.fileName), skipped: skipped.map((f) => f.fileName) };
}

/**
 * A file the customer attached in SocialSell, added to the ticket's request. The same content is stored once, so a
 * repeated delivery returns the file already there. No outbound event: SocialSell already has the file.
 */
export async function addCustomerFile(tx: Tx, actor: Actor, id: string, file: StoredFile, socialSellId: string) {
  const t = await lockTicket(tx, id);
  const existing = await tx.attachment.findFirst({ where: { ticketId: id, replyId: null, noteId: null, sha256: file.sha256 }, select: { id: true, fileName: true, uploadedById: true } });
  if (existing) {
    await removeStored(file.storageKey);
    // Attached again in SocialSell under a new ID: this copy now stands for that one (see removeCustomerFile).
    if (!existing.uploadedById && (await socialSellFileId(tx, id, existing.id)) !== socialSellId) {
      await audit(tx, actor, 'ticket.attach', 'Ticket', entity(t), { files: [existing.fileName], from: 'socialsell', attachmentId: existing.id, socialSellId });
    }
    return { attachmentId: existing.id, fileName: existing.fileName, duplicate: true };
  }
  const a = await tx.attachment.create({ data: { ...file, ticketId: id, uploadedById: null } });
  await tx.ticket.update({ where: { id }, data: now() });
  await addActivity(tx, actor, { ...ids(t), type: 'ATTACHMENT_ADDED', summary: `${actor.name} attached ${file.fileName} to ${t.number} in SocialSell` });
  await audit(tx, actor, 'ticket.attach', 'Ticket', entity(t), { files: [file.fileName], from: 'socialsell', attachmentId: a.id, socialSellId });
  await refreshScreens(tx, t);
  return { attachmentId: a.id, fileName: a.fileName, duplicate: false };
}

/** SocialSell's own ID for a customer file, as it last sent it. Null for files received before this was kept. */
async function socialSellFileId(tx: Tx, ticketId: string, attachmentId: string) {
  const last = await tx.auditLog.findFirst({ where: { entityType: 'Ticket', entityId: ticketId, action: 'ticket.attach', details: { path: ['attachmentId'], equals: attachmentId } }, orderBy: { createdAt: 'desc' }, select: { details: true } });
  return (last?.details as { socialSellId?: string } | null)?.socialSellId ?? null;
}

/**
 * A file the customer removed in SocialSell. Only a customer file on the ticket's request (no uploader, not on a reply
 * or note) can be removed, so staff files are never reached. `careBridgeId` is the ID CareBridge answered when the file
 * was stored; without it (the file was still on its way) the content's SHA-256 finds it, as it is stored once per
 * ticket. A file that is no longer there is reported as such, so a repeated removal changes nothing. The same goes for a
 * late removal of a file the customer has since attached again: the copy here belongs to the new one, so it stays.
 * Returns the storage key to delete once the transaction has committed.
 */
export async function removeCustomerFile(tx: Tx, actor: Actor, id: string, file: { id: string; careBridgeId?: string; sha256: string }) {
  const t = await lockTicket(tx, id);
  const customerFile = { ticketId: id, replyId: null, noteId: null, uploadedById: null };
  const found = file.careBridgeId
    ? await tx.attachment.findFirst({ where: { id: file.careBridgeId, ticketId: id }, select: { id: true, fileName: true, sha256: true, storageKey: true, replyId: true, noteId: true, uploadedById: true } })
    : await tx.attachment.findFirst({ where: { ...customerFile, sha256: file.sha256.toLowerCase() }, select: { id: true, fileName: true, sha256: true, storageKey: true, replyId: true, noteId: true, uploadedById: true } });
  const gone = { removed: false as const, attachmentId: file.careBridgeId ?? null, fileName: null, storageKey: null };
  if (!found) return gone;
  if (found.replyId || found.noteId || found.uploadedById || found.sha256 !== file.sha256.toLowerCase()) {
    throw conflict('This file is not the customer file SocialSell described, so it was not removed.', 'ATTACHMENT_MISMATCH');
  }
  if (((await socialSellFileId(tx, id, found.id)) ?? file.id) !== file.id) return gone;
  await tx.attachment.delete({ where: { id: found.id } });
  await tx.ticket.update({ where: { id }, data: now() });
  await addActivity(tx, actor, { ...ids(t), type: 'ATTACHMENT_REMOVED', summary: `${actor.name} removed ${found.fileName} from ${t.number} in SocialSell` });
  await audit(tx, actor, 'ticket.detach', 'Ticket', entity(t), { files: [found.fileName], from: 'socialsell', attachmentId: found.id, socialSellId: file.id });
  await refreshScreens(tx, t);
  return { removed: true as const, attachmentId: found.id, fileName: found.fileName, storageKey: found.storageKey };
}

/** Used when a proposal linked to the ticket moves; does nothing if the ticket is already finished or deleted. */
export async function syncFromProposal(tx: Tx, actor: Actor, id: string, to: TicketStatus, only?: TicketStatus[]) {
  const t = await lockTicket(tx, id, { deleted: 'allow' });
  if (t.deletedAt || t.status === to || isFinished(t.status) || (only && !only.includes(t.status))) return;
  await applyStatus(tx, actor, t, to, { quiet: true });
}

/**
 * Deleted in SocialSell. A soft delete: the ticket keeps its conversation, notes and history, becomes read-only,
 * and is left out of lists and counts. A repeat does nothing. Nothing is sent back to SocialSell.
 */
export async function markDeleted(tx: Tx, actor: Actor, id: string, at: Date) {
  await lockTicketCharges(tx, [id]);
  const t = await lockTicket(tx, id, { deleted: 'allow' });
  if (t.deletedAt) return;
  await tx.ticket.update({ where: { id }, data: { deletedAt: at, ...now() } });
  await addActivity(tx, actor, { ...ids(t), type: 'TICKET_DELETED', summary: `${t.number} deleted in SocialSell` });
  await audit(tx, actor, 'ticket.delete', 'Ticket', entity(t), { deletedAt: at.toISOString() });
  await closeOrders(tx, { ticketId: id }, 'Cancelled: the request was deleted');
}
