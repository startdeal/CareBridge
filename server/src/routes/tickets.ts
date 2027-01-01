import { Router } from 'express';
import { z } from 'zod';
import { OPEN_STATUSES, ADMIN_ROLE_KEY, PRIORITIES, PROPOSAL_TICKET_STATUSES, REQUEST_TYPES, seesTeamTickets, TICKET_CATEGORIES, TICKET_STATUSES } from '@sscc/shared';
import { AppError, badRequest, forbidden, notFound } from '../lib/errors.ts';
import { csvEnum, currencyField, dateFilter, dateRange, idField, pageFields, paged, paging, param, parse, required, text } from '../lib/http.ts';
import { isUniqueViolation, Prisma, prisma, transaction } from '../lib/prisma.ts';
import { receiveFiles, sendFile, withFiles, discardFiles } from '../lib/uploads.ts';
import { requirePermission } from '../middleware/auth.ts';
import { activityScope, findCustomerId, findTicketId, openableCustomers, proposalScope, ticketAccess, ticketScope } from '../services/access.ts';
import { actorOf, can, need } from '../services/context.ts';
import { replyDeliveries } from '../webhooks/outbound.ts';
import { usersWith } from '../services/roles.ts';
import { getSettings } from '../services/settings.ts';
import * as tickets from '../services/tickets.ts';
import { balanceOf, coveredBy, includedInSelect, presentBalance } from '../services/charges.ts';
import { applyCustomFee, applyFee, cancelFee, chargeFixedPrice } from '../services/fees.ts';
import { paymentsEnabled, paymentView } from '../services/payments.ts';
import { BULK_ASSIGN_MAX, bulkAssign, bulkAssignOptions, bulkAssignReach } from '../services/bulk-assign.ts';
import { getSla, slaWhere, withSla } from '../services/sla.ts';

const person = { select: { id: true, name: true } };
/** The SocialSell a ticket was raised in; null for one made here. Its address and keys stay on the settings pages. */
const installation = { select: { id: true, name: true, company: { select: { name: true } } } } satisfies Prisma.InstallationDefaultArgs;
const listSelect = {
  id: true, number: true, subject: true, category: true, requestType: true, priority: true, status: true, module: true, source: true, createdAt: true, lastActivityAt: true, deletedAt: true,
  resolvedAt: true, customer: { select: { id: true, name: true, company: true } }, installation, assignee: person, _count: { select: { replies: true, attachments: true } },
} satisfies Prisma.TicketSelect;

const ticketFields = {
  subject: required(200, 'Subject'),
  description: required(20_000, 'Description'),
  category: z.enum(TICKET_CATEGORIES),
  module: text(100),
};

export const ticketsRouter = Router();
ticketsRouter.use(requirePermission('tickets.view'));

const listQuery = z.object({
  ...pageFields,
  q: text(200).optional(),
  status: csvEnum(TICKET_STATUSES),
  priority: csvEnum(PRIORITIES),
  category: csvEnum(TICKET_CATEGORIES),
  requestType: csvEnum(REQUEST_TYPES),
  assignee: idField.optional(), // user id, "me" or "none"
  customerId: idField.optional(),
  /** Only tickets raised in this SocialSell installation. */
  installation: idField.optional(),
  /** Exact module, e.g. "Update requests" for everything raised with SocialSell's request form (see requestType). */
  module: text(100).optional(),
  open: z.enum(['1', '0']).optional(),
  /** "1" lists only the tickets deleted in SocialSell; otherwise they are left out. */
  deleted: z.enum(['1']).optional(),
  /** "reply": open tickets where the requester wrote last, so a reply is owed (the dashboard's "Needs your reply"). */
  awaiting: z.enum(['reply']).optional(),
  /** Ticket deadlines: open tickets past their deadline, or due within the "due soon" window (on-hold tickets excluded). */
  sla: z.enum(['overdue', 'due_soon']).optional(),
  sort: z.enum(['newest', 'oldest', 'activity', 'priority']).default('newest'),
});

async function buildWhere(req: Express.Request & { query: unknown }): Promise<{ where: Prisma.TicketWhereInput; q: z.output<typeof listQuery> }> {
  const q = parse(listQuery, req.query);
  const owed = q.awaiting === 'reply' ? (await prisma.$queryRaw<{ id: string }[]>`
    SELECT t."id" FROM "Ticket" t
    WHERE t."deletedAt" IS NULL AND t."status"::text = ANY(${[...OPEN_STATUSES]})
      AND (SELECT r."authorType"::text FROM "TicketReply" r WHERE r."ticketId" = t."id" ORDER BY r."createdAt" DESC LIMIT 1) = 'CUSTOMER'`).map((x) => x.id) : null;
  const created = dateFilter(parse(dateRange, req.query));
  const sla = q.sla ? await slaWhere(q.sla) : {};
  const contains = q.q ? { contains: q.q, mode: 'insensitive' as const } : undefined;
  return { q, where: { AND: [
    ticketAccess(req.auth),
    { deletedAt: q.deleted ? { not: null } : null },
    q.status.length ? { status: { in: q.status } } : {},
    q.open === '1' ? { status: { in: [...OPEN_STATUSES] } } : q.open === '0' ? { status: { notIn: [...OPEN_STATUSES] } } : {},
    q.priority.length ? { priority: { in: q.priority } } : {},
    q.category.length ? { category: { in: q.category } } : {},
    q.requestType.length ? { requestType: { in: q.requestType } } : {},
    q.assignee ? { assigneeId: q.assignee === 'none' ? null : q.assignee === 'me' ? req.auth.userId : q.assignee } : {},
    q.customerId ? { customerId: q.customerId } : {},
    q.installation ? { installationId: q.installation } : {},
    q.module ? { module: q.module } : {},
    created ? { createdAt: created } : {},
    owed ? { id: { in: owed } } : {},
    sla,
    contains ? { OR: [{ number: contains }, { subject: contains }, { externalRef: contains }, { sourceTicketId: contains }, { customer: { OR: [{ name: contains }, { company: contains }, { email: contains }] } }] } : {},
  ] } };
}

ticketsRouter.get('/', async (req, res) => {
  const { where, q } = await buildWhere(req);
  const orderBy: Prisma.TicketOrderByWithRelationInput[] =
    q.sort === 'oldest' ? [{ createdAt: 'asc' }] : q.sort === 'activity' ? [{ lastActivityAt: 'desc' }] : q.sort === 'priority' ? [{ priority: 'desc' }, { createdAt: 'asc' }] : [{ createdAt: 'desc' }];
  const [items, total] = await Promise.all([
    prisma.ticket.findMany({ where, ...paging(q), orderBy: [...orderBy, { id: 'asc' }], select: listSelect }),
    prisma.ticket.count({ where }),
  ]);
  res.json(paged(await withSla(items), total, q));
});

/** Counts for the queue tabs. */
ticketsRouter.get('/queues', async (req, res) => {
  const base = ticketScope(req.auth);
  const open: Prisma.TicketWhereInput = { status: { in: [...OPEN_STATUSES] } };
  const count = (...w: Prisma.TicketWhereInput[]) => prisma.ticket.count({ where: { AND: [base, ...w] } });
  const sla = await getSla();
  const [overdueWhere, dueSoonWhere] = await Promise.all([slaWhere('overdue', sla), slaWhere('due_soon', sla)]);
  const [all, openCount, mine, unassigned, urgent, waiting, services, requests, deleted, overdue, dueSoon] = await Promise.all([
    count(), count(open), count(open, { assigneeId: req.auth.userId }), count(open, { assigneeId: null }), count(open, { priority: 'URGENT' }), count({ status: 'WAITING_FOR_CUSTOMER' }),
    count(open, { requestType: 'SERVICE_REQUEST' }), count(open, { requestType: 'UPDATE_REQUEST' }),
    prisma.ticket.count({ where: { AND: [ticketAccess(req.auth), { deletedAt: { not: null } }] } }),
    count(overdueWhere), count(dueSoonWhere),
  ]);
  res.json({ all, open: openCount, mine, unassigned, urgent, waiting, services, requests, deleted, overdue, dueSoon });
});

/** People a ticket can be assigned to; also feeds the assignee filter. Not for those who only have their own tickets. */
ticketsRouter.get('/assignees', async (req, res) => {
  if (!can(req.auth, 'tickets.assign') && !seesTeamTickets((p) => can(req.auth, p))) throw forbidden();
  res.json(await usersWith(prisma, 'tickets.view'));
});

/** The SocialSell installations that the tickets this person can open came from; feeds the installation filter. */
ticketsRouter.get('/installations', async (req, res) => {
  res.json(await prisma.installation.findMany({ where: { tickets: { some: ticketAccess(req.auth) } }, orderBy: [{ company: { name: 'asc' } }, { name: 'asc' }], ...installation }));
});

/** Who tickets can be bulk-assigned to: for an Admin everyone and every role, for a Developer the other Developers. */
ticketsRouter.get('/bulk-assign/options', requirePermission('tickets.assign'), async (req, res) => {
  res.json(await bulkAssignOptions(req.auth));
});

/** An Admin assigns the chosen tickets to one person or shares them among a role; a Developer gives their own to another Developer. */
ticketsRouter.post('/bulk-assign', requirePermission('tickets.assign'), async (req, res) => {
  bulkAssignReach(req.auth);
  const body = parse(z.object({
    ticketIds: z.array(z.uuid('Invalid ticket ID')).min(1, 'Choose at least one ticket').max(BULK_ASSIGN_MAX, `Choose at most ${BULK_ASSIGN_MAX} tickets`).transform((ids) => [...new Set(ids)]),
    userId: idField.optional(),
    roleId: idField.optional(),
  }).refine((b) => !!b.userId !== !!b.roleId, { message: 'Choose either a person or a role', path: ['userId'] }), req.body);
  res.json(await bulkAssign(req.auth, body.ticketIds, body.userId ? { userId: body.userId } : { roleId: body.roleId! }));
});

ticketsRouter.post('/', requirePermission('tickets.create'), receiveFiles, (req, res) => withFiles(req, async (files) => {
  const body = parse(z.object({
    ...ticketFields, customerId: idField, priority: z.enum(PRIORITIES).default('NORMAL'), category: ticketFields.category.default('SUPPORT'), module: ticketFields.module.default(''),
    assigneeId: idField.or(z.literal('')).nullish().transform((v) => v || null), clientRequestId: z.uuid().optional(),
  }), req.body);
  if (body.assigneeId) need(req.auth, 'tickets.assign');
  await findCustomerId(req.auth, body.customerId);
  const existing = async () => body.clientRequestId ? prisma.ticket.findUnique({ where: { clientRequestId: body.clientRequestId }, select: { id: true, number: true, createdById: true } }) : null;
  const replay = async (t: { id: string; number: string; createdById: string | null }) => {
    await discardFiles(req);
    if (t.createdById !== req.auth.userId) throw badRequest('This request was already used.');
    res.status(200).json({ id: t.id, number: t.number });
  };
  const before = await existing();
  if (before) return replay(before);
  try {
    const t = await transaction((tx) => tickets.createTicket(tx, actorOf(req.auth), body, files));
    res.status(201).json({ id: t.id, number: t.number });
  } catch (e) {
    const raced = isUniqueViolation(e) ? await existing() : null; // double click: the first submission won
    if (raced) return replay(raced);
    throw e;
  }
}));

ticketsRouter.get('/:ref', async (req, res) => {
  const a = req.auth;
  const id = await findTicketId(a, param(req, 'ref'));
  const notes = can(a, 'tickets.internal_notes');
  // Estimates, fees and payments go with services: a Developer works the ticket without them.
  const pricing = can(a, 'services.view');
  const file = { select: { id: true, fileName: true, mimeType: true, size: true, createdAt: true, uploadedBy: person } };
  const ticket = await prisma.ticket.findUniqueOrThrow({
    where: { id },
    include: {
      customer: { select: { id: true, name: true, company: true, email: true, phone: true, plan: true, status: true, socialSellAccountId: true, accountManager: person } },
      assignee: person, createdBy: person, installation,
      // What the customer asked for in SocialSell. Its price is not theirs to see here: the proposal form has it.
      service: { select: { id: true, name: true, isActive: true, basePrice: true, currency: true } },
      replies: { orderBy: { createdAt: 'asc' }, include: { attachments: file } },
      attachments: { where: { replyId: null, noteId: null }, orderBy: { createdAt: 'asc' }, ...file },
      // With tickets.propose alone, only their own proposals (proposalScope).
      ...((pricing || can(a, 'tickets.propose')) && { proposals: { where: { AND: [{ deletedAt: null }, proposalScope(a)] }, orderBy: { createdAt: 'desc' as const }, select: { id: true, number: true, title: true, status: true, estimatedPrice: true, currency: true } } }),
    },
  });
  const [internalNotes, activity, fees, origin, openable, delivery, recordedBy, balance] = await Promise.all([
    notes ? prisma.ticketNote.findMany({ where: { ticketId: id }, orderBy: { createdAt: 'asc' }, include: { author: person, attachments: file } }) : null,
    prisma.activity.findMany({ where: { AND: [{ ticketId: id }, activityScope(a)] }, orderBy: { createdAt: 'desc' }, take: 200, select: { id: true, type: true, summary: true, isInternal: true, actorType: true, actorName: true, createdAt: true } }),
    pricing ? prisma.ticketFee.findMany({ where: { ticketId: id }, orderBy: { createdAt: 'desc' }, include: feeInclude }) : [],
    prisma.ticket.findUniqueOrThrow({ where: { id }, select: { sourceTicketId: true, installation: { select: { outboundUrl: true } } } }),
    openableCustomers(a, [ticket.customer.id]),
    ticket.replies.some((r) => r.authorType !== 'CUSTOMER') ? replyDeliveries(prisma, id) : null,
    tickets.recorders(prisma, id, ticket.replies),
    pricing ? balanceOf(prisma, { ticketId: id }) : null,
  ]);
  const { service } = ticket, fixed = service?.isActive && service.basePrice?.gt(0) && !fees.some((f) => f.kind === 'FIXED_PRICE' && (f.status === 'OPEN' || f.payments.some((p) => p.status === 'SUCCESSFUL' || p.status === 'REFUNDED')));
  const feesAllowed = pricing && !ticket.deletedAt && !!origin.sourceTicketId && !!origin.installation?.outboundUrl;
  const sla = (await withSla([ticket]))[0]!.sla;
  res.json({
    ...ticket, service: service && { id: service.id, name: service.name, isActive: service.isActive }, sla, replies: ticket.replies.map((r) => ({ ...r, delivery: r.authorType === 'CUSTOMER' || tickets.isSocialSellReply(r) ? null : delivery!(r.id), fromSocialSell: tickets.isSocialSellReply(r), recordedBy: recordedBy.get(r.id) ?? null })), customer: { ...ticket.customer, visible: openable.has(ticket.customer.id) },
    ...(!pricing && { estimateAmount: null, estimateCurrency: null, estimateNote: '', estimateUpdatedAt: null, estimateUpdatedBy: null }),
    proposals: 'proposals' in ticket && (pricing || ticket.assigneeId === a.userId) ? ticket.proposals : null, notes: internalNotes, activity,
    // Fixed fees for the customer to pay in SocialSell, each with its payments.
    fees: fees.map(ticketFeeView),
    feesAllowed,
    /** The chosen service's fixed price, while it is not charged on this ticket (e.g. one from before it was charged by itself). */
    fixedPriceOffer: feesAllowed && fixed ? { name: service.name, amount: service.basePrice!.toFixed(2), currency: service.currency } : null,
    /** What the customer owes, as SocialSell is told. */
    balance: balance && presentBalance(balance),
    paymentsEnabled: paymentsEnabled(),
  });
});

ticketsRouter.patch('/:ref', requirePermission('tickets.edit'), async (req, res) => {
  const id = await findTicketId(req.auth, param(req, 'ref'));
  const body = parse(z.object({ ...ticketFields, resolution: text(10_000), requestType: z.enum(REQUEST_TYPES) }).partial(), req.body);
  await transaction((tx) => tickets.updateTicket(tx, actorOf(req.auth), id, { ...body, requestTypeSetBy: req.auth.name }));
  res.json({ ok: true });
});

/** Indicative estimates are no longer made: a proposal is the only quotation. Those made before stay on their tickets, read-only. */
ticketsRouter.put('/:ref/estimate', requirePermission('tickets.edit', 'services.create'), async (req) => {
  await findTicketId(req.auth, param(req, 'ref'));
  throw new AppError(410, 'ESTIMATES_RETIRED', 'Cost estimates are no longer used. Create a proposal with the final price instead.');
});

const feeInclude = { includedIn: includedInSelect, payments: { orderBy: { createdAt: 'desc' } } } satisfies Prisma.TicketFeeInclude;
/** A ticket fee for staff: amount as a 2-decimal string, with its payments. `includedIn.charged`: that quotation charges it now. */
const ticketFeeView = ({ payments, amount, includedInId: _includedInId, includedIn, ...x }: Prisma.TicketFeeGetPayload<{ include: typeof feeInclude }>) =>
  ({ ...x, amount: amount.toFixed(2), includedIn: includedIn && { id: includedIn.id, number: includedIn.number, charged: !!coveredBy({ includedIn }) }, payments: payments.map(paymentView) });

/**
 * A fee for the customer to pay in SocialSell: one from the admins' list, the fixed price of the service they chose,
 * or, for an Admin only, an additional charge with its own description and amount.
 */
const newFee = z.union([
  z.strictObject({ supportFeeId: idField }),
  z.strictObject({ fixedPrice: z.literal(true) }),
  z.strictObject({
    description: required(1000, 'Description'), currency: currencyField.optional(),
    amount: z.coerce.number().positive('The amount must be more than 0').max(9_999_999_999.99, 'The amount is too large').multipleOf(0.01, 'Use at most 2 decimals'),
  }),
]);
ticketsRouter.post('/:ref/fees', requirePermission('services.create'), async (req, res) => {
  const id = await findTicketId(req.auth, param(req, 'ref'));
  const raw = (req.body ?? {}) as Record<string, unknown>;
  // Parsed by the one kind that was meant, so its own messages are shown.
  const body = parse('supportFeeId' in raw || !('description' in raw || 'amount' in raw || 'fixedPrice' in raw) ? newFee.options[0] : 'fixedPrice' in raw ? newFee.options[1] : newFee.options[2], raw) as z.output<typeof newFee>;
  if ('description' in body && req.auth.roleKey !== ADMIN_ROLE_KEY) throw forbidden('Only an admin can add a charge that is not in the fee list.');
  const currency = 'description' in body ? body.currency ?? (await getSettings()).currency : '';
  const actor = actorOf(req.auth);
  const fee = await transaction((tx) => ('supportFeeId' in body ? applyFee(tx, actor, id, body.supportFeeId) : 'fixedPrice' in body ? chargeFixedPrice(tx, actor, id) : applyCustomFee(tx, actor, id, { ...body, currency })));
  // The fee as saved, in the same shape as the ticket's fee list (id and number first, as before).
  const f = await prisma.ticketFee.findUniqueOrThrow({ where: { id: fee!.id }, include: feeInclude });
  res.status(201).json(ticketFeeView(f));
});

/** Cancels an unpaid fee: whoever applied it, or people who manage services. */
ticketsRouter.post('/:ref/fees/:feeId/cancel', requirePermission('services.create'), async (req, res) => {
  const id = await findTicketId(req.auth, param(req, 'ref'));
  const fee = await prisma.ticketFee.findFirst({ where: { id: param(req, 'feeId'), ticketId: id }, select: { id: true, createdById: true } });
  if (!fee) throw notFound('Fee');
  if (!can(req.auth, 'services.manage') && fee.createdById !== req.auth.userId) throw forbidden('Only the person who applied this fee, or someone who manages services, can cancel it.');
  const changed = await transaction((tx) => cancelFee(tx, actorOf(req.auth), fee.id));
  res.json({ ok: true, changed });
});

ticketsRouter.put('/:ref/assignee', requirePermission('tickets.assign'), async (req, res) => {
  const id = await findTicketId(req.auth, param(req, 'ref'));
  const { assigneeId } = parse(z.object({ assigneeId: idField.nullable() }), req.body);
  await transaction((tx) => tickets.assignTicket(tx, actorOf(req.auth), id, assigneeId));
  res.json({ ok: true });
});

ticketsRouter.put('/:ref/priority', requirePermission('tickets.change_priority'), async (req, res) => {
  const id = await findTicketId(req.auth, param(req, 'ref'));
  const { priority } = parse(z.object({ priority: z.enum(PRIORITIES) }), req.body);
  await transaction((tx) => tickets.changePriority(tx, actorOf(req.auth), id, priority));
  res.json({ ok: true });
});

ticketsRouter.put('/:ref/status', requirePermission('tickets.change_status'), async (req, res) => {
  const id = await findTicketId(req.auth, param(req, 'ref'));
  const body = parse(z.object({ status: z.enum(TICKET_STATUSES), resolution: text(10_000).optional() }), req.body);
  if (PROPOSAL_TICKET_STATUSES.includes(body.status)) need(req.auth, 'services.view');
  await transaction((tx) => tickets.changeStatus(tx, actorOf(req.auth), id, body.status, body.resolution));
  res.json({ ok: true });
});

ticketsRouter.post('/:ref/reopen', requirePermission('tickets.change_status'), async (req, res) => {
  const id = await findTicketId(req.auth, param(req, 'ref'));
  await transaction((tx) => tickets.reopenTicket(tx, actorOf(req.auth), id));
  res.json({ ok: true });
});

ticketsRouter.post('/:ref/replies', requirePermission('tickets.reply'), receiveFiles, (req, res) => withFiles(req, async (files) => {
  const id = await findTicketId(req.auth, param(req, 'ref'));
  const body = parse(z.object({ body: required(20_000, 'Message'), fromCustomer: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).default(false) }), req.body);
  const r = await transaction((tx) => tickets.addReply(tx, actorOf(req.auth), id, { ...body, files }));
  res.status(201).json({ id: r.id, delivery: r.delivery });
}));

ticketsRouter.post('/:ref/notes', requirePermission('tickets.internal_notes'), receiveFiles, (req, res) => withFiles(req, async (files) => {
  const id = await findTicketId(req.auth, param(req, 'ref'));
  const { body } = parse(z.object({ body: required(20_000, 'Note') }), req.body);
  const n = await transaction((tx) => tickets.addNote(tx, actorOf(req.auth), id, body, files));
  res.status(201).json({ id: n.id });
}));

ticketsRouter.post('/:ref/attachments', requirePermission('tickets.edit'), receiveFiles, (req, res) => withFiles(req, async (files) => {
  if (!files.length) throw badRequest('Choose at least one file.');
  const id = await findTicketId(req.auth, param(req, 'ref'));
  const r = await transaction((tx) => tickets.addAttachments(tx, actorOf(req.auth), id, files));
  res.status(201).json({ ok: true, ...r }); // skipped: already attached, or the same file twice
}));

ticketsRouter.get('/:ref/attachments/:fileId', async (req, res) => {
  const ticketId = await findTicketId(req.auth, param(req, 'ref'));
  const f = await prisma.attachment.findFirst({ where: { id: param(req, 'fileId'), ticketId } });
  if (!f || (f.noteId && !can(req.auth, 'tickets.internal_notes'))) throw notFound('File');
  await sendFile(res, f);
});
