// Companies, their SocialSell installations and credentials, and monitoring of the shared webhook.
import { Router, type Request } from 'express';
import { z } from 'zod';
import { sendTest } from '../integration/worker.ts';
import { conflict, notFound } from '../lib/errors.ts';
import { pageFields, paged, paging, param, parse, required } from '../lib/http.ts';
import { isUniqueViolation, prisma, transaction, type Prisma } from '../lib/prisma.ts';
import { requirePermission } from '../middleware/auth.ts';
import { actorOf } from '../services/context.ts';
import { audit } from '../services/records.ts';
import { checkUrl } from './settings.ts';
import { issueCredential } from '../webhooks/credentials.ts';
import { failedWhere, isSuperseded, queueCatalogue, redeliverFailed, waitsForRetry } from '../webhooks/outbound.ts';
import { monitor } from '../webhooks/stats.ts';

const unique = async <T>(message: string, fn: () => Promise<T>) => { try { return await fn(); } catch (e) { if (isUniqueViolation(e)) throw conflict(message, 'DUPLICATE_NAME'); throw e; } };
const label = (i: { id: string; name: string; company: { name: string } }) => ({ id: i.id, name: `${i.company.name} · ${i.name}` });
const COMPANY_TAKEN = 'A company with this name already exists.';
const INSTALLATION_TAKEN = 'This company already has an installation with this name.';

export const companiesRouter = Router();
companiesRouter.use(requirePermission('settings.manage'));

companiesRouter.get('/', async (_req, res) => {
  res.json(await prisma.company.findMany({
    orderBy: { name: 'asc' },
    include: {
      _count: { select: { customers: true, tickets: true } },
      installations: { orderBy: { createdAt: 'asc' }, include: { credentials: { orderBy: { createdAt: 'desc' }, select: { id: true, keyId: true, expiresAt: true, revokedAt: true, lastUsedAt: true, createdAt: true, createdBy: { select: { name: true } } } } } },
    },
  }));
});

companiesRouter.post('/', async (req, res) => {
  const { name } = parse(z.object({ name: required(120, 'Company name') }), req.body);
  const c = await unique(COMPANY_TAKEN, () => transaction(async (tx) => {
    const x = await tx.company.create({ data: { name } });
    await audit(tx, actorOf(req.auth), 'company.create', 'Company', x);
    return x;
  }));
  res.status(201).json({ id: c.id });
});

companiesRouter.patch('/:id', async (req, res) => {
  const body = parse(z.object({ name: required(120, 'Company name'), isActive: z.boolean() }).partial(), req.body);
  await unique(COMPANY_TAKEN, () => transaction(async (tx) => {
    const before = await tx.company.findUniqueOrThrow({ where: { id: param(req, 'id') }, select: { isActive: true, installations: { select: { id: true } } } });
    const x = await tx.company.update({ where: { id: param(req, 'id') }, data: body });
    if (x.isActive && !before.isActive) await queueCatalogue(tx, before.installations.map((i) => i.id));
    await audit(tx, actorOf(req.auth), 'company.update', 'Company', x, body);
  }));
  res.json({ ok: true });
});

/** Where ticket updates go. Empty or null stops them; nothing that happens meanwhile is sent later. */
const outboundUrl = z.union([z.literal('').transform(() => null), z.null(), z.url('Enter a full address, such as https://shop.example.com/updates').max(500)]);

const rate = z.coerce.number().int('Use a whole number').min(1, 'Must be at least 1').max(60_000, 'Must be 60,000 or less');

/** Everything is checked before anything is saved: the key is shown only once, in the answer, so it must never be lost to a later error. */
companiesRouter.post('/:id/installations', async (req, res) => {
  const body = parse(z.object({ name: required(80, 'Name'), ratePerMinute: rate.optional(), outboundUrl: outboundUrl.optional() }), req.body);
  if (body.outboundUrl) checkUrl(body.outboundUrl, 'outboundUrl');
  const made = await unique(INSTALLATION_TAKEN, () => transaction(async (tx) => {
    const company = await tx.company.findUnique({ where: { id: param(req, 'id') } });
    if (!company) throw notFound('Company');
    const i = await tx.installation.create({ data: { ...body, companyId: company.id }, include: { company: true } });
    const c = await issueCredential(tx, i.id, req.auth.userId);
    if (i.outboundUrl) await queueCatalogue(tx, [i.id]);
    await audit(tx, actorOf(req.auth), 'installation.create', 'Installation', label(i), { keyId: c.keyId, ...(i.outboundUrl && { outboundUrl: i.outboundUrl }) });
    return { id: i.id, ...c };
  }));
  res.status(201).json(made); // the only time the key and secret are shown
});

export const installationsRouter = Router();
installationsRouter.use(requirePermission('settings.manage'));

installationsRouter.patch('/:id', async (req, res) => {
  const body = parse(z.object({ name: required(80, 'Name'), isActive: z.boolean(), ratePerMinute: rate, outboundUrl }).partial(), req.body);
  if (body.outboundUrl) checkUrl(body.outboundUrl, 'outboundUrl');
  await unique(INSTALLATION_TAKEN, () => transaction(async (tx) => {
    const before = await tx.installation.findUniqueOrThrow({ where: { id: param(req, 'id') }, select: { isActive: true, outboundUrl: true } });
    const i = await tx.installation.update({ where: { id: param(req, 'id') }, data: body, include: { company: true } });
    // It starts receiving updates, or receives them somewhere else: changes to the catalogue until now did not reach it.
    if (i.isActive && i.outboundUrl && (!before.isActive || i.outboundUrl !== before.outboundUrl)) await queueCatalogue(tx, [i.id]);
    await audit(tx, actorOf(req.auth), 'installation.update', 'Installation', label(i), body);
  }));
  res.json({ ok: true });
});

/** Sends a signed connection.test to the update URL now, and says what came back. */
installationsRouter.post('/:id/updates-test', async (req, res) => {
  if (!(await prisma.installation.findUnique({ where: { id: param(req, 'id') }, select: { id: true } }))) throw notFound('Installation');
  res.json(await sendTest(param(req, 'id')));
});

/** New credentials. The old ones stop now, or after `keepOldHours` so SocialSell can be switched over first. */
installationsRouter.post('/:id/credentials', async (req, res) => {
  const { keepOldHours } = parse(z.object({ keepOldHours: z.number().int().min(0).max(168).default(0) }), req.body);
  const made = await transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Installation" WHERE "id" = ${param(req, 'id')} FOR UPDATE`; // one regeneration at a time
    const i = await tx.installation.findUnique({ where: { id: param(req, 'id') }, include: { company: true } });
    if (!i) throw notFound('Installation');
    const now = new Date(), until = new Date(now.getTime() + keepOldHours * 3600_000);
    const live = { installationId: i.id, revokedAt: null };
    if (keepOldHours) await tx.installationCredential.updateMany({ where: { ...live, OR: [{ expiresAt: null }, { expiresAt: { gt: until } }] }, data: { expiresAt: until } });
    else await tx.installationCredential.updateMany({ where: live, data: { revokedAt: now } });
    const c = await issueCredential(tx, i.id, req.auth.userId);
    await audit(tx, actorOf(req.auth), 'credential.regenerate', 'Installation', label(i), { keyId: c.keyId, oldKeysStop: keepOldHours ? until.toISOString() : 'immediately' });
    return c;
  });
  res.status(201).json(made);
});

installationsRouter.post('/:id/credentials/:credentialId/revoke', async (req, res) => {
  await transaction(async (tx) => {
    const c = await tx.installationCredential.findFirst({ where: { id: param(req, 'credentialId'), installationId: param(req, 'id') }, include: { installation: { include: { company: true } } } });
    if (!c) throw notFound('Key');
    if (c.revokedAt) return;
    await tx.installationCredential.update({ where: { id: c.id }, data: { revokedAt: new Date() } });
    await audit(tx, actorOf(req.auth), 'credential.revoke', 'Installation', label(c.installation), { keyId: c.keyId });
  });
  res.json({ ok: true });
});

// ---------- Monitoring ----------
export const webhookMonitorRouter = Router();
webhookMonitorRouter.use(requirePermission('settings.manage'));

/** Refused or unanswered at least once, and tried again by itself. */
const RETRYING = { status: 'PENDING', attempts: { gt: 0 }, lastError: { not: null } } satisfies Prisma.WebhookDeliveryWhereInput;

webhookMonitorRouter.get('/', async (_req, res) => {
  const [m, installations, outbound, failed, retrying] = await Promise.all([
    monitor(),
    prisma.installation.findMany({ select: { id: true, name: true, company: { select: { name: true } } } }),
    prisma.webhookDelivery.groupBy({ by: ['status'], where: { installationId: { not: null } }, _count: true }),
    prisma.webhookDelivery.count({ where: { ...failedWhere, installationId: { not: null } } }),
    prisma.webhookDelivery.count({ where: { ...RETRYING, installationId: { not: null } } }),
  ]);
  const name = (id: string) => { const i = installations.find((x) => x.id === id); return i ? label(i).name : 'Unidentified'; };
  const count = (s: string) => outbound.find((x) => x.status === s)?._count ?? 0;
  res.json({ ...m, outbound: { pending: count('PENDING'), delivered: count('DELIVERED'), failed, retrying }, byInstallation: m.byInstallation.map((x) => ({ ...x, name: name(x.installationId) })).sort((a, b) => b.accepted + b.rejected - a.accepted - a.rejected) });
});

/** Payloads are left out: the screen is for delivery problems, not for reading customers' messages. */
webhookMonitorRouter.get('/events', async (req, res) => {
  const q = parse(z.object({ ...pageFields, status: z.enum(['PENDING', 'PROCESSING', 'DONE', 'FAILED']).optional() }), req.query);
  const where = q.status ? { status: q.status } : {};
  const [items, total] = await Promise.all([
    prisma.inboundEvent.findMany({ where, ...paging(q), orderBy: { seq: 'desc' }, select: { id: true, eventId: true, type: true, status: true, attempts: true, lastError: true, receivedAt: true, finishedAt: true, nextAttemptAt: true, installation: { select: { name: true, company: { select: { name: true } } } } } }),
    prisma.inboundEvent.count({ where }),
  ]);
  res.json(paged(items, total, q));
});

async function retry(req: Request, id?: string) {
  return transaction(async (tx) => {
    const r = await tx.inboundEvent.updateMany({ where: { status: 'FAILED', ...(id && { id }) }, data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date(), lastError: null, finishedAt: null } });
    if (r.count) await audit(tx, actorOf(req.auth), 'inbound_event.retry', 'Webhook', { id, name: `${r.count} event${r.count === 1 ? '' : 's'}` });
    return r.count;
  });
}
webhookMonitorRouter.post('/events/retry-failed', async (req, res) => { res.json({ count: await retry(req) }); });
webhookMonitorRouter.post('/events/:id/retry', async (req, res) => {
  if (!(await retry(req, param(req, 'id')))) throw notFound('Failed event');
  res.json({ ok: true });
});

// ---------- Updates sent to installations ----------
/**
 * Payloads are left out here too: event type, what it is about and the outcome are enough to find a delivery problem.
 * `superseded` marks a failed one that a newer copy replaced; it is not listed under FAILED. `confirmed`: SocialSell said it
 * saved the service, not only that it received the update.
 */
webhookMonitorRouter.get('/deliveries', async (req, res) => {
  const q = parse(z.object({ ...pageFields, status: z.enum(['PENDING', 'RETRYING', 'DELIVERED', 'FAILED']).optional() }), req.query);
  const where: Prisma.WebhookDeliveryWhereInput = { installationId: { not: null }, ...(q.status === 'FAILED' ? failedWhere : q.status === 'RETRYING' ? RETRYING : q.status && { status: q.status }) };
  const [items, total] = await Promise.all([
    prisma.webhookDelivery.findMany({
      where, ...paging(q), orderBy: [{ createdAt: 'desc' }, { event: { seq: 'desc' } }],
      select: {
        id: true, status: true, attempts: true, responseStatus: true, lastError: true, nextAttemptAt: true, deliveredAt: true, createdAt: true,
        event: { select: { id: true, type: true, serviceId: true, payload: true, ticket: { select: { id: true, number: true } }, proposal: { select: { number: true } } } },
        installation: { select: { name: true, company: { select: { name: true } } } },
      },
    }),
    prisma.webhookDelivery.count({ where }),
  ]);
  res.json(paged(items.map(({ event: { payload, serviceId, proposal, ...event }, ...d }) => {
    // Only a catalogue service's name is taken from the payload; it is about no customer.
    const service = serviceId ? (payload as { service?: { name?: string; basePrice?: unknown } }).service : undefined;
    return { ...d, event: { ...event, about: proposal?.number ?? event.ticket?.number ?? service?.name ?? null }, superseded: isSuperseded(d), confirmed: d.status === 'DELIVERED' && service?.basePrice !== undefined };
  }), total, q));
});

async function redeliver(req: Request, id?: string) {
  return transaction(async (tx) => {
    const count = await redeliverFailed(tx, id ? { id } : {});
    if (count) await audit(tx, actorOf(req.auth), 'outbound_delivery.retry', 'Webhook', { id, name: `${count} update${count === 1 ? '' : 's'}` });
    return count;
  });
}
webhookMonitorRouter.post('/deliveries/retry-failed', async (req, res) => { res.json({ count: await redeliver(req) }); });
/** Sends a failed update again, or tries a waiting one now instead of at its next retry. */
webhookMonitorRouter.post('/deliveries/:id/retry', async (req, res) => {
  const id = param(req, 'id');
  const d = await prisma.webhookDelivery.findFirst({ where: { id, installationId: { not: null } }, select: { status: true, lastError: true } });
  if (!d || d.status === 'DELIVERED' || (d.status === 'PENDING' && !d.lastError)) throw notFound('Failed delivery');
  if (isSuperseded(d)) throw conflict('A newer copy replaced this update, so it is not sent again.', 'DELIVERY_REPLACED');
  if (d.status === 'PENDING') await prisma.webhookDelivery.updateMany({ where: { id, ...waitsForRetry() }, data: { nextAttemptAt: new Date() } });
  else if (!(await redeliver(req, id))) throw conflict('This installation is switched off. It gets the whole catalogue when it is switched on again.', 'INSTALLATION_OFF');
  res.json({ ok: true });
});
