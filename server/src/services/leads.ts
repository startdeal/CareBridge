// Leads: prospective customers worked by a sales person until they are converted into a customer or lost.
// Every change leaves a line in the lead's history (LeadActivity) and the audit log.
import { createHash } from 'node:crypto';
import { ADMIN_ROLE_KEY, LEAD_INTERACTION_LABEL, LEAD_STAGE_LABEL, CALL_OUTCOME_LABEL, type CallOutcome, type LeadInteraction, type LeadKind, type LeadSource, type LeadStage } from '@sscc/shared';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { Prisma, prisma, transaction, type Tx } from '../lib/prisma.ts';
import { customerScope, findCustomerId, leadScope } from './access.ts';
import { actorOf, can, type Actor, type Auth } from './context.ts';
import { sendDueCustomerFollowUps } from './customer-follow-ups.ts';
import { createCustomer } from './customers.ts';
import { addActivity, audit, diff, nextNumber, notify } from './records.ts';
import { usersWith } from './roles.ts';

/** People who can own leads: they can open and work on them. */
export const leadOwners = (tx: Tx = prisma) => usersWith(tx, 'leads.view', 'leads.edit');

async function assertOwner(tx: Tx, id: string | null | undefined) {
  if (id && !(await leadOwners(tx)).some((u) => u.id === id)) throw badRequest('That person cannot own leads. They may be inactive or lack the Work on leads permission.');
}

const day = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');
export const digits = (phone: string) => phone.replace(/\D/g, '');
/**
 * The same phone number written differently: "+91 98450 12345" and "98450-12345" match on their last ten digits.
 * Numbers shorter than six digits are not compared.
 */
function samePhone(phone: string) {
  const d = digits(phone);
  if (d.length < 6) return Prisma.sql`FALSE`;
  const n = Math.min(d.length, 10);
  return Prisma.sql`right(regexp_replace("phone", '\\D', '', 'g'), ${n}) = ${d.slice(-n)} AND length(regexp_replace("phone", '\\D', '', 'g')) >= ${n}`;
}

export function logLead(tx: Tx, actor: Actor, leadId: string, type: string, summary: string, body = '', id?: string) {
  return tx.leadActivity.create({ data: { id, leadId, type, summary, body, actorId: actor.id, actorName: actor.name } });
}

/** One at a time: two people registering, changing or reopening leads with the same contact. */
export const lockContacts = (tx: Tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('lead-contact'))`;

/** An open lead with the same email or phone. Several opportunities for one customer naturally share a contact. */
async function findDuplicate(tx: Tx, email: string, phone: string, exceptId?: string, forCustomerId?: string | null) {
  const d = digits(phone);
  if (!email && d.length < 6) return null;
  const [row] = await tx.$queryRaw<{ id: string; number: string }[]>`
    SELECT "id", "number" FROM "Lead"
    WHERE "stage" NOT IN ('WON', 'LOST') ${exceptId ? Prisma.sql`AND "id" <> ${exceptId}` : Prisma.empty}
      ${forCustomerId ? Prisma.sql`AND "forCustomerId" IS DISTINCT FROM ${forCustomerId}` : Prisma.empty}
      AND (${email ? Prisma.sql`lower("email") = ${email}` : Prisma.sql`FALSE`}
        OR (${samePhone(phone)}))
    LIMIT 1`;
  return row ?? null;
}

async function refuseDuplicate(tx: Tx, auth: Auth, email: string, phone: string, exceptId?: string, forCustomerId?: string | null) {
  const dup = await findDuplicate(tx, email, phone, exceptId, forCustomerId);
  if (!dup) return;
  const visible = await tx.lead.count({ where: { AND: [{ id: dup.id }, leadScope(auth)] } });
  throw conflict(visible ? `Lead ${dup.number} already has this email address or phone number.` : 'Another sales person is already working with a lead that has this email address or phone number.', 'DUPLICATE_LEAD');
}

export interface LeadInput {
  businessName: string; contactName: string; email: string; phone: string; businessType: string; requirements: string; source: LeadSource;
  nextFollowUpAt: Date | null; followUpNote: string; ownerId: string | null; interestedIn: string; expectedValue: number | null; currency: string; place: string;
}

/**
 * Writes a new lead with its number, history and audit entry: one from the form, or one of an import. The caller holds
 * lockContacts and has checked the contact and the owner.
 */
export async function writeLead(tx: Tx, actor: Actor, data: LeadInput & { forCustomerId?: string | null; kind?: LeadKind; importId?: string; createdAt?: Date; updatedAt?: Date }, summary = 'Lead registered', ownerName?: string) {
  const lead = await tx.lead.create({ data: { ...data, number: await nextNumber(tx, 'LD'), createdById: actor.id } });
  await logLead(tx, actor, lead.id, 'CREATED', summary, data.requirements);
  if (data.ownerId && data.ownerId !== actor.id) {
    const name = ownerName ?? (await tx.user.findUniqueOrThrow({ where: { id: data.ownerId }, select: { name: true } })).name;
    await logLead(tx, actor, lead.id, 'ASSIGNED', `Assigned to ${name} (previously Unassigned)`);
  }
  // Who it was given to, as an assignment from nobody, so the audit log can say so.
  await audit(tx, actor, 'lead.create', 'Lead', { id: lead.id, name: `${lead.number} ${lead.businessName}` }, lead.ownerId ? { ownerId: { from: null, to: lead.ownerId } } : undefined);
  return lead;
}

/** With `forCustomer`, the lead is a further sale to that customer (one the person can open). */
export async function createLead(auth: Auth, actor: Actor, input: LeadInput, forCustomer?: { id: string; kind: LeadKind }) {
  return transaction(async (tx) => {
    await lockContacts(tx);
    const forCustomerId = forCustomer ? await findCustomerId(auth, forCustomer.id, tx) : null;
    if (forCustomer) {
      const same = await tx.lead.findFirst({ where: { forCustomerId, kind: forCustomer.kind, interestedIn: { equals: input.interestedIn, mode: 'insensitive' }, stage: { notIn: ['WON', 'LOST'] } }, select: { number: true } });
      if (same) throw conflict(`Lead ${same.number} is already open for this customer and the same interest.`, 'DUPLICATE_LEAD');
    }
    await refuseDuplicate(tx, auth, input.email, input.phone, undefined, forCustomerId);
    await assertOwner(tx, input.ownerId);
    const lead = await writeLead(tx, actor, { ...input, forCustomerId, kind: forCustomer?.kind ?? 'NEW_BUSINESS' });
    if (input.ownerId && input.ownerId !== actor.id) {
      await notify(tx, actor, [input.ownerId], { type: 'LEAD_ASSIGNED', title: `New lead: ${lead.businessName}`, body: `${actor.name} gave you lead ${lead.number}.`, leadId: lead.id });
    }
    if (input.nextFollowUpAt) await logLead(tx, actor, lead.id, 'FOLLOW_UP', `Follow-up set for ${day(input.nextFollowUpAt)} UTC`, input.followUpNote);
    return lead;
  });
}

export type LeadPatch = Partial<LeadInput & { stage: LeadStage; lostReason: string }>;

/** Changes details, stage, owner and follow-up. Moving the owner needs leads.assign (checked by the caller). */
type UpdateOptions = { notifyOwner?: boolean };
export const updateLead = (auth: Auth, actor: Actor, id: string, patch: LeadPatch, opts: UpdateOptions = {}) => transaction((tx) => updateLeadTx(tx, auth, actor, id, patch, opts));

async function updateLeadTx(tx: Tx, auth: Auth, actor: Actor, id: string, patch: LeadPatch, opts: UpdateOptions = {}) {
  {
    await tx.$queryRaw`SELECT "id" FROM "Lead" WHERE "id" = ${id} FOR UPDATE`;
    const before = await tx.lead.findUniqueOrThrow({ where: { id }, include: { owner: { select: { name: true } } } });
    const data: Prisma.LeadUncheckedUpdateInput = {};
    const { stage, lostReason, ownerId, nextFollowUpAt, followUpNote, ...details } = patch;

    // Details
    Object.assign(data, details);
    const email = details.email ?? before.email, phone = details.phone ?? before.phone;
    if (!email && !phone) throw badRequest('Give an email address or a phone number.', { email: 'Give an email address or a phone number.' });
    if ((details.email !== undefined && details.email !== before.email) || (details.phone !== undefined && details.phone !== before.phone)
      // A lost lead being reopened: someone may have registered the contact again in the meantime.
      || (before.stage === 'LOST' && stage !== undefined && stage !== 'LOST')) { await lockContacts(tx); await refuseDuplicate(tx, auth, email, phone, id, before.forCustomerId); }

    // Stage
    if (stage !== undefined && stage !== before.stage) {
      if (before.customerId || before.convertedAt) throw conflict('This lead has been converted into a customer, so its stage stays Converted.', 'LEAD_CONVERTED');
      if (stage === 'WON') throw new AppError(422, 'CONVERT_TO_WIN', 'Convert the lead into a customer to mark it as converted.');
      const reason = (lostReason ?? '').trim();
      if (stage === 'LOST' && !reason) throw badRequest('Say why the lead was lost.', { lostReason: 'Say why the lead was lost.' });
      Object.assign(data, { stage, stageChangedAt: new Date(), lostReason: stage === 'LOST' ? reason : '' });
    } else if (lostReason !== undefined && before.stage === 'LOST') data.lostReason = lostReason;

    // Owner
    if (ownerId !== undefined && ownerId !== before.ownerId) {
      // Targets and results count a conversion for the lead's owner, so moving it would rewrite past months.
      if (before.customerId || before.convertedAt) throw conflict('This lead has been converted, so it stays with the sales person who converted it.', 'LEAD_CONVERTED');
      await assertOwner(tx, ownerId);
      // The new owner has not been reminded of a follow-up that is already due.
      Object.assign(data, { ownerId, followUpRemindedAt: null });
    }

    // Follow-up: a new date means a new reminder.
    const followChanged = nextFollowUpAt !== undefined && (nextFollowUpAt?.getTime() ?? null) !== (before.nextFollowUpAt?.getTime() ?? null);
    if (followChanged) Object.assign(data, { nextFollowUpAt, followUpRemindedAt: null });
    if (followUpNote !== undefined) data.followUpNote = followUpNote;

    const changes = diff(before, data as Record<string, unknown>);
    delete changes.stageChangedAt; delete changes.followUpRemindedAt;
    if (!Object.keys(changes).length) return before;
    const after = await tx.lead.update({ where: { id }, data, include: { owner: { select: { name: true } } } });

    if ('stage' in changes) await logLead(tx, actor, id, 'STAGE_CHANGED', `Stage changed from ${LEAD_STAGE_LABEL[before.stage]} to ${LEAD_STAGE_LABEL[after.stage]}`, after.stage === 'LOST' ? after.lostReason : '');
    if ('ownerId' in changes) {
      await logLead(tx, actor, id, 'ASSIGNED', !after.owner ? `Unassigned (previously ${before.owner?.name ?? 'Unassigned'})` : before.owner ? `Reassigned from ${before.owner.name} to ${after.owner.name}` : `Assigned to ${after.owner.name} (previously Unassigned)`);
      if (opts.notifyOwner !== false) await notify(tx, actor, [after.ownerId], { type: 'LEAD_ASSIGNED', title: `Lead assigned to you: ${after.businessName}`, body: `${actor.name} gave you lead ${after.number}.`, leadId: id, customerId: after.customerId });
    }
    if (followChanged) await logLead(tx, actor, id, 'FOLLOW_UP', after.nextFollowUpAt ? `Follow-up set for ${day(after.nextFollowUpAt)} UTC` : 'Follow-up cleared', after.followUpNote);
    const detailKeys = Object.keys(changes).filter((k) => !['stage', 'lostReason', 'ownerId', 'nextFollowUpAt', 'followUpNote'].includes(k));
    if (detailKeys.length) await logLead(tx, actor, id, 'UPDATED', 'Lead details updated');
    await audit(tx, actor, 'stage' in changes ? 'lead.stage' : 'ownerId' in changes ? 'lead.assign' : 'lead.update', 'Lead', { id, name: `${after.number} ${after.businessName}` }, changes);
    return after;
  }
}

export const LEAD_BULK_MAX = 100;
/** Leads deleted in one action, or chosen with Select all: as many as one import can add. */
export const LEAD_DELETE_MAX = 1000;
export interface LeadBulkResult { leadId: string; number: string | null; outcome: 'assigned' | 'unchanged' | 'skipped' | 'failed'; from?: string | null; error?: string }

/**
 * Admins: gives the chosen leads to one sales person in one action. Each lead goes through the same update as a single
 * assignment (its own transaction, history and `lead.assign` audit entry), so nothing about one lead differs from
 * assigning it on its page. Converted leads are left alone: their conversion stays credited to whoever owned them.
 * One audit entry records the whole action, and the person given leads gets one notification for all of them.
 */
export async function bulkAssignLeads(auth: Auth, leadIds: string[], ownerId: string) {
  const owner = (await leadOwners()).find((u) => u.id === ownerId);
  if (!owner) throw badRequest('That person cannot own leads. They may be inactive or lack the Work on leads permission.', { ownerId: 'Choose an active sales person' });
  const found = await prisma.lead.findMany({ where: { AND: [leadScope(auth), { id: { in: leadIds } }] }, select: { id: true, number: true, ownerId: true, customerId: true, convertedAt: true, owner: { select: { name: true } } }, orderBy: { number: 'asc' } });
  const results: LeadBulkResult[] = leadIds.filter((id) => !found.some((l) => l.id === id)).map((leadId) => ({ leadId, number: null, outcome: 'failed', error: 'Lead not found.' }));
  const actor = actorOf(auth);
  for (const l of found) {
    if (l.customerId || l.convertedAt) { results.push({ leadId: l.id, number: l.number, outcome: 'skipped', from: l.owner?.name ?? null, error: 'Converted leads keep the sales person who converted them.' }); continue; }
    if (l.ownerId === ownerId) { results.push({ leadId: l.id, number: l.number, outcome: 'unchanged', from: owner.name }); continue; }
    try {
      await updateLead(auth, actor, l.id, { ownerId }, { notifyOwner: false });
      results.push({ leadId: l.id, number: l.number, outcome: 'assigned', from: l.owner?.name ?? null });
    } catch (e) {
      if (!(e instanceof AppError)) console.error(`[leads] bulk assign ${l.number}:`, e);
      results.push({ leadId: l.id, number: l.number, outcome: 'failed', error: e instanceof AppError ? e.message : 'Could not be assigned. Try again.' });
    }
  }
  const done = results.filter((r) => r.outcome === 'assigned');
  if (done.length) {
    const numbers = done.map((r) => r.number!);
    await audit(prisma, actor, 'lead.bulk_assign', 'Lead', { name: `${done.length} lead${done.length === 1 ? '' : 's'}` }, { ownerId, leads: numbers, count: numbers.length });
    const list = numbers.length > 10 ? `${numbers.slice(0, 10).join(', ')} and ${numbers.length - 10} more` : numbers.join(', ');
    await notify(prisma, actor, [ownerId], {
      type: 'LEADS_BULK_ASSIGNED', title: `${numbers.length === 1 ? '1 lead has' : `${numbers.length} leads have`} been assigned to you by ${actor.name}`, body: list,
      ...(done.length === 1 && { leadId: done[0]!.leadId }),
    });
  }
  const count = (o: LeadBulkResult['outcome']) => results.filter((r) => r.outcome === o).length;
  return { owner: { id: owner.id, name: owner.name }, assigned: count('assigned'), unchanged: count('unchanged'), skipped: count('skipped'), failed: count('failed'), results };
}

/** A call, email, meeting, message or note, optionally with the next follow-up and a new stage. */
export async function addInteraction(auth: Auth, actor: Actor, id: string, i: { kind: LeadInteraction; body: string; nextFollowUpAt?: Date | null; followUpNote?: string; followUpDone?: boolean; stage?: LeadStage; lostReason?: string; outcome?: CallOutcome; /** One per call, so that saving it again adds nothing. */ requestId?: string }) {
  const entryId = i.requestId && createHash('sha256').update(`${id}:${actor.id}:${i.requestId}`).digest('hex');
  await transaction(async (tx) => {
    const found = await tx.$queryRaw<unknown[]>`SELECT "id" FROM "Lead" WHERE "id" = ${id} FOR UPDATE`;
    if (!found.length) throw notFound('Lead'); // deleted with its import a moment ago
    if (entryId && await tx.leadActivity.count({ where: { id: entryId } })) return; // saved already; the lead is locked, so no other request can be saving it
    const contact = i.kind !== 'NOTE';
    await logLead(tx, actor, id, i.kind, i.outcome ? `${LEAD_INTERACTION_LABEL[i.kind]}: ${CALL_OUTCOME_LABEL[i.outcome]}` : LEAD_INTERACTION_LABEL[i.kind], i.body, entryId);
    const { nextFollowUpAt: planned } = await tx.lead.findUniqueOrThrow({ where: { id }, select: { nextFollowUpAt: true } });
    const done = !!i.followUpDone && !!planned;
    if (done) await logLead(tx, actor, id, 'FOLLOW_UP_DONE', `Follow-up done (planned for ${day(planned)} UTC)`);
    const lead = await tx.lead.update({
      where: { id }, select: { stage: true },
      data: { ...(contact && { lastContactedAt: new Date() }), ...(done && { nextFollowUpAt: null, followUpNote: '', followUpRemindedAt: null }) },
    });
    // A first contact moves a new lead on, unless a stage was chosen. A call that reached nobody is not one.
    const reached = contact && (!i.outcome || i.outcome === 'CONNECTED');
    const stage = i.stage ?? (lead.stage === 'NEW' && reached ? 'CONTACTED' : undefined);
    const patch: LeadPatch = {};
    if (stage && stage !== lead.stage) Object.assign(patch, { stage, lostReason: i.lostReason });
    if (i.nextFollowUpAt !== undefined) Object.assign(patch, { nextFollowUpAt: i.nextFollowUpAt, followUpNote: i.followUpNote ?? '' });
    if (Object.keys(patch).length) await updateLeadTx(tx, auth, actor, id, patch);
  });
}

// ---------- Deletion ----------
export const notConverted = { stage: { not: 'WON' }, customerId: null, convertedAt: null } satisfies Prisma.LeadWhereInput;
const isConverted = (l: { stage: LeadStage; customerId: string | null; convertedAt: Date | null }) => l.stage === 'WON' || !!l.customerId || !!l.convertedAt;
/**
 * The leads a person may delete: any for Admin; for everyone else those they own, whatever other leads they can open. A
 * converted lead says who a customer's conversion and payments are credited to, so only Admin can delete one.
 */
export const deletableLeads = (a: Auth): Prisma.LeadWhereInput => (a.roleKey === ADMIN_ROLE_KEY ? {} : { ownerId: a.userId, ...notConverted });

/**
 * Deletes the chosen leads for good, with their history, and leaves alone the ones the person may not delete. Customers,
 * and everything of theirs, stay. The audit log keeps what was deleted. Refused when none of them may be deleted.
 */
export async function deleteLeads(auth: Auth, leadIds: string[]) {
  return prisma.$transaction(async (tx) => {
    // Locked, so a lead given to someone else, converted or called at this moment is seen here as it now is.
    await tx.$queryRaw`SELECT "id" FROM "Lead" WHERE "id" = ANY(${leadIds}) ORDER BY "id" FOR UPDATE`;
    const select = { id: true, number: true, businessName: true, stage: true, ownerId: true, customerId: true, convertedAt: true } satisfies Prisma.LeadSelect;
    const [open, gone] = [
      await tx.lead.findMany({ where: { AND: [{ id: { in: leadIds } }, leadScope(auth)] }, select }),
      await tx.lead.findMany({ where: { AND: [{ id: { in: leadIds } }, deletableLeads(auth)] }, orderBy: { number: 'asc' }, select }),
    ];
    const kept = leadIds.filter((id) => !gone.some((l) => l.id === id)).map((leadId) => {
      const l = open.find((x) => x.id === leadId); // one they cannot open is "not found", whether or not it exists
      return { leadId, number: l?.number ?? null, reason: !l ? 'Lead not found.' : l.ownerId !== auth.userId ? 'You can only delete leads you own.' : 'Converted leads count in the sales reports, so only an administrator can delete them.' };
    });
    if (!gone.length) throw forbidden(kept.length === 1 ? kept[0]!.reason : 'None of these leads can be deleted. They may be converted, belong to someone else or be gone already.');
    await tx.lead.deleteMany({ where: { AND: [{ id: { in: gone.map((l) => l.id) } }, deletableLeads(auth)] } });
    const converted = gone.filter(isConverted).length, one = gone.length === 1 ? gone[0]! : null;
    if (one) await audit(tx, actorOf(auth), 'lead.delete', 'Lead', { id: one.id, name: `${one.number} ${one.businessName}` }, { ownerId: one.ownerId, stage: LEAD_STAGE_LABEL[one.stage] });
    else await audit(tx, actorOf(auth), 'lead.bulk_delete', 'Lead', { name: `${gone.length} leads` }, { ...(converted && { converted }), leads: gone.map((l) => `${l.number} ${l.businessName}`) });
    return { deleted: gone.length, kept };
  }, { timeout: 60_000, maxWait: 10_000 });
}

/**
 * Customers this lead may already be: the same email address (reused automatically on conversion), and, among the
 * customers the person can open, the same phone number or business name.
 */
export async function customerMatches(auth: Auth, id: string) {
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id } });
  const sees = can(auth, 'customers.view');
  const pick = { id: true, name: true, company: true, email: true, phone: true } as const;
  const byEmail = lead.email ? await prisma.customer.findFirst({ where: { email: { equals: lead.email, mode: 'insensitive' } }, orderBy: { createdAt: 'asc' }, select: pick }) : null;
  const emailVisible = !!byEmail && sees && (await prisma.customer.count({ where: { AND: [{ id: byEmail.id }, customerScope(auth)] } })) > 0;
  let others: { id: string; name: string; company: string; email: string; phone: string }[] = [];
  if (sees) {
    const ids = await prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Customer" WHERE ((${samePhone(lead.phone)})
        OR lower("company") = lower(${lead.businessName})) ${byEmail ? Prisma.sql`AND "id" <> ${byEmail.id}` : Prisma.empty} LIMIT 20`;
    others = await prisma.customer.findMany({ where: { AND: [{ id: { in: ids.map((x) => x.id) } }, customerScope(auth)] }, take: 5, select: pick });
  }
  return { email: byEmail ? (emailVisible ? { ...byEmail, visible: true } : { visible: false }) : null, others };
}

/**
 * Turns a lead into a customer. With `customerId`, links the lead to that existing customer (one the person can open).
 * Otherwise reuses the customer with the lead's email address, or creates one. The lead keeps its history and owner.
 * A customer created here gets the lead's owner as account manager; an existing one is left as it is, with or without
 * an account manager, and is not opened to the person converting unless they could already see it.
 */
export async function convertLead(auth: Auth, actor: Actor, id: string, o: { customerId?: string }) {
  return transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Lead" WHERE "id" = ${id} FOR UPDATE`;
    const lead = await tx.lead.findUniqueOrThrow({ where: { id } });
    if (lead.customerId || lead.convertedAt) throw conflict('This lead has already been converted.', 'ALREADY_CONVERTED');
    if (lead.stage === 'LOST') throw conflict('This lead was lost. Move it back to an open stage before converting it.', 'LEAD_LOST');

    let customer: { id: string; name: string; accountManagerId: string | null };
    let reused = true;
    if (lead.forCustomerId) customer = await tx.customer.findUniqueOrThrow({ where: { id: lead.forCustomerId }, select: { id: true, name: true, accountManagerId: true } });
    else if (o.customerId) {
      if (!can(auth, 'customers.view')) throw badRequest('You cannot choose a customer. Convert the lead without one.');
      const cid = await findCustomerId(auth, o.customerId, tx);
      customer = await tx.customer.findUniqueOrThrow({ where: { id: cid }, select: { id: true, name: true, accountManagerId: true } });
    } else {
      if (!lead.email) throw new AppError(422, 'EMAIL_REQUIRED', 'Add the contact\'s email address before converting: every customer needs one.');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`customer-email:${lead.email}`}))`;
      const existing = await tx.customer.findFirst({ where: { email: { equals: lead.email, mode: 'insensitive' } }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, accountManagerId: true } });
      if (existing) customer = existing;
      else {
        reused = false;
        const managers = (await usersWith(tx, 'customers.view')).map((u) => u.id);
        customer = await createCustomer(tx, actor, {
          name: lead.contactName, company: lead.businessName, email: lead.email.toLowerCase(), phone: lead.phone, source: 'MANUAL',
          accountManagerId: lead.ownerId && managers.includes(lead.ownerId) ? lead.ownerId : null,
        });
      }
    }
    // An existing customer keeps its account manager, or stays without one: converting never hands a customer to the
    // sales person (only an Admin changes who manages a customer). Only a customer made here gets the lead's owner.
    const visible = can(auth, 'customers.view') && (await tx.customer.count({ where: { AND: [{ id: customer.id }, customerScope(auth)] } })) > 0;
    const hidden = reused && !visible; // an existing customer they cannot open: its name is not shown to them
    await addActivity(tx, actor, { customerId: customer.id, type: 'LEAD_CONVERTED', summary: `${reused ? 'Linked to' : 'Converted from'} lead ${lead.number} (${lead.businessName})` });
    await tx.lead.update({ where: { id }, data: { stage: 'WON', stageChangedAt: new Date(), lostReason: '', customerId: customer.id, convertedAt: new Date(), convertedById: actor.id } });
    await logLead(tx, actor, id, 'CONVERTED', hidden ? 'Converted: linked to an existing customer' : lead.forCustomerId ? `Converted: sold to ${customer.name}` : reused ? `Converted: linked to existing customer ${customer.name}` : `Converted into new customer ${customer.name}`);
    await audit(tx, actor, 'lead.convert', 'Lead', { id, name: `${lead.number} ${lead.businessName}` }, { customerId: customer.id, reused });
    return { customerId: customer.id, customerName: hidden ? null : customer.name, reused, visible };
  });
}

const SYSTEM: Actor = { type: 'SYSTEM', id: null, name: 'CareBridge' };

/** Reminds each owner once when a lead's follow-up date arrives. With an inactive owner it waits until the lead has an active one. Safe to run from several workers at once. */
export async function sendDueFollowUps(now = new Date()) {
  const due = await prisma.lead.findMany({
    where: { nextFollowUpAt: { lte: now }, followUpRemindedAt: null, stage: { not: 'LOST' }, owner: { isActive: true } },
    orderBy: { nextFollowUpAt: 'asc' }, take: 200, select: { id: true },
  });
  let sent = 0;
  for (const { id } of due) {
    await transaction(async (tx) => {
      const claimed = await tx.lead.updateMany({ where: { id, followUpRemindedAt: null, nextFollowUpAt: { lte: now } }, data: { followUpRemindedAt: now } });
      if (!claimed.count) return;
      const l = await tx.lead.findUniqueOrThrow({ where: { id }, select: { number: true, businessName: true, contactName: true, followUpNote: true, ownerId: true, customerId: true } });
      await notify(tx, SYSTEM, [l.ownerId], { type: 'LEAD_FOLLOW_UP_DUE', title: `Follow up with ${l.contactName} (${l.businessName})`, body: l.followUpNote || `Lead ${l.number} is due for a follow-up.`, leadId: id, customerId: l.customerId });
      sent++;
    });
  }
  return sent;
}

export function startLeadReminders(everyMs = 60_000) {
  const failed = (e: unknown) => console.error('follow-up reminders', e instanceof Error ? e.message : e);
  const run = () => { void sendDueFollowUps().catch(failed); void sendDueCustomerFollowUps().catch(failed); };
  run();
  const t = setInterval(run, everyMs);
  return () => clearInterval(t);
}
