// Integration API for SocialSell, mounted at /api/integration/v1. See docs/INTEGRATION.md.
import express, { Router, type Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import type { ApiScope } from '@sscc/shared';
import { config } from '../config.ts';
import { AppError, badRequest, notFound } from '../lib/errors.ts';
import { pageFields, paged, paging, param, parse } from '../lib/http.ts';
import { prisma } from '../lib/prisma.ts';
import { receiveFiles, sendFile, withFiles, discardFiles } from '../lib/uploads.ts';
import { bearer, needScope, scope, signed } from './auth.ts';
import { idempotent, type Result } from './idempotency.ts';
import * as ops from './operations.ts';
import { publicAttachment, publicCustomer, publicReply, publicTicket, publicTicketSelect } from './serializers.ts';

export const integrationRouter = Router();
const limited = (limit: number, key: (req: Request) => string) => rateLimit({ windowMs: 60_000, limit, keyGenerator: key, standardHeaders: true, legacyHeaders: false, skip: () => config.isTest, handler: () => { throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Slow down and retry.'); } });

integrationRouter.use(limited(600, (req) => ipKeyGenerator(req.ip ?? '')));
integrationRouter.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { (req as Request).rawBody = buf; } }));

const idemKey = (req: Request) => req.get('idempotency-key') ?? undefined;
const ext = (req: Request) => parse(ops.externalId, param(req, 'externalId'));

// ---------- Signed inbound webhook: one endpoint for every event ----------
type Handler = { scope: ApiScope; run: (req: Request, data: unknown) => Promise<Result> };
const on = <S extends z.ZodType>(s: ApiScope, schema: S, run: (req: Request, data: z.output<S>) => Promise<Result>): Handler => ({ scope: s, run: (req, data) => run(req, parse(schema, data)) });
const onTicket = { customerExternalId: ops.externalId, ticketRef: ops.externalId };
const onProposal = z.object({ customerExternalId: ops.externalId, proposalNumber: ops.externalId });
const events: Record<string, Handler> = {
  'customer.upserted': on('customers:write', ops.customerInput.extend({ externalId: ops.externalId }), (req, { externalId, ...d }) => ops.syncCustomer(req.client, externalId, d)),
  'ticket.created': on('tickets:write', ops.ticketInput, (req, d) => ops.submitTicket(req.client, d)),
  'ticket.reply_added': on('tickets:write', ops.replyInput.extend(onTicket), (_r, d) => ops.customerReply(d.customerExternalId, d.ticketRef, d)),
  'ticket.closed': on('tickets:write', z.object(onTicket), (_r, d) => ops.ticketAction(d.customerExternalId, d.ticketRef, 'close')),
  'ticket.reopened': on('tickets:write', z.object(onTicket), (_r, d) => ops.ticketAction(d.customerExternalId, d.ticketRef, 'reopen')),
  'proposal.accepted': on('proposals:write', onProposal, (_r, d) => ops.decideProposal(d.customerExternalId, d.proposalNumber, 'accepted')),
  'proposal.rejected': on('proposals:write', onProposal, (_r, d) => ops.decideProposal(d.customerExternalId, d.proposalNumber, 'rejected')),
};
integrationRouter.post('/webhooks/socialsell', signed, async (req, res) => {
  const e = parse(z.object({ id: z.string().min(1).max(150), type: z.string().max(60), data: z.record(z.string(), z.unknown()) }), req.body);
  const h = Object.hasOwn(events, e.type) ? events[e.type] : undefined;
  if (!h) throw new AppError(422, 'UNKNOWN_EVENT', `Unknown event type "${e.type}".`);
  needScope(req, h.scope);
  await idempotent(req, res, `webhook:${e.id}`, () => h.run(req, e.data));
});

// ---------- REST API ----------
integrationRouter.use(bearer);
integrationRouter.use(limited(300, (req) => req.client.id));

integrationRouter.get('/ping', (req, res) => { res.json({ ok: true, client: req.client.name, scopes: [...req.client.scopes] }); });

// Customers
integrationRouter.post('/customers/bulk', scope('customers:write'), async (req, res) => {
  const { customers } = parse(z.object({ customers: z.array(z.record(z.string(), z.unknown())).min(1).max(500) }), req.body);
  const results = [];
  for (const raw of customers) {
    const r = ops.customerInput.extend({ externalId: ops.externalId }).safeParse(raw);
    if (!r.success) { results.push({ externalId: raw.externalId ?? null, ok: false, error: r.error.issues[0]?.message }); continue; }
    const { externalId, ...data } = r.data;
    try { const x = await ops.syncCustomer(req.client, externalId, data); results.push({ externalId, ok: true, created: x.status === 201 }); } catch (e) { if (!(e instanceof AppError)) console.error('bulk customer sync', e); results.push({ externalId, ok: false, error: e instanceof AppError ? e.message : 'Could not be saved' }); }
  }
  res.json({ results });
});
integrationRouter.put('/customers/:externalId', scope('customers:write'), async (req, res) => {
  const r = await ops.syncCustomer(req.client, ext(req), parse(ops.customerInput, req.body));
  res.status(r.status).json(r.body);
});
integrationRouter.get('/customers/:externalId', scope('customers:read'), async (req, res) => { res.json(publicCustomer(await ops.findCustomer(ext(req)))); });

// Tickets
integrationRouter.post('/tickets', scope('tickets:write'), async (req, res) => {
  const input = parse(ops.ticketInput, req.body);
  await idempotent(req, res, idemKey(req), () => ops.submitTicket(req.client, input));
});
integrationRouter.get('/customers/:externalId/tickets', scope('tickets:read'), async (req, res) => {
  const q = parse(z.object(pageFields), req.query);
  const c = await ops.findCustomer(ext(req));
  const where = { customerId: c.id };
  const [l, total] = await Promise.all([prisma.ticket.findMany({ where, ...paging(q), orderBy: { createdAt: 'desc' }, select: publicTicketSelect }), prisma.ticket.count({ where })]);
  res.json(paged(l.map(publicTicket), total, q));
});
integrationRouter.get('/customers/:externalId/tickets/:ref', scope('tickets:read'), async (req, res) => {
  const t = await ops.findTicket(ext(req), param(req, 'ref'));
  const [replies, attachments] = await Promise.all([
    prisma.ticketReply.findMany({ where: { ticketId: t.id }, orderBy: { createdAt: 'asc' }, include: { attachments: { where: { noteId: null } } } }),
    prisma.attachment.findMany({ where: { ticketId: t.id, noteId: null, replyId: null }, orderBy: { createdAt: 'asc' } }),
  ]);
  res.json({ ...publicTicket(t), attachments: attachments.map(publicAttachment), replies: replies.map(publicReply) });
});
integrationRouter.post('/customers/:externalId/tickets/:ref/replies', scope('tickets:write'), receiveFiles, (req, res) => withFiles(req, async (files) => {
  const input = parse(ops.replyInput, req.body);
  // The idempotency hash covers JSON bodies only, so replies with files rely on externalReplyId.
  if (files.length && !input.externalReplyId) throw badRequest('externalReplyId is required when attaching files.');
  await idempotent(req, res, files.length ? undefined : idemKey(req), async () => {
    const r = await ops.customerReply(ext(req), param(req, 'ref'), input, files);
    if (!r.created) await discardFiles(req);
    return r;
  });
}));
integrationRouter.post('/customers/:externalId/tickets/:ref/status', scope('tickets:write'), async (req, res) => {
  const r = await ops.ticketAction(ext(req), param(req, 'ref'), parse(ops.actionInput, req.body).action);
  res.status(r.status).json(r.body);
});
integrationRouter.get('/customers/:externalId/tickets/:ref/attachments/:fileId', scope('tickets:read'), async (req, res) => {
  const t = await ops.findTicket(ext(req), param(req, 'ref'));
  const f = await prisma.attachment.findFirst({ where: { id: param(req, 'fileId'), ticketId: t.id, noteId: null } });
  if (!f) throw notFound('File');
  await sendFile(res, f);
});

// Proposals
integrationRouter.get('/customers/:externalId/proposals', scope('proposals:read'), async (req, res) => { res.json({ items: await ops.listProposals(ext(req)) }); });
integrationRouter.post('/customers/:externalId/proposals/:number/decision', scope('proposals:write'), async (req, res) => {
  const r = await ops.decideProposal(ext(req), param(req, 'number'), parse(ops.decisionInput, req.body).decision);
  res.status(r.status).json(r.body);
});

// Event feed: the same events webhooks deliver, for polling or catching up after downtime.
integrationRouter.get('/events', scope('events:read'), async (req, res) => {
  const q = parse(z.object({ after: z.string().regex(/^\d{1,18}$/).default('0'), limit: z.coerce.number().int().min(1).max(200).default(100), customerExternalId: ops.externalId.optional() }), req.query);
  const l = await prisma.outboundEvent.findMany({
    // A short delay keeps events from transactions that are still committing from being skipped.
    where: { seq: { gt: BigInt(q.after) }, createdAt: { lt: new Date(Date.now() - (config.isTest ? 0 : 5000)) }, customer: { companyId: null, ...(q.customerExternalId && { socialSellAccountId: q.customerExternalId }) } },
    orderBy: { seq: 'asc' }, take: q.limit,
  });
  res.json({ items: l.map((e) => ({ id: e.id, sequence: String(e.seq), type: e.type, createdAt: e.createdAt, data: e.payload })), next: l.length ? String(l.at(-1)!.seq) : q.after });
});

integrationRouter.use(() => { throw new AppError(404, 'NOT_FOUND', 'Unknown endpoint.'); });
