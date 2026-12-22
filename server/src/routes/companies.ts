// Companies, their SocialSell installations and credentials, and monitoring of the shared webhook.
import { Router, type Request } from 'express';
import { z } from 'zod';
import { sendTest } from '../integration/worker.ts';
import { conflict, notFound } from '../lib/errors.ts';
import { pageFields, paged, paging, param, parse, required } from '../lib/http.ts';
import { isUniqueViolation, prisma, transaction } from '../lib/prisma.ts';
import { requirePermission } from '../middleware/auth.ts';
import { actorOf } from '../services/context.ts';
import { audit } from '../services/records.ts';
import { checkUrl } from './settings.ts';
import { issueCredential } from '../webhooks/credentials.ts';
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
    const x = await tx.company.update({ where: { id: param(req, 'id') }, data: body });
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
    const i = await tx.installation.update({ where: { id: param(req, 'id') }, data: body, include: { company: true } });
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

webhookMonitorRouter.get('/', async (_req, res) => {
  const [m, installations, outbound] = await Promise.all([
    monitor(),
    prisma.installation.findMany({ select: { id: true, name: true, company: { select: { name: true } } } }),
    prisma.webhookDelivery.groupBy({ by: ['status'], where: { installationId: { not: null } }, _count: true }),
  ]);
  const name = (id: string) => { const i = installations.find((x) => x.id === id); return i ? label(i).name : 'Unidentified'; };
  const count = (s: string) => outbound.find((x) => x.status === s)?._count ?? 0;
  res.json({ ...m, outbound: { pending: count('PENDING'), delivered: count('DELIVERED'), failed: count('FAILED') }, byInstallation: m.byInstallation.map((x) => ({ ...x, name: name(x.installationId) })).sort((a, b) => b.accepted + b.rejected - a.accepted - a.rejected) });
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
/** Payloads are left out here too: event type, ticket and outcome are enough to find a delivery problem. */
webhookMonitorRouter.get('/deliveries', async (req, res) => {
  const q = parse(z.object({ ...pageFields, status: z.enum(['PENDING', 'DELIVERED', 'FAILED']).optional() }), req.query);
  const where = { installationId: { not: null }, ...(q.status && { status: q.status }) };
  const [items, total] = await Promise.all([
    prisma.webhookDelivery.findMany({
      where, ...paging(q), orderBy: [{ createdAt: 'desc' }, { event: { seq: 'desc' } }],
      select: {
        id: true, status: true, attempts: true, responseStatus: true, lastError: true, nextAttemptAt: true, deliveredAt: true, createdAt: true,
        event: { select: { id: true, type: true, ticket: { select: { id: true, number: true } } } },
        installation: { select: { name: true, company: { select: { name: true } } } },
      },
    }),
    prisma.webhookDelivery.count({ where }),
  ]);
  res.json(paged(items, total, q));
});

async function redeliver(req: Request, id?: string) {
  return transaction(async (tx) => {
    const r = await tx.webhookDelivery.updateMany({ where: { status: 'FAILED', installationId: { not: null }, ...(id && { id }) }, data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date(), lastError: null } });
    if (r.count) await audit(tx, actorOf(req.auth), 'outbound_delivery.retry', 'Webhook', { id, name: `${r.count} update${r.count === 1 ? '' : 's'}` });
    return r.count;
  });
}
webhookMonitorRouter.post('/deliveries/retry-failed', async (req, res) => { res.json({ count: await redeliver(req) }); });
webhookMonitorRouter.post('/deliveries/:id/retry', async (req, res) => {
  if (!(await redeliver(req, param(req, 'id')))) throw notFound('Failed delivery');
  res.json({ ok: true });
});
