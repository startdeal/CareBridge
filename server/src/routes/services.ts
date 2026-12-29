import { Router } from 'express';
import { z } from 'zod';
import { ADMIN_ROLE_KEY, nextProposalStatuses, nextTechnicalStatuses, PROPOSAL_STATUSES } from '@sscc/shared';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { csvEnum, currencyField, dateRange, idField, pageFields, paged, paging, param, parse, required, text, timezone, toCsv } from '../lib/http.ts';
import { assertWholeAmount } from '../lib/money.ts';
import { isUniqueViolation, Prisma, prisma, transaction, type Tx } from '../lib/prisma.ts';
import { requireAnyPermission, requirePermission } from '../middleware/auth.ts';
import { findCustomerId, findTicketId, internalScope, PRICING_ACTIVITY, proposalScope, ticketAccess } from '../services/access.ts';
import { actorOf, can, type Auth } from '../services/context.ts';
import { coveredBy, includedInSelect } from '../services/charges.ts';
import { PAYMENT_FILTERS, paymentsEnabled, paymentView, proposalPaymentWhere, refundPayment, simulateMockRefund, syncPaidPayments } from '../services/payments.ts';
import { paymentSetup } from '../services/payment-providers/index.ts';
import { paymentReport, REPORT_STATUSES, statusWhere } from '../services/payment-report.ts';
import { config } from '../config.ts';
import { createProposal, deleteProposal, draftAgain, isDecidedInSocialSell, resendProposal, setProposalStatus, syncHistoricalProposals, updateProposal } from '../services/proposals.ts';
import { audit, diff } from '../services/records.ts';
import { getSettings } from '../services/settings.ts';
import { catalogueStatus, isShownInSocialSell, queueCatalogue, queueService } from '../webhooks/outbound.ts';

const price = z.coerce.number().min(0).max(9_999_999_999).nullable();
const days = z.coerce.number().int().min(0).max(3650).nullable();

// ---------- Service catalogue ----------
export const servicesRouter = Router();
servicesRouter.use(requireAnyPermission('services.view', 'tickets.propose'));

const serviceSchema = z.object({ name: required(120, 'Name'), category: text(80), description: text(5000), basePrice: price, currency: currencyField, estimatedDays: days, isActive: z.boolean() }).partial().required({ name: true });
const NAME_TAKEN = 'A service with this name already exists.';
const uniqueName = async <T>(fn: () => Promise<T>) => { try { return await fn(); } catch (e) { if (isUniqueViolation(e)) throw conflict(NAME_TAKEN); throw e; } };
/** The same name in other capitals or spacing is the same service. One check at a time, so two people cannot add it at once. */
async function assertNameFree(tx: Tx, name: string, exceptId = '') {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended('service-name', 0))::text`;
  const same = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Service" WHERE "id" <> ${exceptId}
      AND lower(regexp_replace(trim("name"), '[[:space:]]+', ' ', 'g')) = lower(regexp_replace(trim(${name}), '[[:space:]]+', ' ', 'g')) LIMIT 1`;
  if (same.length) throw conflict(NAME_TAKEN);
}
/** The service locked for a change, so its updates reach SocialSell in the order they were made. */
async function lockService(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT "id" FROM "Service" WHERE "id" = ${id} FOR UPDATE`;
  return tx.service.findUniqueOrThrow({ where: { id }, include: { _count: { select: { proposals: true, tickets: true } } } });
}

/** Someone who only makes technical proposals gets the services they can offer, not the whole catalogue. */
servicesRouter.get('/', async (req, res) => {
  if (!can(req.auth, 'services.view')) {
    res.json(await prisma.service.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, category: true, description: true, basePrice: true, currency: true, estimatedDays: true, isActive: true } }));
    return;
  }
  res.json(await prisma.service.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }], include: { _count: { select: { proposals: true, tickets: true } } } }));
});
servicesRouter.post('/', requirePermission('services.manage'), async (req, res) => {
  const body = parse(serviceSchema, req.body);
  const currency = body.currency ?? (await getSettings()).currency;
  assertWholeAmount(body.basePrice, currency, 'basePrice');
  const s = await uniqueName(() => transaction(async (tx) => {
    await assertNameFree(tx, body.name);
    const x = await tx.service.create({ data: { ...body, currency } });
    await audit(tx, actorOf(req.auth), 'service.create', 'Service', x);
    await queueService(tx, x);
    return x;
  }));
  res.status(201).json({ id: s.id });
});
servicesRouter.patch('/:id', requirePermission('services.manage'), async (req, res) => {
  const body = parse(serviceSchema.partial(), req.body);
  await uniqueName(() => transaction(async (tx) => {
    const before = await lockService(tx, param(req, 'id'));
    const changes = diff(before, body);
    if (!Object.keys(changes).length) return;
    if (changes.name) await assertNameFree(tx, body.name!, before.id);
    if (body.basePrice !== undefined || body.currency) assertWholeAmount(body.basePrice === undefined ? before.basePrice : body.basePrice, body.currency ?? before.currency, 'basePrice');
    const after = await tx.service.update({ where: { id: before.id }, data: body });
    await audit(tx, actorOf(req.auth), 'service.update', 'Service', after, changes);
    await queueService(tx, after);
  }));
  res.json({ ok: true });
});
servicesRouter.delete('/:id', requirePermission('services.manage'), async (req, res) => {
  await transaction(async (tx) => {
    const s = await lockService(tx, param(req, 'id'));
    if (s._count.proposals) throw conflict('This service is used in proposals. Deactivate it instead.');
    if (s._count.tickets) throw conflict('Customers asked for this service on tickets. Deactivate it instead.');
    await tx.service.delete({ where: { id: s.id } });
    await audit(tx, actorOf(req.auth), 'service.delete', 'Service', { id: s.id, name: s.name });
    await queueService(tx, s, { deleted: true });
  });
  res.json({ ok: true });
});

/** Admins: sends every service as it is now to every SocialSell installation that receives updates. Safe to repeat: SocialSell keeps one per ID. */
servicesRouter.post('/sync-socialsell', requirePermission('services.sync'), async (req, res) => {
  const r = await transaction(async (tx) => {
    const installations = await tx.installation.count({ where: { isActive: true, outboundUrl: { not: null }, company: { isActive: true } } });
    const { services, queued } = await queueCatalogue(tx);
    if (queued) await audit(tx, actorOf(req.auth), 'service.sync_socialsell', 'Service', { name: `${services} services` }, { services, installations });
    return { services, installations, queued };
  });
  res.json(r);
});
/** Admins: how many of the current services each installation confirmed it saved. */
servicesRouter.get('/sync-socialsell', requirePermission('services.sync'), async (_req, res) => { res.json(await catalogueStatus(prisma)); });

// ---------- Proposals ----------
export const proposalsRouter = Router();
proposalsRouter.use(requireAnyPermission('services.view', 'tickets.propose'));

const include = { customer: { select: { id: true, name: true, company: true } }, ticket: { select: { id: true, number: true, subject: true, assigneeId: true, deletedAt: true } }, service: { select: { id: true, name: true } }, createdBy: { select: { id: true, name: true } } } satisfies Prisma.ProposalInclude;
const proposalSchema = z.object({
  customerId: idField, ticketId: idField.or(z.literal('')).nullable().transform((v) => v || null), serviceId: idField.or(z.literal('')).nullable().transform((v) => v || null),
  /** A service outside the catalogue. Ignored when serviceId is set. */
  customServiceName: text(160),
  title: required(200, 'Title'), description: text(20_000), estimatedPrice: price, estimatedDays: days, currency: currencyField, internalNotes: text(10_000),
  /** Fees of the ticket that the price already contains, so they are not charged beside it. */
  includedFeeIds: z.array(idField).max(50),
});

/** A newly chosen catalogue service must exist and still be offered; a deactivated one stays on the proposals that have it. */
async function assertOffered(serviceId: string | null | undefined, current: string | null = null) {
  if (!serviceId || serviceId === current) return;
  if (!(await prisma.service.count({ where: { id: serviceId, isActive: true } }))) throw badRequest('This service is no longer offered. Choose another one, or a custom service.', { serviceId: 'No longer offered' });
}

async function load(a: Auth, id: string) {
  const p = await prisma.proposal.findFirst({ where: { AND: [{ OR: [{ id }, { number: id }] }, proposalScope(a)] }, include });
  if (!p) throw notFound('Proposal');
  return p;
}
interface Owned { createdById: string; ticket: { assigneeId: string | null; deletedAt: Date | null } | null }
/** services.manage covers every accessible proposal; services.create covers the person's own. */
const manages = (a: Auth, p: Owned) => can(a, 'services.manage') || (can(a, 'services.create') && p.createdById === a.userId);
/** tickets.propose (a Developer): only their own proposals, while the ticket is assigned to them. */
const proposes = (a: Auth, p: Owned) => can(a, 'tickets.propose') && p.createdById === a.userId && p.ticket?.assigneeId === a.userId && !p.ticket.deletedAt;
async function loadEditable(a: Auth, id: string) {
  const p = await load(a, id);
  if (p.deletedAt) throw conflict(`Proposal ${p.number} was deleted and can no longer be changed.`, 'PROPOSAL_DELETED');
  if (!manages(a, p) && !proposes(a, p)) throw forbidden();
  return p;
}

/** Only an admin or, with permission to make or manage proposals, the person who created it or its ticket is assigned to. Technical proposals are cancelled by their author, not deleted. */
const canDelete = (a: Auth, p: Owned) =>
  a.roleKey === ADMIN_ROLE_KEY || ((can(a, 'services.create') || can(a, 'services.manage')) && (p.createdById === a.userId || (!!p.ticket?.assigneeId && p.ticket.assigneeId === a.userId)));

/**
 * Admins: sends SocialSell every sent proposal it does not have yet, or whose latest status it has not received
 * (see syncHistoricalProposals). {"dryRun": true} only lists what would be sent.
 */
proposalsRouter.post('/sync-socialsell', async (req, res) => {
  if (!can(req.auth, 'services.sync')) throw forbidden('Only an admin can do this.');
  const { dryRun } = parse(z.object({ dryRun: z.boolean().default(true) }), req.body ?? {});
  res.json(await transaction((tx) => syncHistoricalProposals(tx, actorOf(req.auth), { dryRun })));
});

proposalsRouter.get('/', requirePermission('services.view'), async (req, res) => {
  const q = parse(z.object({ ...pageFields, q: text(200).optional(), deleted: z.enum(['true', 'false']).default('false'), status: csvEnum(PROPOSAL_STATUSES), payment: z.enum(PAYMENT_FILTERS).optional(), customerId: idField.optional(), sort: z.enum(['newest', 'oldest']).default('newest') }), req.query);
  const contains = q.q ? { contains: q.q, mode: 'insensitive' as const } : undefined;
  const base: Prisma.ProposalWhereInput = { AND: [proposalScope(req.auth), { deletedAt: q.deleted === 'true' ? { not: null } : null }, q.customerId ? { customerId: q.customerId } : {}, contains ? { OR: [{ number: contains }, { title: contains }, { customer: { OR: [{ name: contains }, { company: contains }] } }] } : {}, q.payment ? proposalPaymentWhere(q.payment) : {}] };
  const where: Prisma.ProposalWhereInput = { AND: [base, q.status.length ? { status: { in: q.status } } : {}] };
  const [items, total, groups] = await Promise.all([
    prisma.proposal.findMany({ where, ...paging(q), orderBy: [{ createdAt: q.sort === 'oldest' ? 'asc' : 'desc' }, { id: 'asc' }], include }),
    prisma.proposal.count({ where }),
    prisma.proposal.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
  ]);
  res.json({ ...paged(items, total, q), counts: Object.fromEntries(groups.map((g) => [g.status, g._count._all])) });
});

proposalsRouter.post('/', requireAnyPermission('services.create', 'tickets.propose'), async (req, res) => {
  const body = parse(proposalSchema.partial().required({ customerId: true, title: true }), req.body);
  await findCustomerId(req.auth, body.customerId);
  if (body.ticketId) await findTicketId(req.auth, body.ticketId);
  if (!can(req.auth, 'services.create') && !(body.ticketId && (await prisma.ticket.count({ where: { id: body.ticketId, assigneeId: req.auth.userId, deletedAt: null } })))) throw forbidden('You can only create proposals for tickets assigned to you.');
  await assertOffered(body.serviceId);
  const currency = body.currency ?? (await getSettings()).currency;
  assertWholeAmount(body.estimatedPrice, currency, 'estimatedPrice');
  const p = await transaction((tx) => createProposal(tx, actorOf(req.auth), { ...body, description: body.description ?? '', internalNotes: body.internalNotes ?? '', currency }));
  res.status(201).json({ id: p.id, number: p.number });
});

/**
 * What a ticket already charges beside a new price, for the proposal form: its fees, and which are paid or part of
 * another proposal. Someone who only makes technical proposals sees the fixed price of the service (a catalogue price).
 */
proposalsRouter.get('/fees', async (req, res) => {
  const { ticketId } = parse(z.object({ ticketId: idField }), req.query);
  const id = await findTicketId(req.auth, ticketId);
  const fees = await prisma.ticketFee.findMany({
    where: { ticketId: id, status: 'OPEN', ...(!can(req.auth, 'services.view') && { kind: 'FIXED_PRICE' }) }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { includedIn: includedInSelect, payments: { where: { status: 'SUCCESSFUL' }, select: { id: true }, take: 1 } },
  });
  res.json(fees.map((f) => ({ id: f.id, number: f.number, kind: f.kind, name: f.name, description: f.description, amount: f.amount.toFixed(2), currency: f.currency, serviceId: f.serviceId, paid: f.payments.length > 0, includedIn: f.includedIn && (coveredBy(f) || (f.includedIn.status === 'DRAFT' && !f.includedIn.deletedAt)) ? { id: f.includedIn.id, number: f.includedIn.number } : null })));
});

proposalsRouter.get('/:id', async (req, res) => {
  const p = await load(req.auth, param(req, 'id'));
  const full = manages(req.auth, p);
  const editable = !p.deletedAt && (full || proposes(req.auth, p));
  // Payments, in the record, the history and the updates sent, are only for those who can see services.
  const seesPayments = can(req.auth, 'services.view');
  const history = await prisma.activity.findMany({ where: { AND: [{ proposalId: p.id, ...(!seesPayments && { type: { notIn: PRICING_ACTIVITY } }) }, internalScope(req.auth)] }, orderBy: { createdAt: 'desc' }, select: { id: true, type: true, summary: true, isInternal: true, actorType: true, actorName: true, createdAt: true } });
  const payments = seesPayments ? await prisma.payment.findMany({ where: { proposalId: p.id }, orderBy: { createdAt: 'desc' } }) : null;
  const includedFees = await prisma.ticketFee.findMany({ where: { includedInId: p.id, status: 'OPEN', ...(!seesPayments && { kind: 'FIXED_PRICE' }) }, orderBy: { number: 'asc' }, select: { id: true, number: true, name: true, amount: true, currency: true } });
  const socialSell = { ...(await socialSellStatus(p.id, p.sentAt, history)), decided: await isDecidedInSocialSell(prisma, p) };
  if (!seesPayments) socialSell.deliveries = socialSell.deliveries.filter((d) => d.type !== 'proposal.payment.updated');
  res.json({
    ...p, editable, next: !editable ? [] : full ? nextProposalStatuses(p.status) : nextTechnicalStatuses(p.status), deletable: !p.deletedAt && canDelete(req.auth, p), activity: history, socialSell, includedFees: includedFees.map((f) => ({ ...f, amount: f.amount.toFixed(2) })),
    payments: payments?.map(paymentView) ?? null, paymentsEnabled: paymentsEnabled(),
  });
});

/**
 * Where the proposal stands with SocialSell: whether the customer can receive it there, each update sent and whether
 * it arrived, and the customer's response. Errors are the receiver's own messages; no keys or addresses are shown.
 */
async function socialSellStatus(id: string, sentAt: Date | null, history: { type: string; actorType: string; actorName: string; createdAt: Date }[]) {
  const { customer: c } = (await prisma.proposal.findUniqueOrThrow({ where: { id }, select: { customer: { select: { sourceUserId: true, installation: { select: { name: true, isActive: true, outboundUrl: true, company: { select: { isActive: true } } } } } } } }));
  const i = c.installation;
  const deliveries = await prisma.webhookDelivery.findMany({
    where: { installationId: { not: null }, event: { proposalId: id } }, orderBy: { event: { seq: 'desc' } }, take: 20,
    select: { status: true, attempts: true, deliveredAt: true, lastError: true, event: { select: { type: true, createdAt: true, payload: true } } },
  });
  const lastSent = deliveries.find((d) => d.event.type === 'proposal.sent');
  const viewed = sentAt && history.find((a) => a.type === 'PROPOSAL_VIEWED' && a.createdAt >= sentAt);
  const decision = history.find((a) => a.type === 'PROPOSAL_ACCEPTED' || a.type === 'PROPOSAL_REJECTED');
  return {
    connected: !!(i && c.sourceUserId),
    /** Delivered without a ticket before SocialSell supported that, so the customer may not see it. */
    notShown: lastSent?.status === 'DELIVERED' && !isShownInSocialSell(lastSent.event.payload),
    installation: i ? { name: i.name, canReceive: i.isActive && i.company.isActive && !!i.outboundUrl } : null,
    deliveries: deliveries.map((d) => ({
      type: d.event.type, status: d.status, attempts: d.attempts, deliveredAt: d.deliveredAt, lastError: d.lastError, createdAt: d.event.createdAt,
          })),
    viewedAt: viewed ? viewed.createdAt : null,
    decision: decision ? { status: decision.type === 'PROPOSAL_ACCEPTED' ? 'ACCEPTED' : 'REJECTED', by: decision.actorType === 'CUSTOMER' ? 'customer' : 'staff', name: decision.actorName, at: decision.createdAt } : null,
  };
}

proposalsRouter.patch('/:id', async (req, res) => {
  const p = await loadEditable(req.auth, param(req, 'id'));
  const body = parse(proposalSchema.omit({ customerId: true }).partial(), req.body);
  if (!manages(req.auth, p) && body.ticketId !== undefined && body.ticketId !== p.ticketId) throw forbidden('This proposal stays with its ticket.');
  if (body.ticketId) await findTicketId(req.auth, body.ticketId);
  await assertOffered(body.serviceId, p.serviceId);
  // Fees this person cannot see (see GET /fees) stay part of the price.
  if (body.includedFeeIds && !can(req.auth, 'services.view')) body.includedFeeIds.push(...(await prisma.ticketFee.findMany({ where: { includedInId: p.id, kind: 'ADDITIONAL' }, select: { id: true } })).map((f) => f.id));
  await transaction((tx) => updateProposal(tx, actorOf(req.auth), p.id, body));
  res.json({ ok: true });
});

/** Delivers a sent proposal to SocialSell again (same permission as changing its status). */
proposalsRouter.post('/:id/resend', async (req, res) => {
  const p = await loadEditable(req.auth, param(req, 'id'));
  const replaced = await transaction((tx) => resendProposal(tx, actorOf(req.auth), p.id));
  res.json({ ok: true, replaced });
});

/**
 * Deletes (archives) a proposal; see deleteProposal. Separate from cancelling. The body must say {"confirm": true},
 * so a stray request cannot do it.
 */
proposalsRouter.delete('/:id', async (req, res) => {
  const p = await load(req.auth, param(req, 'id'));
  if (!canDelete(req.auth, p)) throw forbidden('Only an admin, the person who created this proposal, or the person its ticket is assigned to can delete it.');
  const body = parse(z.object({ confirm: z.literal(true, 'Confirm the deletion'), reason: text(500).optional() }), req.body ?? {});
  const deleted = await transaction((tx) => deleteProposal(tx, actorOf(req.auth), p.id, body.reason ?? ''));
  res.json({ ok: true, deleted });
});

proposalsRouter.put('/:id/status', async (req, res) => {
  const p = await loadEditable(req.auth, param(req, 'id'));
  const { status } = parse(z.object({ status: z.enum(PROPOSAL_STATUSES) }), req.body);
  const o = { technical: !manages(req.auth, p) };
  // Back to draft may make a new version instead (see draftAgain); `id` is the proposal to continue with.
  const next = await transaction(async (tx) => (status === 'DRAFT' ? draftAgain(tx, actorOf(req.auth), p.id, o) : { ...(await setProposalStatus(tx, actorOf(req.auth), p.id, status, o)), created: false }));
  res.json({ ok: true, id: next.id, number: next.number, created: next.created });
});

/**
 * Payments for proposals and ticket fees, newest first, for admins and people who manage proposals (only for
 * proposals and tickets they can see). References and amounts only. Admins also get the report totals for the
 * filters (see services/payment-report.ts) and can export them.
 */
export const paymentsRouter = Router();
const paymentFilters = z.object({
  status: csvEnum(REPORT_STATUSES), provider: z.enum(['mock', 'razorpay']).optional(), mode: z.enum(['test', 'live']).optional(), kind: z.enum(['proposal', 'fee']).optional(),
});
function paymentWhere(a: Auth, q: z.output<typeof paymentFilters>): Prisma.PaymentWhereInput {
  // Proposal payments for proposals the person can see; fee payments for tickets they can see.
  const visible: Prisma.PaymentWhereInput = { OR: [{ proposal: { is: proposalScope(a) } }, { ticketFee: { is: { ticket: ticketAccess(a) } } }] };
  const kind: Prisma.PaymentWhereInput = q.kind === 'proposal' ? { proposalId: { not: null } } : q.kind === 'fee' ? { ticketFeeId: { not: null } } : {};
  return { AND: [visible, kind, statusWhere(q.status), q.provider ? { provider: q.provider.toUpperCase() } : {}, q.mode ? { mode: q.mode } : {}] };
}
const isAdmin = (a: Auth) => a.roleKey === ADMIN_ROLE_KEY;

paymentsRouter.get('/', async (req, res) => {
  const admin = isAdmin(req.auth);
  if (!admin && !can(req.auth, 'services.manage')) throw forbidden();
  const q = parse(paymentFilters.extend(pageFields), req.query);
  const r = parse(dateRange, req.query);
  const base = paymentWhere(req.auth, q);
  const dated = !!(r.gte || r.lte);
  // A period is worked out from payment and refund dates; Admins also get the totals. Without a period, a very large
  // history still lists, only without totals.
  let report: Awaited<ReturnType<typeof paymentReport>> | null = null;
  if (dated) report = await paymentReport(base, r);
  else if (admin) report = await paymentReport(base, r).catch((e: unknown) => { if (e instanceof AppError && e.code === 'REPORT_TOO_LARGE') return null; throw e; });
  const where: Prisma.PaymentWhereInput = dated ? { id: { in: report!.rows.map((x) => x.id) } } : base;
  const [items, total] = await Promise.all([
    prisma.payment.findMany({
      where, ...paging(q), orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      include: { customer: { select: { id: true, name: true } }, ticket: { select: { id: true, number: true } }, proposal: { select: { id: true, number: true, title: true, status: true, deletedAt: true } }, ticketFee: { select: { id: true, number: true, name: true, status: true } } },
    }),
    prisma.payment.count({ where }),
  ]);
  res.json({
    ...paged(items.map((x) => ({
      ...paymentView(x), kind: x.proposalId ? 'proposal' : 'fee', customer: x.customer, ticket: x.ticket,
      proposal: x.proposal && { id: x.proposal.id, number: x.proposal.number, title: x.proposal.title, status: x.proposal.status, deleted: !!x.proposal.deletedAt, customer: x.customer },
      fee: x.ticketFee,
    })), total, q),
    enabled: paymentsEnabled(),
    ...(admin && { summary: report?.summary ?? null }),
  });
});

/** Admins: sends SocialSell the current record of every completed payment (see syncPaidPayments). {"dryRun": true} only lists them. */
paymentsRouter.post('/sync-socialsell', async (req, res) => {
  if (!can(req.auth, 'services.sync')) throw forbidden('Only an admin can do this.');
  const { dryRun } = parse(z.object({ dryRun: z.boolean().default(true) }), req.body ?? {});
  res.json(await transaction((tx) => syncPaidPayments(tx, actorOf(req.auth), { dryRun })));
});

/** Admins: the filtered payments as CSV, with their figures and the same totals as the report. */
paymentsRouter.get('/export', async (req, res) => {
  if (!can(req.auth, 'payments.export')) throw forbidden();
  const q = parse(paymentFilters, req.query);
  const r = parse(dateRange, req.query);
  const { tz } = parse(z.object({ tz: timezone }), req.query);
  const { rows, summary } = await paymentReport(paymentWhere(req.auth, q), r);
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const when = (d: Date | null) => (d ? fmt.format(d).replace(', ', ' ') : '');
  const num = (d: Prisma.Decimal) => Number(d.toFixed(2)); // numbers, so a negative net is not taken for a formula
  const out: Record<string, unknown>[] = rows.map((x) => ({
    paymentId: x.providerPaymentId ?? '', orderId: x.orderId, customer: x.customer.name, type: x.proposalId ? 'Proposal' : 'Ticket fee',
    reference: x.proposal?.number ?? x.ticketFee?.number ?? '', provider: x.provider === 'MOCK' ? 'Mock payments' : 'Razorpay', mode: x.mode, status: x.label,
    paymentDate: when(x.paidAt ?? x.createdAt), currency: x.currency, amount: num(x.amount), refunded: num(x.refundedAmount), remaining: num(x.remaining),
    lastRefund: when(x.refunds.at(-1)?.at ?? null), collectedInPeriod: num(x.collectedInPeriod), refundedInPeriod: num(x.refundedInPeriod),
    netInPeriod: num(x.collectedInPeriod.sub(x.refundedInPeriod)),
  }));
  for (const t of summary) {
    out.push({
      paymentId: `Total (${t.currency}${t.mode === 'test' ? ', test' : ''})`, currency: t.currency, mode: t.mode,
      status: `${t.successful} received, ${t.refundedPayments} refunded`,
      collectedInPeriod: Number(t.collected), refundedInPeriod: Number(t.refunded), netInPeriod: Number(t.net),
    });
  }
  await audit(prisma, actorOf(req.auth), 'report.export', 'Report', { name: 'payments' }, { rows: rows.length, from: r.gte?.toISOString() ?? null, to: r.lte?.toISOString() ?? null, status: q.status, kind: q.kind ?? null });
  res.attachment(`payments-${new Date().toISOString().slice(0, 10)}.csv`).type('text/csv').send(toCsv(out, [
    ['paymentId', 'Payment ID'], ['orderId', 'Order ID'], ['customer', 'Customer'], ['type', 'Payment type'], ['reference', 'Reference'], ['provider', 'Provider'], ['mode', 'Mode'],
    ['status', 'Status'], ['paymentDate', 'Payment date'], ['currency', 'Currency'], ['amount', 'Amount'], ['refunded', 'Refunded amount'], ['remaining', 'Remaining collected'],
    ['lastRefund', 'Last refund date'], ['collectedInPeriod', 'Collected in period'], ['refundedInPeriod', 'Refunded in period'], ['netInPeriod', 'Net in period'],
  ]));
});

// ---------- Fixed fees (fixed-price support) ----------
const feeSchema = z.object({
  name: required(120, 'Name'), description: text(1000),
  amount: z.coerce.number().positive('The fee must be more than 0').max(9_999_999_999.99, 'The fee is too large').multipleOf(0.01, 'Use at most 2 decimals'),
  currency: currencyField, isActive: z.boolean(),
});
const uniqueFee = async <T>(fn: () => Promise<T>) => { try { return await fn(); } catch (e) { if (isUniqueViolation(e)) throw conflict('A fee with this name already exists.'); throw e; } };
const feeView = (f: { id: string; name: string; description: string; amount: Prisma.Decimal; currency: string; isActive: boolean; createdAt: Date; updatedAt: Date; _count?: { ticketFees: number } }) => ({ ...f, amount: f.amount.toFixed(2) });

/** The fee list: admins see every fee; staff who can apply fees see the active ones. */
paymentsRouter.get('/fees', async (req, res) => {
  const admin = can(req.auth, 'settings.manage');
  if (!admin && !can(req.auth, 'services.create')) throw forbidden();
  const fees = await prisma.supportFee.findMany({ where: admin ? {} : { isActive: true }, orderBy: [{ isActive: 'desc' }, { name: 'asc' }], include: { _count: { select: { ticketFees: true } } } });
  res.json(fees.map(feeView));
});
/** Admins add and change fees. A fee is never deleted (tickets keep their copy); it is made inactive instead. */
paymentsRouter.post('/fees', requirePermission('settings.manage'), async (req, res) => {
  const body = parse(feeSchema.partial().required({ name: true, amount: true }), req.body);
  const currency = body.currency ?? (await getSettings()).currency;
  assertWholeAmount(body.amount, currency, 'amount');
  const fee = await uniqueFee(() => transaction(async (tx) => {
    const x = await tx.supportFee.create({ data: { ...body, currency, description: body.description ?? '' } });
    await audit(tx, actorOf(req.auth), 'fee.create', 'SupportFee', x, { amount: x.amount.toFixed(2), currency: x.currency });
    return x;
  }));
  res.status(201).json(feeView(fee));
});
paymentsRouter.patch('/fees/:id', requirePermission('settings.manage'), async (req, res) => {
  const body = parse(feeSchema.partial(), req.body);
  const fee = await uniqueFee(() => transaction(async (tx) => {
    const before = await tx.supportFee.findUnique({ where: { id: param(req, 'id') } });
    if (!before) throw notFound('Fee');
    if (body.amount !== undefined || body.currency) assertWholeAmount(body.amount ?? before.amount, body.currency ?? before.currency, 'amount');
    const x = await tx.supportFee.update({ where: { id: before.id }, data: body });
    const changes = diff({ ...before, amount: before.amount.toFixed(2) }, { ...body, ...(body.amount !== undefined && { amount: x.amount.toFixed(2) }) });
    if (Object.keys(changes).length) await audit(tx, actorOf(req.auth), 'fee.update', 'SupportFee', x, changes);
    return x;
  }));
  res.json(feeView(fee));
});

/**
 * The payment configuration, for admins: which provider and mode, whether it is ready and why not. Secrets are never
 * returned, only whether each is set; they live in the server's environment (docs/PAYMENTS.md).
 */
paymentsRouter.get('/settings', async (req, res) => {
  if (!can(req.auth, 'settings.manage')) throw forbidden();
  const setup = paymentSetup();
  const r = config.payments.razorpay;
  const kind = r.keyId?.startsWith('rzp_live_') ? 'live' : r.keyId?.startsWith('rzp_test_') ? 'test' : null;
  res.json({
    ...setup,
    environment: config.env,
    methods: config.payments.methods,
    providers: [
      { name: 'mock', label: 'Mock payments', selected: setup.provider === 'mock', modes: ['test'], allowedHere: !config.isProd || config.payments.allowMockInProduction },
      {
        name: 'razorpay', label: 'Razorpay', selected: setup.provider === 'razorpay', modes: ['test', 'live'],
        keyId: r.keyId ? `${r.keyId.slice(0, 9)}…${r.keyId.slice(-4)}` : null, keyKind: kind,
        keySecretSet: !!r.keySecret, webhookSecretSet: !!r.webhookSecret, webhookPath: '/api/webhooks/razorpay',
        webhookEvents: ['payment.captured', 'payment.failed', 'order.paid', 'refund.processed'],
      },
    ],
    counts: Object.fromEntries((await prisma.payment.groupBy({ by: ['status'], _count: true })).map((g) => [g.status, g._count])),
  });
});

/** Admins, mock payments only: refund a completed mock payment, to try the refund flow. (Kept; Refund does this too.) */
paymentsRouter.post('/:id/simulate-refund', async (req, res) => {
  if (!can(req.auth, 'payments.refund')) throw forbidden();
  res.json({ outcome: await simulateMockRefund(param(req, 'id')) });
});

/**
 * Admins: refund a completed payment (a proposal's or a ticket fee's) in full, through the provider it was made with.
 * For Razorpay this returns real money in live mode.
 */
paymentsRouter.post('/:id/refund', async (req, res) => {
  if (!can(req.auth, 'payments.refund')) throw forbidden();
  res.json(await refundPayment(actorOf(req.auth), param(req, 'id')));
});
