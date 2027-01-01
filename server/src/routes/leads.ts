import { Router } from 'express';
import { z } from 'zod';
import { CALL_OUTCOMES, LEAD_KINDS, LEAD_SOURCES, LEAD_STAGES, leadStage, OLD_FOLLOW_UP_STAGES, OPEN_STATUSES, storedLeadStages, type LeadKind, type StoredLeadStage } from '@sscc/shared';
import { badRequest, forbidden } from '../lib/errors.ts';
import { csvEnum, currencyField, idField, pageFields, paged, paging, param, parse, text, timezone, toCsv, when } from '../lib/http.ts';
import { Prisma, prisma } from '../lib/prisma.ts';
import { requireAnyPermission, requirePermission } from '../middleware/auth.ts';
import { customerScope, findLeadId, leadScope, openableCustomers, proposalScope, ticketScope } from '../services/access.ts';
import { actorOf, can, type Auth } from '../services/context.ts';
import { leadDetails } from '../services/lead-fields.ts';
import { bulkAssignLeads, convertLead, createLead, customerMatches, deletableLeads, deleteLeads, LEAD_BULK_MAX, LEAD_DELETE_MAX, leadOwners, notConverted, recordCall, updateLead } from '../services/leads.ts';
import { audit } from '../services/records.ts';
import { board, monthNow, performance, setTarget, setTargetForAll, type Money } from '../services/sales.ts';
import { getSettings } from '../services/settings.ts';
import { leadImportsRouter } from './lead-imports.ts';

/** Empty clears the number. */
const orNone = <T extends z.ZodType>(t: T) => z.preprocess((v) => (v === '' ? null : v), t.nullable());
const amount = orNone(z.coerce.number('Enter an amount').min(0, 'Enter 0 or more').max(9_999_999_999, 'That amount is too large'));
const owner = idField.nullable().or(z.literal('')).transform((v) => v || null);

const fields = {
  ...leadDetails,
  businessType: text(80), requirements: text(5000), source: z.enum(LEAD_SOURCES), nextFollowUpAt: when, followUpNote: text(500), ownerId: owner,
  expectedValue: amount, currency: currencyField,
};
const contactable = (v: { email?: string; phone?: string }) => !!(v.email || v.phone);
/** `customerId` and `kind` make it a further sale to a customer the team already has. */
const createSchema = z.object({ ...fields, customerId: idField, kind: z.enum(LEAD_KINDS) }).partial().required({ businessName: true, contactName: true })
  .refine(contactable, { message: 'Give an email address or a phone number.', path: ['email'] });
const updateSchema = z.object({ ...fields, stage: z.enum(LEAD_STAGES), lostReason: text(500), followUpDone: z.boolean() }).partial().strict();
/** How a call went, asked after the phone's dialer. The note may be empty, and the stage is not part of it. */
const callSchema = z.object({ kind: z.literal('CALL'), outcome: z.enum(CALL_OUTCOMES), body: text(5000).default(''), requestId: z.string().regex(/^[\w-]{16,64}$/) }).strict();

const LIST = {
  id: true, number: true, businessName: true, contactName: true, email: true, phone: true, businessType: true, source: true, stage: true, kind: true, interestedIn: true, expectedValue: true, currency: true,
  nextFollowUpAt: true, lastContactedAt: true, createdAt: true, updatedAt: true, convertedAt: true,
  owner: { select: { id: true, name: true } }, customer: { select: { id: true } }, forCustomer: { select: { id: true, name: true } },
} satisfies Prisma.LeadSelect;
/** A lead as it is given out: at one of LEAD_STAGES, whatever older one the database has. */
const shown = <T extends { stage: StoredLeadStage }>(l: T) => ({ ...l, stage: leadStage(l.stage) });
const SORTS = { createdAt: 'createdAt', updatedAt: 'updatedAt', nextFollowUpAt: 'nextFollowUpAt', businessName: 'businessName', stage: 'stage' } as const;

export const leadsRouter = Router();
leadsRouter.use(requirePermission('leads.view'));
leadsRouter.use('/imports', leadImportsRouter);

const filterFields = {
  q: text(200).optional(), /** Older stages are still taken, for links saved before Follow-up replaced them. */
  stage: csvEnum([...LEAD_STAGES, ...OLD_FOLLOW_UP_STAGES]).transform((s) => [...new Set(s.map(leadStage))]), source: csvEnum(LEAD_SOURCES), kind: csvEnum(LEAD_KINDS), owner: text(64).optional(),
  followUp: z.enum(['due', 'upcoming', 'none']).optional(),
  /** Converted or lost between these moments. */
  closedFrom: when.optional(), closedTo: when.optional(),
};
const filterSchema = z.object(filterFields);

/** The leads the person may open that match the filters. The list and the board share it. */
function leadWhere(a: Auth, q: z.output<typeof filterSchema>): Prisma.LeadWhereInput {
  const now = new Date();
  const contains = q.q ? { contains: q.q, mode: 'insensitive' as const } : undefined;
  const closed = q.closedFrom || q.closedTo ? { ...(q.closedFrom && { gte: q.closedFrom }), ...(q.closedTo && { lt: q.closedTo }) } : undefined;
  return { AND: [
    leadScope(a),
    q.stage.length ? { stage: { in: storedLeadStages(q.stage) } } : {},
    q.source.length ? { source: { in: q.source } } : {},
    q.kind.length ? { kind: { in: q.kind } } : {},
    q.owner === 'me' ? { ownerId: a.userId } : q.owner === 'none' ? { ownerId: null } : q.owner ? { ownerId: q.owner } : {},
    q.followUp === 'due' ? { nextFollowUpAt: { lte: now }, stage: { not: 'LOST' } }
      : q.followUp === 'upcoming' ? { nextFollowUpAt: { gt: now, lte: new Date(now.getTime() + 7 * 86_400_000) }, stage: { not: 'LOST' } }
      : q.followUp === 'none' ? { nextFollowUpAt: null, stage: { notIn: ['WON', 'LOST'] } } : {},
    closed ? { OR: [{ stage: 'WON', convertedAt: closed }, { stage: 'LOST', stageChangedAt: closed }] } : {},
    contains ? { OR: [{ number: contains }, { businessName: contains }, { contactName: contains }, { email: contains }, { phone: contains }, { businessType: contains }, { interestedIn: contains }] } : {},
  ] };
}

leadsRouter.get('/', async (req, res) => {
  const q = parse(z.object({
    ...pageFields, ...filterFields, sort: z.enum(Object.keys(SORTS) as [keyof typeof SORTS]).default('createdAt'), dir: z.enum(['asc', 'desc']).default('desc'),
  }), req.query);
  const where = leadWhere(req.auth, q);
  if (q.sort === 'stage') {
    // In the order of the stages themselves, which is not the order the database keeps them in.
    const rank = (s: StoredLeadStage) => LEAD_STAGES.indexOf(leadStage(s)) * (q.dir === 'asc' ? 1 : -1);
    const all = (await prisma.lead.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], select: { id: true, stage: true } })).sort((x, y) => rank(x.stage) - rank(y.stage));
    const { skip, take } = paging(q);
    const ids = all.slice(skip, skip + take).map((x) => x.id);
    const rows = await prisma.lead.findMany({ where: { id: { in: ids } }, select: LIST });
    return void res.json(paged(ids.flatMap((id) => rows.find((r) => r.id === id) ?? []).map(shown), all.length, q));
  }
  const [items, total] = await Promise.all([
    prisma.lead.findMany({ where, ...paging(q), orderBy: [q.sort === 'nextFollowUpAt' ? { nextFollowUpAt: { sort: q.dir, nulls: 'last' } } : { [SORTS[q.sort]]: q.dir }, { id: 'asc' }], select: LIST }),
    prisma.lead.count({ where }),
  ]);
  res.json(paged(items.map(shown), total, q));
});

/** The same leads as the list, by stage. */
leadsRouter.get('/board', async (req, res) => {
  const q = parse(filterSchema, req.query);
  const columns = await board(leadWhere(req.auth, q), LEAD_STAGES.filter((s) => q.stage.includes(s)), LIST);
  res.json({ columns: columns.map((c) => ({ ...c, items: c.items.map((l) => ({ ...l, stage: c.stage })) })) });
});

/** Names to suggest as what a lead is interested in: the services on offer. No prices. */
leadsRouter.get('/interests', async (_req, res) => {
  res.json((await prisma.service.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { name: true } })).map((s) => s.name));
});

// ---------- Sales performance ----------
const monthField = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'Choose a month');
const reportSchema = z.object({ month: monthField.optional(), tz: timezone });

/** The person's own month; the whole team's for the Admin, or another role (not a Sales one) with leads.view_all. */
leadsRouter.get('/performance', async (req, res) => {
  const { month, tz } = parse(reportSchema, req.query);
  res.json(await performance(req.auth, month ?? monthNow(tz), tz));
});

leadsRouter.get('/performance/export', async (req, res) => {
  const { month, tz } = parse(reportSchema, req.query);
  const r = await performance(req.auth, month ?? monthNow(tz), tz);
  const sums = (m: Money[]) => m.map((x) => `${x.currency} ${x.amount}`).join('; ');
  const rows = r.people.map((p) => ({
    ...p, rate: p.won + p.lost ? `${Math.round((p.won / (p.won + p.lost)) * 100)}%` : '', sent: p.proposals.sent, accepted: p.proposals.accepted, rejected: p.proposals.rejected,
    pipeline: sums(p.pipeline), wonValue: sums(p.wonValue), revenue: sums(p.revenue), target: p.target ? `${p.target.currency} ${p.target.revenue}` : '', targetConversions: p.target?.conversions,
  }));
  await audit(prisma, actorOf(req.auth), 'report.export', 'Report', { name: `sales ${r.month}` }, { rows: rows.length });
  res.attachment(`sales-${r.month}.csv`).type('text/csv').send(toCsv(rows, [
    ['name', 'Sales person'], ['added', 'Leads added'], ['won', 'Converted'], ['lost', 'Lost'], ['rate', 'Win rate'], ['customers', 'New customers'], ['targetConversions', 'New customers target'], ['target', 'Revenue target'],
    ['revenue', r.includesTest ? 'Revenue received (includes test payments)' : 'Revenue received'], ['wonValue', 'Expected value converted'], ['open', 'Open leads now'], ['pipeline', 'Expected value open'],
    ['sent', 'Proposals sent'], ['accepted', 'Proposals accepted'], ['rejected', 'Proposals rejected'], ['interactions', 'Interactions'],
  ]));
});

/** Any of them to get this far. setTarget and setTargetForAll then ask for the one that adding, changing or deleting needs. */
const someTargetRight = requireAnyPermission('leads.targets_create', 'leads.targets_edit', 'leads.targets_delete');
const targetSchema = z.object({ month: monthField, revenue: amount, conversions: orNone(z.coerce.number('Enter a whole number').int('Enter a whole number').min(0, 'Enter 0 or more').max(100_000, 'That number is too large')).optional(), currency: currencyField.optional() }).strict();
const targetOf = async (b: z.output<typeof targetSchema>) => ({ month: b.month, revenue: b.revenue, conversions: b.conversions ?? null, currency: b.currency ?? (await getSettings()).currency });

/** One target for every active Sales Executive. It sets and replaces; removing one is done per person. */
leadsRouter.put('/targets', someTargetRight, async (req, res) => {
  const { revenue, ...t } = await targetOf(parse(targetSchema.refine((b) => b.revenue !== null, { message: 'Enter the revenue target', path: ['revenue'] }), req.body));
  res.json({ updated: await setTargetForAll(req.auth, { ...t, revenue: revenue! }) });
});

/** One person's target. A revenue of null deletes it. */
leadsRouter.put('/targets/:userId', someTargetRight, async (req, res) => {
  await setTarget(req.auth, param(req, 'userId'), await targetOf(parse(targetSchema, req.body)));
  res.json({ ok: true });
});

/** People who can own leads, for assignment and filters. */
leadsRouter.get('/owners', async (req, res) => {
  if (!can(req.auth, 'leads.view_all') && !can(req.auth, 'leads.assign')) throw forbidden();
  res.json(await leadOwners());
});

/** Admins: give the chosen leads (up to 100) to one sales person. Converted leads keep their owner. */
leadsRouter.post('/bulk-assign', requirePermission('leads.edit'), async (req, res) => {
  if (!can(req.auth, 'leads.bulk_assign')) throw forbidden('Only an administrator can assign leads in bulk.');
  const body = parse(z.object({
    leadIds: z.array(z.uuid('Invalid lead ID')).min(1, 'Choose at least one lead').max(LEAD_BULK_MAX, `Choose at most ${LEAD_BULK_MAX} leads`).transform((ids) => [...new Set(ids)]),
    ownerId: idField,
  }).strict(), req.body);
  res.json(await bulkAssignLeads(req.auth, body.leadIds, body.ownerId));
});

/**
 * For Select all: the leads matching the list's filters, on every page, that the person may delete. Converted ones are
 * left out for Admin too, who can still choose them one by one.
 */
leadsRouter.get('/deletable', requirePermission('leads.delete'), async (req, res) => {
  const where = { AND: [leadWhere(req.auth, parse(filterSchema, req.query)), deletableLeads(req.auth), notConverted] };
  const [found, total] = await Promise.all([prisma.lead.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: LEAD_DELETE_MAX, select: { id: true } }), prisma.lead.count({ where })]);
  res.json({ ids: found.map((l) => l.id), total });
});

leadsRouter.post('/bulk-delete', requirePermission('leads.delete'), async (req, res) => {
  const { leadIds } = parse(z.object({
    leadIds: z.array(z.uuid('Invalid lead ID')).min(1, 'Choose at least one lead').max(LEAD_DELETE_MAX, `Delete up to ${LEAD_DELETE_MAX} leads at a time`).transform((ids) => [...new Set(ids)]),
  }).strict(), req.body);
  res.json(await deleteLeads(req.auth, leadIds));
});

leadsRouter.post('/', requirePermission('leads.create'), async (req, res) => {
  const a = req.auth;
  const b = parse(createSchema, req.body);
  const eligible = (await leadOwners()).some((u) => u.id === a.userId);
  // Without leads.assign a lead is always one's own.
  if (b.ownerId !== undefined && b.ownerId !== a.userId && !can(a, 'leads.assign')) throw forbidden('You can only register leads for yourself.');
  const ownerId = b.ownerId !== undefined && can(a, 'leads.assign') ? b.ownerId : eligible ? a.userId : null;
  // A further sale is for a customer the person can open (checked when it is created). Anything else is new business.
  let forCustomer: { id: string; kind: LeadKind } | undefined;
  if (b.customerId) {
    if (!can(a, 'customers.view')) throw forbidden();
    if (!b.kind || b.kind === 'NEW_BUSINESS') throw badRequest('Choose what kind of sale this is.', { kind: 'Choose what kind of sale this is.' });
    forCustomer = { id: b.customerId, kind: b.kind };
  } else if (b.kind && b.kind !== 'NEW_BUSINESS') throw badRequest('Choose the customer this is for.', { customerId: 'Choose the customer this is for.' });
  const lead = await createLead(a, actorOf(a), {
    businessName: b.businessName, contactName: b.contactName, email: b.email ?? '', phone: b.phone ?? '', businessType: b.businessType ?? '',
    requirements: b.requirements ?? '', source: b.source ?? 'OTHER', nextFollowUpAt: b.nextFollowUpAt ?? null, followUpNote: b.followUpNote ?? '', ownerId,
    interestedIn: b.interestedIn ?? '', place: b.place ?? '', expectedValue: b.expectedValue ?? null, currency: b.currency ?? (await getSettings()).currency,
  }, forCustomer);
  res.status(201).json({ id: lead.id, number: lead.number });
});

leadsRouter.get('/:ref', async (req, res) => {
  const a = req.auth;
  const id = await findLeadId(a, param(req, 'ref'));
  const lead = await prisma.lead.findUniqueOrThrow({
    where: { id },
    include: { owner: { select: { id: true, name: true } }, forCustomer: { select: { id: true, name: true } }, createdBy: { select: { name: true } }, convertedBy: { select: { name: true } }, activities: { orderBy: { createdAt: 'desc' }, take: 300, select: { id: true, type: true, summary: true, body: true, actorName: true, createdAt: true } } },
  });
  let customer = null;
  if (lead.customerId) {
    const c = await prisma.customer.findUniqueOrThrow({ where: { id: lead.customerId }, select: { id: true, name: true, company: true, email: true, accountManager: { select: { name: true } } } });
    const visible = can(a, 'customers.view') && (await prisma.customer.count({ where: { AND: [{ id: c.id }, customerScope(a)] } })) > 0;
    const [tickets, openTickets, proposals, paid] = visible ? await Promise.all([
      can(a, 'tickets.view') ? prisma.ticket.count({ where: { AND: [{ customerId: c.id }, ticketScope(a)] } }) : null,
      can(a, 'tickets.view') ? prisma.ticket.count({ where: { AND: [{ customerId: c.id, status: { in: [...OPEN_STATUSES] } }, ticketScope(a)] } }) : null,
      can(a, 'services.view') ? prisma.proposal.count({ where: { AND: [{ customerId: c.id, deletedAt: null }, proposalScope(a)] } }) : null,
      can(a, 'services.view') ? prisma.payment.count({ where: { customerId: c.id, status: 'SUCCESSFUL' } }) : null,
    ]) : [null, null, null, null];
    // A customer they cannot open is only named as linked: no name, contact details or account manager.
    customer = visible ? { ...c, visible, tickets, openTickets, proposals, payments: paid } : { id: c.id, name: null, company: '', email: '', accountManager: null, visible, tickets, openTickets, proposals, payments: paid };
  }
  const { activities, forCustomer, ...rest } = lead;
  res.json({ ...shown(rest), forCustomer: forCustomer && { ...forCustomer, visible: (await openableCustomers(a, [forCustomer.id])).has(forCustomer.id) }, customer, history: activities });
});

leadsRouter.patch('/:ref', requirePermission('leads.edit'), async (req, res) => {
  const a = req.auth;
  const id = await findLeadId(a, param(req, 'ref'));
  const b = parse(updateSchema, req.body);
  if (b.ownerId !== undefined && !can(a, 'leads.assign')) {
    const current = await prisma.lead.findUniqueOrThrow({ where: { id }, select: { ownerId: true } });
    if (b.ownerId !== current.ownerId) throw forbidden('You cannot change who owns a lead.');
  }
  await updateLead(a, actorOf(a), id, b);
  res.json({ ok: true });
});

leadsRouter.delete('/:ref', requirePermission('leads.delete'), async (req, res) => {
  await deleteLeads(req.auth, [await findLeadId(req.auth, param(req, 'ref'))]);
  res.json({ ok: true });
});

/** How a call to the lead went, asked after the phone's dialer. */
leadsRouter.post('/:ref/interactions', requirePermission('leads.edit'), async (req, res) => {
  const a = req.auth;
  const id = await findLeadId(a, param(req, 'ref'));
  await recordCall(a, actorOf(a), id, parse(callSchema, req.body));
  res.status(201).json({ ok: true });
});

leadsRouter.get('/:ref/matches', requirePermission('leads.convert'), async (req, res) => {
  const id = await findLeadId(req.auth, param(req, 'ref'));
  res.json(await customerMatches(req.auth, id));
});

leadsRouter.post('/:ref/convert', requirePermission('leads.convert'), async (req, res) => {
  const a = req.auth;
  const id = await findLeadId(a, param(req, 'ref'));
  const b = parse(z.object({ customerId: idField.optional() }).strict(), req.body ?? {});
  res.json(await convertLead(a, actorOf(a), id, b));
});
