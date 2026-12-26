import { Router } from 'express';
import { z } from 'zod';
import { CUSTOMER_STATUSES, FOLLOW_UP_KINDS } from '@sscc/shared';
import { badRequest, conflict, forbidden } from '../lib/errors.ts';
import { csvEnum, dateFilter, dateRange, emailField, idField, pageFields, paged, paging, param, parse, required, text, when } from '../lib/http.ts';
import { Prisma, prisma, transaction } from '../lib/prisma.ts';
import { requirePermission } from '../middleware/auth.ts';
import { activityScope, customerScope, findCustomerId, leadScope, proposalScope, ticketScope } from '../services/access.ts';
import { actorOf, can } from '../services/context.ts';
import { changeFollowUp, planFollowUp } from '../services/customer-follow-ups.ts';
import { createCustomer, guardAccountId, updateCustomer } from '../services/customers.ts';
import { addActivity, audit } from '../services/records.ts';
import { usersWith } from '../services/roles.ts';

const fields = z.object({
  name: required(160, 'Customer name'),
  company: text(160),
  email: emailField,
  phone: text(40).refine((v) => v === '' || /^[+\d][\d\s().-]{4,}$/.test(v), 'Enter a valid phone number'),
  socialSellAccountId: text(100).nullable().transform((v) => v || null),
  purchaseDate: z.union([z.literal(''), z.iso.date()]).nullable().transform((v) => (v ? new Date(`${v}T00:00:00Z`) : null)),
  plan: text(80),
  status: z.enum(CUSTOMER_STATUSES),
  notes: text(5000),
  accountManagerId: idField.nullable().or(z.literal('')).transform((v) => v || null),
});
const createSchema = fields.partial().required({ name: true, email: true });
const updateSchema = fields.partial();

async function assertManager(id: string | null | undefined) {
  if (id && !(await usersWith(prisma, 'customers.view')).some((u) => u.id === id)) throw badRequest('That person cannot be an account manager.');
}

export const customersRouter = Router();
customersRouter.use(requirePermission('customers.view'));

const SORTS = { name: 'name', company: 'company', createdAt: 'createdAt', purchaseDate: 'purchaseDate', plan: 'plan', status: 'status' } as const;

customersRouter.get('/', async (req, res) => {
  const q = parse(z.object({ ...pageFields, q: text(200).optional(), status: csvEnum(CUSTOMER_STATUSES), plan: text(80).optional(), followUp: z.enum(['due', ...FOLLOW_UP_KINDS]).optional(), sort: z.enum(Object.keys(SORTS) as [keyof typeof SORTS]).default('createdAt'), dir: z.enum(['asc', 'desc']).default('desc') }), req.query);
  const created = dateFilter(parse(dateRange, req.query));
  const contains = q.q ? { contains: q.q, mode: 'insensitive' as const } : undefined;
  const where: Prisma.CustomerWhereInput = { AND: [
    customerScope(req.auth),
    q.status.length ? { status: { in: q.status } } : {},
    q.plan ? { plan: q.plan } : {},
    // Sales follow-ups still to do: the due ones, or one kind (onboarding, renewals...). For those who work with them.
    q.followUp && can(req.auth, 'leads.edit') ? { followUps: { some: { completedAt: null, ...(q.followUp === 'due' ? { dueAt: { lte: new Date() } } : { kind: q.followUp }) } } } : {},
    created ? { createdAt: created } : {},
    contains ? { OR: [{ name: contains }, { company: contains }, { email: contains }, { phone: contains }, { socialSellAccountId: contains }] } : {},
  ] };
  const [items, total] = await Promise.all([
    prisma.customer.findMany({
      where, ...paging(q), orderBy: [{ [SORTS[q.sort]]: q.dir }, { id: 'asc' }],
      select: { id: true, name: true, company: true, email: true, phone: true, socialSellAccountId: true, plan: true, status: true, purchaseDate: true, createdAt: true, accountManager: { select: { id: true, name: true } }, _count: { select: { tickets: { where: can(req.auth, 'tickets.view') ? ticketScope(req.auth) : { id: { in: [] } } } } } },
    }),
    prisma.customer.count({ where }),
  ]);
  res.json(paged(items, total, q));
});

customersRouter.post('/', requirePermission('customers.create'), async (req, res) => {
  const body = parse(createSchema, req.body);
  if (body.accountManagerId) assertAdmin(req.auth);
  await assertManager(body.accountManagerId);
  const dup = await prisma.customer.findFirst({ where: { email: body.email }, select: { name: true } });
  if (dup) throw conflict('A customer with this email address already exists.', 'DUPLICATE_EMAIL');
  const c = await guardAccountId(() => transaction((tx) => createCustomer(tx, actorOf(req.auth), body)));
  res.status(201).json({ id: c.id });
});

/** Who owns a customer (its account manager) is set by an Admin only: it decides who sees the customer and its tickets. */
const assertAdmin = (a: Express.Request['auth']) => { if (!can(a, 'customers.assign_manager')) throw forbidden('Only an administrator can choose or change a customer\'s account manager.'); };

/** The people who can be account managers (the Admin's choices in the customer form): active, and able to see customers. */
customersRouter.get('/managers', async (req, res) => { assertAdmin(req.auth); res.json(await usersWith(prisma, 'customers.view')); });

customersRouter.get('/:id', async (req, res) => {
  const id = await findCustomerId(req.auth, param(req, 'id'));
  const a = req.auth;
  const isSales = a.roleType === 'SALES';
  const [customer, tickets, proposals, leads, followUps, requestProgress, proposalProgress] = await Promise.all([
    prisma.customer.findUniqueOrThrow({ where: { id }, include: { accountManager: { select: { id: true, name: true } }, createdBy: { select: { name: true } } } }),
    can(a, 'tickets.view')
      ? prisma.ticket.findMany({ where: { AND: [{ customerId: id }, ticketScope(a)] }, orderBy: { createdAt: 'desc' }, take: 200, select: { id: true, number: true, subject: true, category: true, priority: true, status: true, createdAt: true, resolvedAt: true, assignee: { select: { id: true, name: true } } } })
      : [],
    can(a, 'services.view')
      ? prisma.proposal.findMany({ where: { AND: [{ customerId: id, deletedAt: null }, proposalScope(a)] }, orderBy: { createdAt: 'desc' }, take: 200, select: { id: true, number: true, title: true, status: true, estimatedPrice: true, currency: true, estimatedDays: true, createdAt: true } })
      : [],
    // The leads this customer came from, and further sales to them, among those the person can open.
    can(a, 'leads.view')
      ? prisma.lead.findMany({ where: { AND: [{ OR: [{ customerId: id }, { forCustomerId: id }] }, leadScope(a)] }, orderBy: { createdAt: 'asc' }, select: { id: true, number: true, businessName: true, stage: true, kind: true, interestedIn: true, expectedValue: true, currency: true, owner: { select: { id: true, name: true } } } })
      : [],
    can(a, 'leads.edit') ? prisma.customerFollowUp.findMany({ where: { customerId: id }, orderBy: [{ completedAt: { sort: 'desc', nulls: 'first' } }, { dueAt: 'asc' }], take: 200, select: { id: true, kind: true, dueAt: true, note: true, completedAt: true, completedBy: true, outcome: true, createdBy: true, createdAt: true } }) : null,
    // A Sales role never opens tickets or proposals. For its own customers it sees where each one stands, nothing more.
    isSales ? prisma.ticket.findMany({ where: { customerId: id, deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 50, select: { number: true, subject: true, status: true, createdAt: true, lastActivityAt: true } }) : [],
    isSales ? prisma.proposal.findMany({ where: { customerId: id, deletedAt: null, status: { not: 'DRAFT' } }, orderBy: { createdAt: 'desc' }, take: 50, select: { number: true, title: true, status: true, sentAt: true } }) : [],
  ]);
  res.json({ ...customer, tickets, proposals, leads, followUps, progress: isSales ? { requests: requestProgress, proposals: proposalProgress } : null });
});

customersRouter.patch('/:id', requirePermission('customers.edit'), async (req, res) => {
  const id = await findCustomerId(req.auth, param(req, 'id'));
  const body = parse(updateSchema, req.body);
  // The account manager always sees the customer and its tickets, so only an Admin may change it: otherwise anyone who
  // can edit one customer could hand themselves (or someone else) its whole history. Sending it back unchanged is fine.
  if (body.accountManagerId !== undefined) {
    const current = await prisma.customer.findUniqueOrThrow({ where: { id }, select: { accountManagerId: true } });
    if (body.accountManagerId !== current.accountManagerId) {
      assertAdmin(req.auth);
      await assertManager(body.accountManagerId);
    }
  }
  if (body.email && (await prisma.customer.findFirst({ where: { email: body.email, id: { not: id } }, select: { id: true } })) && (await prisma.customer.findUnique({ where: { id }, select: { email: true } }))?.email !== body.email) throw conflict('A customer with this email address already exists.', 'DUPLICATE_EMAIL');
  await guardAccountId(() => transaction((tx) => updateCustomer(tx, actorOf(req.auth), id, body)));
  res.json({ ok: true });
});

customersRouter.delete('/:id', requirePermission('customers.delete'), async (req, res) => {
  const id = await findCustomerId(req.auth, param(req, 'id'));
  await transaction(async (tx) => {
    const c = await tx.customer.findUniqueOrThrow({ where: { id }, include: { _count: { select: { tickets: true, proposals: true } } } });
    if (c._count.tickets || c._count.proposals) throw conflict('This customer has tickets or proposals, so the record must be kept. Deactivate the customer instead.', 'HAS_HISTORY');
    await tx.customer.delete({ where: { id } });
    await audit(tx, actorOf(req.auth), 'customer.delete', 'Customer', { id, name: c.name }, { email: c.email });
  });
  res.json({ ok: true });
});

// ---------- Onboarding, renewals and satisfaction follow-ups ----------
const dueAt = when.refine((d) => d !== null, 'Choose a date and time').transform((d) => d!);
customersRouter.post('/:id/follow-ups', requirePermission('leads.edit'), async (req, res) => {
  const id = await findCustomerId(req.auth, param(req, 'id'));
  const b = parse(z.object({ kind: z.enum(FOLLOW_UP_KINDS), dueAt, note: text(1000).default('') }).strict(), req.body);
  res.status(201).json({ id: (await planFollowUp(actorOf(req.auth), id, b)).id });
});

customersRouter.patch('/:id/follow-ups/:followUp', requirePermission('leads.edit'), async (req, res) => {
  const id = await findCustomerId(req.auth, param(req, 'id'));
  const b = parse(z.object({ dueAt, note: text(1000), done: z.literal(true), outcome: text(2000) }).partial().strict(), req.body);
  await changeFollowUp(actorOf(req.auth), id, param(req, 'followUp'), b);
  res.json({ ok: true });
});

customersRouter.get('/:id/timeline', async (req, res) => {
  const id = await findCustomerId(req.auth, param(req, 'id'));
  const q = parse(z.object(pageFields), req.query);
  const where: Prisma.ActivityWhereInput = { AND: [{ customerId: id }, activityScope(req.auth)] };
  const [items, total] = await Promise.all([
    prisma.activity.findMany({ where, ...paging(q), orderBy: { createdAt: 'desc' }, select: { id: true, type: true, summary: true, isInternal: true, actorType: true, actorName: true, createdAt: true, ticket: { select: { number: true } } } }),
    prisma.activity.count({ where }),
  ]);
  res.json(paged(items, total, q));
});

customersRouter.get('/:id/notes', requirePermission('customers.internal_notes'), async (req, res) => {
  const id = await findCustomerId(req.auth, param(req, 'id'));
  res.json(await prisma.customerNote.findMany({ where: { customerId: id }, orderBy: { createdAt: 'desc' }, take: 200, include: { author: { select: { name: true } } } }));
});

customersRouter.post('/:id/notes', requirePermission('customers.internal_notes'), async (req, res) => {
  const id = await findCustomerId(req.auth, param(req, 'id'));
  const { body } = parse(z.object({ body: required(5000, 'Note') }), req.body);
  const note = await transaction(async (tx) => {
    const n = await tx.customerNote.create({ data: { customerId: id, authorId: req.auth.userId, body } });
    await addActivity(tx, actorOf(req.auth), { customerId: id, type: 'INTERNAL_NOTE', summary: 'Internal note added', isInternal: true });
    await audit(tx, actorOf(req.auth), 'customer.note', 'Customer', { id });
    return n;
  });
  res.status(201).json({ id: note.id });
});
