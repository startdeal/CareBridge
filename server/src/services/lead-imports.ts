// Leads from an Excel or CSV file. Reading and checking a file writes nothing. Confirming checks every row again and adds
// the good ones in one transaction, through the same code as the lead form. An import can be undone while nobody has
// worked on its leads.
import { LEAD_IMPORT_FIELDS, LEAD_SOURCE_LABEL, LEAD_SOURCES, leadStage, type LeadImportField, type LeadImportStatus, type LeadSource } from '@sscc/shared';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { Prisma, prisma, type Tx } from '../lib/prisma.ts';
import type { Sheet } from '../lib/sheets.ts';
import { leadScope } from './access.ts';
import { actorOf, can, type Auth } from './context.ts';
import { leadDetails } from './lead-fields.ts';
import { digits, leadOwners, lockContacts, writeLead, type LeadInput } from './leads.ts';
import { audit, nextNumber, notify } from './records.ts';
import { getSettings } from './settings.ts';

/** Admin: every import, and leads for anyone. Everyone else who may import has only their own imports, and leads for themselves. */
const managesAll = (a: Auth) => can(a, 'leads.import_history');
/** Imports the person may open. */
const importScope = (a: Auth): Prisma.LeadImportWhereInput => (managesAll(a) ? {} : { createdById: a.userId });

// ---------- Columns ----------
/** Column names that are recognised, compared without case, spaces and punctuation. Earlier ones win. */
const COLUMN_NAMES: Record<LeadImportField, string[]> = {
  name: ['name', 'fullname', 'leadname', 'contactname', 'contactperson', 'customername', 'clientname', 'personname', 'customer', 'client', 'contact'],
  phone: ['phone', 'phonenumber', 'phoneno', 'mobile', 'mobilenumber', 'mobileno', 'contactnumber', 'contactno', 'contactphone', 'telephone', 'tel', 'cell', 'whatsapp', 'whatsappnumber', 'whatsappno'],
  email: ['email', 'emailid', 'emailaddress', 'mail', 'mailid', 'contactemail'],
  place: ['place', 'city', 'location', 'town', 'area', 'district', 'address', 'region', 'state'],
  company: ['company', 'companyname', 'business', 'businessname', 'organisation', 'organization', 'organisationname', 'organizationname', 'firm', 'firmname', 'shop', 'shopname', 'brand'],
  source: ['leadsource', 'source', 'channel', 'sourceoflead'],
  service: ['service', 'services', 'servicename', 'servicerequired', 'serviceinterested', 'interestedin', 'interest', 'product', 'requirement', 'requirements', 'plan'],
  executive: ['salesexecutive', 'executive', 'salesexecutivename', 'salesperson', 'salesrep', 'assignedto', 'assignto', 'assigned', 'leadowner', 'owner', 'handledby', 'agent'],
};
const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Which column holds what, by its name, and whether the first row holds names at all. */
export function detectColumns(rows: Sheet['rows']) {
  const first = rows[0]?.cells ?? [], names = first.map(key);
  const columns: Partial<Record<LeadImportField, number>> = {};
  for (const f of LEAD_IMPORT_FIELDS) { const n = COLUMN_NAMES[f].find((x) => names.includes(x)); if (n) columns[f] = names.indexOf(n); }
  const looksLikeData = first.some((c) => /^\S+@\S+\.\S+$/.test(c) || (/^[+\d][\d\s().-]+$/.test(c) && digits(c).length >= 7));
  return { columns, hasHeader: Object.keys(columns).length > 0 || !looksLikeData };
}

// ---------- Rows ----------
export type ImportRow = { row: number; excluded: boolean } & Record<LeadImportField, string>;
/** All leads to one person (null: nobody), or each to the person its Sales Executive column names. */
export type Assignment = { mode: 'one'; ownerId: string | null } | { mode: 'file' };
type Notes = Partial<Record<LeadImportField, string>>;
export interface CheckedRow {
  row: number; status: LeadImportStatus;
  /** Must be corrected, by field. */ errors: Notes;
  /** Worth a look, by field; the row can be imported. */ warnings: Notes;
  /** Why it is a duplicate, and the lead it repeats where the person can open that one. */ duplicate?: string; duplicateOf?: string;
  owner: { id: string; name: string } | null; source: LeadSource;
}

const SOURCE_WORDS: Partial<Record<LeadSource, string[]>> = {
  WEBSITE: ['web', 'webform', 'websiteform', 'onlineform', 'contactform'], REFERRAL: ['reference', 'referred', 'wordofmouth', 'friend'],
  SOCIAL_MEDIA: ['social', 'facebook', 'fb', 'instagram', 'insta', 'ig', 'whatsapp', 'linkedin', 'youtube', 'twitter', 'x', 'telegram'],
  COLD_CALL: ['coldcalling', 'call', 'telecalling', 'phonecall'], EMAIL_CAMPAIGN: ['email', 'newsletter', 'mailer'], EVENT: ['expo', 'exhibition', 'tradeshow', 'seminar', 'webinar'],
  ADVERTISEMENT: ['ad', 'ads', 'advert', 'advertising', 'googleads', 'facebookads', 'instagramads', 'metaads'],
};
const SOURCES = new Map<string, LeadSource>(LEAD_SOURCES.flatMap((s) => [s, LEAD_SOURCE_LABEL[s], ...(SOURCE_WORDS[s] ?? [])].map((x) => [key(x), s] as const)));

/** Text a spreadsheet would run as a formula if the leads are ever exported and opened there. */
const isFormula = (s: string) => /^[=+\-@]/.test(s);
const FIELD_RULES = [['name', 'contactName'], ['phone', 'phone'], ['email', 'email'], ['place', 'place'], ['company', 'businessName'], ['service', 'interestedIn']] as const;

/**
 * A number as files have it ("+91 98450 12345", "098450-12345") as the ten digits a lead keeps: without spaces, dashes,
 * dots and brackets, India's country code and the 0 for calls within the country. Anything else is left as it is, to be corrected.
 */
export const cleanPhone = (s: string) => /^(?:(?:\+|00)?91)?0?([0-9]{10})$/.exec(s.replace(/[\s().\-\u2010-\u2015]/g, ''))?.[1] ?? s;

/** The lead form's rule: the same last ten digits (all of them, when `a` has fewer), from six digits up. */
const samePhone = (a: string, b: string) => { const n = Math.min(a.length, 10); return a.length >= 6 && b.length >= n && a.slice(-n) === b.slice(-n); };

/** Checks every row as the lead form would, and against the leads there are, the other rows and the team. Writes nothing. */
export async function checkRows(tx: Tx, auth: Auth, rows: ImportRow[], assign: Assignment) {
  const owners = await leadOwners(tx);
  if (!managesAll(auth) && (assign.mode === 'file' || assign.ownerId !== auth.userId)) throw forbidden('You can only import leads for yourself.');
  const one = assign.mode === 'one' ? owners.find((o) => o.id === assign.ownerId) ?? null : null;
  if (assign.mode === 'one' && assign.ownerId === auth.userId && !one) throw forbidden('You cannot own leads. Ask an administrator for the Work on leads permission.');
  if (assign.mode === 'one' && assign.ownerId && !one) throw badRequest('That person cannot own leads. They may be inactive or lack the Work on leads permission.', { ownerId: 'Choose an active sales person' });

  // People the file may name: by email address, name, or the ID of the one chosen on the screen.
  const emails = assign.mode === 'file' ? new Map((await tx.user.findMany({ where: { id: { in: owners.map((o) => o.id) } }, select: { id: true, email: true } })).map((u) => [u.id, u.email.toLowerCase()])) : new Map<string, string>();
  const person = (text: string) => {
    const t = text.toLowerCase();
    const exact = owners.find((o) => o.id === text || emails.get(o.id) === t);
    return exact ? [exact] : owners.filter((o) => o.name.toLowerCase().replace(/\s+/g, ' ').trim() === t);
  };

  const inputs = new Map<number, Pick<LeadInput, 'contactName' | 'businessName' | 'phone' | 'email' | 'place' | 'interestedIn'>>();
  const out = rows.map((r): CheckedRow => {
    const errors: Notes = {}, warnings: Notes = {}, source = r.source ? SOURCES.get(key(r.source)) : 'OTHER';
    const phone = cleanPhone(r.phone);
    const values = { contactName: r.name, businessName: r.company || r.name, phone, email: r.email, place: r.place, interestedIn: r.service };
    for (const [f, k] of FIELD_RULES) {
      const p = leadDetails[k].safeParse(values[k]);
      if (f !== 'phone' && f !== 'email' && isFormula(r[f])) errors[f] = `Starts with "${r[f][0]}", which a spreadsheet would run as a formula`;
      else if (p.success) values[k] = p.data;
      else if (f !== 'company' || r.company) { const i = p.error.issues[0]!; errors[f] = i.code === 'too_big' ? `Too long: use at most ${String(i.maximum)} characters` : f === 'name' ? 'A name is required' : i.message; }
    }
    if (!r.phone && !r.email) errors.phone = 'Give a phone number or an email address';
    else if (!r.phone) warnings.phone = 'No phone number';
    else if (phone !== r.phone) warnings.phone = `Will be saved as ${phone}`;
    if (!r.company && r.name) warnings.company = 'No company: the name is used';
    if (!source) warnings.source = `"${r.source.slice(0, 60)}" is not a lead source here: it becomes ${LEAD_SOURCE_LABEL.OTHER}`;
    let owner = one;
    if (assign.mode === 'file') {
      const found = r.executive ? person(r.executive) : [];
      if (!r.executive) warnings.executive = 'Nobody named: the lead stays unassigned';
      else if (!found.length) errors.executive = `No sales person here is called "${r.executive.slice(0, 60)}"`;
      else if (found.length > 1) errors.executive = `More than one person is called "${r.executive.slice(0, 60)}": choose which`;
      owner = found.length === 1 ? found[0]! : null;
    }
    inputs.set(r.row, values);
    return { row: r.row, status: r.excluded ? 'excluded' : Object.keys(errors).length ? 'invalid' : 'ready', errors, warnings, owner, source: source ?? 'OTHER' };
  });

  // Leads there are already. Any stage counts, unlike the form: importing a file again must not bring back leads that
  // were converted or lost since. Someone who wants one of those again can add it by hand.
  const good = out.filter((r) => r.status === 'ready').map((r) => ({ r, v: inputs.get(r.row)!, d: digits(inputs.get(r.row)!.phone) }));
  const taken = good.length ? await tx.$queryRaw<{ id: string; number: string; email: string; digits: string }[]>`
    SELECT "id", "number", lower("email") AS "email", regexp_replace("phone", '\\D', '', 'g') AS "digits" FROM "Lead"
    WHERE lower("email") = ANY(${good.map((g) => g.v.email).filter(Boolean)}) OR right(regexp_replace("phone", '\\D', '', 'g'), 6) = ANY(${good.map((g) => g.d.slice(-6)).filter((d) => d.length === 6)})
    ORDER BY "createdAt", "id"` : [];
  const mine = new Set(taken.length ? (await tx.lead.findMany({ where: { AND: [{ id: { in: taken.map((l) => l.id) } }, leadScope(auth)] }, select: { id: true } })).map((l) => l.id) : []);
  const byEmail = new Map<string, typeof taken>(), byTail = new Map<string, typeof taken>(), add = <T>(m: Map<string, T[]>, k: string, v: T) => { if (k) m.set(k, [...(m.get(k) ?? []), v]); };
  for (const l of taken) { add(byEmail, l.email, l); add(byTail, l.digits.slice(-6), l); }
  const fileEmails = new Map<string, number>(), fileTails = new Map<string, { row: number; d: string }[]>();
  for (const { r, v, d } of good) {
    const tail = d.length >= 6 ? d.slice(-6) : '';
    const lead = byEmail.get(v.email)?.[0] ?? byTail.get(tail)?.find((l) => samePhone(d, l.digits));
    const earlier = (v.email ? fileEmails.get(v.email) : undefined) ?? fileTails.get(tail)?.find((x) => samePhone(d, x.d) || samePhone(x.d, d))?.row;
    if (lead) Object.assign(r, { status: 'duplicate', ...(mine.has(lead.id) ? { duplicate: `Already a lead: ${lead.number}`, duplicateOf: lead.number } : { duplicate: 'Another sales person already has a lead with this phone number or email address' }) });
    else if (earlier !== undefined) Object.assign(r, { status: 'duplicate', duplicate: `Same phone number or email address as row ${earlier}` });
    else { if (v.email) fileEmails.set(v.email, r.row); add(fileTails, tail, { row: r.row, d }); }
  }
  const count = (s: LeadImportStatus) => out.filter((r) => r.status === s).length;
  return { rows: out, inputs, summary: { total: out.length, ready: count('ready'), invalid: count('invalid'), duplicate: count('duplicate'), excluded: count('excluded') } };
}

export const previewRows = async (auth: Auth, rows: ImportRow[], assign: Assignment) => { const { rows: r, summary } = await checkRows(prisma, auth, rows, assign); return { rows: r, summary }; };

/** Adds the rows that are ready as new leads, all or none, and leaves out the rest. */
export async function importLeads(auth: Auth, b: { fileName: string; sheetName: string; rows: ImportRow[]; assign: Assignment }) {
  const actor = actorOf(auth), { currency } = await getSettings();
  return prisma.$transaction(async (tx) => {
    await lockContacts(tx); // so the same file confirmed twice at once is imported once
    const { rows, inputs, summary: s } = await checkRows(tx, auth, b.rows, b.assign);
    if (!s.ready) throw new AppError(422, 'NOTHING_TO_IMPORT', 'None of these rows can be imported: they are already leads, need correcting or are excluded.');
    const batch = await tx.leadImport.create({ data: { number: await nextNumber(tx, 'IM'), fileName: b.fileName, sheetName: b.sheetName, total: s.total, imported: s.ready, duplicates: s.duplicate, invalid: s.invalid, excluded: s.excluded, createdById: auth.userId } });
    const at = Date.now(), given = new Map<string, { id: string; n: number }>();
    let i = 0;
    for (const r of rows) {
      if (r.status !== 'ready') continue;
      const when = new Date(at - i++); // a millisecond apart, so the newest-first list keeps the file's order
      const lead = await writeLead(tx, actor, {
        ...inputs.get(r.row)!, businessType: '', requirements: '', source: r.source, nextFollowUpAt: null, followUpNote: '', ownerId: r.owner?.id ?? null, expectedValue: null, currency,
        importId: batch.id, createdAt: when, updatedAt: when, // equal until someone changes the lead: see whyKept
      }, `Lead imported (${batch.number})`, r.owner?.name);
      if (r.owner) given.set(r.owner.id, { id: lead.id, n: (given.get(r.owner.id)?.n ?? 0) + 1 });
    }
    await audit(tx, actor, 'lead.import', 'LeadImport', { id: batch.id, name: `${batch.number} ${b.fileName}` }, { imported: s.ready, duplicates: s.duplicate, invalid: s.invalid, excluded: s.excluded });
    for (const [ownerId, g] of given) await notify(tx, actor, [ownerId], { type: 'LEADS_BULK_ASSIGNED', title: `${g.n === 1 ? '1 lead has' : `${g.n} leads have`} been assigned to you by ${actor.name}`, body: `Imported from ${b.fileName} (${batch.number})`, ...(g.n === 1 && { leadId: g.id }) });
    return { id: batch.id, number: batch.number, imported: s.ready, duplicates: s.duplicate, invalid: s.invalid, excluded: s.excluded };
  }, { timeout: 120_000, maxWait: 10_000 });
}

// ---------- History and deletion ----------
const BATCH = { id: true, number: true, fileName: true, sheetName: true, total: true, imported: true, duplicates: true, invalid: true, excluded: true, createdAt: true, createdBy: { select: { id: true, name: true } }, _count: { select: { leads: true } } } satisfies Prisma.LeadImportSelect;
/** What an import wrote itself; anything else in a lead's history was done by someone. */
const OWN_ACTIVITY = ['CREATED', 'ASSIGNED'];
const BATCH_LEAD = {
  id: true, number: true, businessName: true, contactName: true, phone: true, email: true, stage: true, customerId: true, convertedAt: true, createdAt: true, updatedAt: true, owner: { select: { id: true, name: true } },
  _count: { select: { activities: { where: { type: { notIn: OWN_ACTIVITY } } } } },
} satisfies Prisma.LeadSelect;
type BatchLead = Prisma.LeadGetPayload<{ select: typeof BATCH_LEAD }>;

/** Why the person cannot delete a lead with its import: it is not theirs now, or has become more than a row of a file. Null while it is untouched. */
function whyKept(auth: Auth, l: BatchLead): string | null {
  if (!managesAll(auth) && l.owner?.id !== auth.userId) return 'No longer assigned to you';
  if (l.customerId || l.convertedAt || l.stage === 'WON') return 'Converted into a customer';
  if (l._count.activities) return 'Has calls, notes or changes in its history';
  if (l.stage !== 'NEW' || l.updatedAt.getTime() !== l.createdAt.getTime()) return 'Changed since the import';
  return null;
}

export async function listImports(auth: Auth, page: { skip: number; take: number }) {
  const where = importScope(auth);
  const [items, total] = await Promise.all([prisma.leadImport.findMany({ ...page, where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], select: BATCH }), prisma.leadImport.count({ where })]);
  return { items: items.map(({ _count, ...b }) => ({ ...b, remaining: _count.leads })), total };
}

/** Somebody else's import is "not found", as if it did not exist. */
async function findImport(auth: Auth, ref: string) {
  const b = await prisma.leadImport.findFirst({ where: { AND: [{ OR: [{ id: ref }, { number: ref.toUpperCase() }] }, importScope(auth)] }, select: BATCH });
  if (!b) throw notFound('Import');
  return b;
}

/** One import with the leads it still has, and what was deleted from it by whom. */
export async function getImport(auth: Auth, ref: string) {
  const { _count, ...b } = await findImport(auth, ref);
  const [leads, log] = await Promise.all([
    prisma.lead.findMany({ where: { importId: b.id }, orderBy: { number: 'asc' }, select: BATCH_LEAD }),
    prisma.auditLog.findMany({ where: { entityType: 'LeadImport', entityId: b.id, action: 'lead.import_delete' }, orderBy: { createdAt: 'desc' }, select: { id: true, actorName: true, createdAt: true, details: true } }),
  ]);
  return {
    ...b, remaining: _count.leads,
    leads: leads.map((l) => ({ id: l.id, number: l.number, businessName: l.businessName, contactName: l.contactName, phone: l.phone, email: l.email, stage: leadStage(l.stage), owner: l.owner, kept: whyKept(auth, l) })),
    deletions: log.map(({ details, ...x }) => ({ ...x, leads: ((details as { leads?: string[] } | null)?.leads ?? []) })),
  };
}

/**
 * Deletes leads an import added: all of them, or the chosen ones. Only leads carrying this import's ID are looked at, and
 * those someone has worked on stay, as do leads that have gone to another person, unless Admin deletes them. The import
 * itself and the list of what was deleted are kept.
 */
export async function deleteImported(auth: Auth, ref: string, leadIds?: string[]) {
  const b = await findImport(auth, ref);
  return prisma.$transaction(async (tx) => {
    // Locked, so a call logged at this moment is either seen here or finds the lead gone.
    await tx.$queryRaw`SELECT "id" FROM "Lead" WHERE "importId" = ${b.id} ORDER BY "id" FOR UPDATE`;
    const leads = await tx.lead.findMany({ where: { importId: b.id, ...(leadIds && { id: { in: leadIds } }) }, orderBy: { number: 'asc' }, select: BATCH_LEAD });
    if (leadIds && leads.length !== leadIds.length) throw new AppError(404, 'NOT_FOUND', 'A chosen lead is not in this import, or was already deleted.');
    if (!leads.length) throw conflict('This import has no leads left.', 'NOTHING_TO_DELETE');
    const kept = leads.flatMap((l) => { const reason = whyKept(auth, l); return reason ? [{ id: l.id, number: l.number, businessName: l.businessName, reason }] : []; });
    const gone = leads.filter((l) => !kept.some((k) => k.id === l.id));
    if (gone.length) {
      await tx.lead.deleteMany({ where: { id: { in: gone.map((l) => l.id) }, importId: b.id, ...(!managesAll(auth) && { ownerId: auth.userId }) } });
      await audit(tx, actorOf(auth), 'lead.import_delete', 'LeadImport', { id: b.id, name: `${b.number} ${b.fileName}` }, { deleted: gone.length, kept: kept.length, leads: gone.map((l) => `${l.number} ${l.businessName}`) });
    }
    return { deleted: gone.length, kept };
  }, { timeout: 60_000, maxWait: 10_000 });
}
