import { Router } from 'express';
import { z } from 'zod';
import { API_SCOPES, OUTBOUND_EVENTS, PRIORITIES, PRIORITY_LABEL, SLA_LIMITS, type Priority } from '@sscc/shared';
import { config } from '../config.ts';
import { encrypt, randomToken, sha256 } from '../lib/crypto.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import { currencyField, idField, param, parse, required, text } from '../lib/http.ts';
import { prisma, transaction } from '../lib/prisma.ts';
import { requirePermission } from '../middleware/auth.ts';
import { actorOf } from '../services/context.ts';
import { audit } from '../services/records.ts';
import { getSettings } from '../services/settings.ts';
import { isBlockedLiteral } from '../integration/worker.ts';

export const settingsRouter = Router();
settingsRouter.use(requirePermission('settings.manage'));

settingsRouter.get('/', async (_req, res) => { res.json(await getSettings()); });

const list = z.array(z.string().trim().max(80, 'Use 80 characters or fewer')).max(50, 'Use 50 lines or fewer').transform((l) => [...new Set(l.filter(Boolean))]);
settingsRouter.put('/', async (req, res) => {
  const body = parse(z.object({ companyName: z.string().trim().min(1, 'Company name is required').max(80, 'Use 80 characters or fewer'), currency: currencyField, plans: list, modules: list }).partial(), req.body);
  await transaction(async (tx) => {
    for (const [key, value] of Object.entries(body)) await tx.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
    await audit(tx, actorOf(req.auth), 'settings.update', 'Settings', { name: Object.keys(body).join(', ') }, body);
  });
  res.json(await getSettings());
});

/**
 * Ticket deadlines: hours to resolve a ticket for each priority, and how long before its deadline a ticket counts as
 * due soon. When tracking started (startedAt) is set once and never changed here. Deadlines are worked out from these
 * values whenever they are needed, so a change applies to every ticket, past ones included.
 */
const slaHours = (max: number) => z.number({ error: 'Enter a whole number of hours' }).int('Use whole hours').min(1, 'Use at least 1 hour').max(max, `Use ${max} hours or fewer`);
const slaBody = z.object({
  targets: z.object(Object.fromEntries(PRIORITIES.map((p) => [p, slaHours(SLA_LIMITS.maxTargetHours)])) as Record<Priority, ReturnType<typeof slaHours>>).strict(),
  dueSoonHours: slaHours(SLA_LIMITS.maxDueSoonHours),
}).strict();
settingsRouter.put('/sla', async (req, res) => {
  const body = parse(slaBody, req.body);
  await transaction(async (tx) => {
    const was = (await getSettings(tx)).sla;
    await tx.setting.update({ where: { key: 'sla' }, data: { value: { ...was, ...body } } });
    const changed = Object.fromEntries([
      ...PRIORITIES.filter((p) => was.targets[p] !== body.targets[p]).map((p) => [`${PRIORITY_LABEL[p]} target (hours)`, { from: was.targets[p], to: body.targets[p] }]),
      ...(was.dueSoonHours !== body.dueSoonHours ? [['Due soon (hours before)', { from: was.dueSoonHours, to: body.dueSoonHours }]] : []),
    ]);
    await audit(tx, actorOf(req.auth), 'settings.update', 'Settings', { name: 'Ticket deadlines' }, changed);
  });
  res.json(await getSettings());
});

// ---------- The older integration (docs/INTEGRATION.md): API only, no screen. Companies and installations replaced it. ----------
// API keys (SocialSell → Control Center)
/** The last day a key works, in UTC. Not a day that is already over. */
const expiryDay = z.iso.date('Enter a date').refine((d) => new Date(`${d}T23:59:59Z`) > new Date(), 'Choose today or a later date');
settingsRouter.get('/api-keys', async (_req, res) => {
  res.json(await prisma.apiKey.findMany({ orderBy: { createdAt: 'desc' }, select: { id: true, name: true, prefix: true, scopes: true, expiresAt: true, revokedAt: true, lastUsedAt: true, createdAt: true, createdBy: { select: { name: true } } } }));
});
settingsRouter.post('/api-keys', async (req, res) => {
  const body = parse(z.object({ name: required(80, 'Name'), scopes: z.array(z.enum(API_SCOPES)).min(1, 'Choose at least one scope'), expiresAt: expiryDay.nullish() }), req.body);
  const prefix = `sscc_${randomToken(6).replace(/[^a-zA-Z0-9]/g, 'x')}`;
  const key = `${prefix}.${randomToken(32)}`;
  const signingSecret = `sig_${randomToken(32)}`;
  await transaction(async (tx) => {
    const k = await tx.apiKey.create({ data: { name: body.name, scopes: [...new Set(body.scopes)], prefix, keyHash: sha256(key), signingSecretEnc: encrypt(signingSecret), createdById: req.auth.userId, expiresAt: body.expiresAt ? new Date(`${body.expiresAt}T23:59:59Z`) : null } });
    await audit(tx, actorOf(req.auth), 'api_key.create', 'ApiKey', k, { scopes: body.scopes });
  });
  res.status(201).json({ key, signingSecret, prefix }); // the only time either secret is shown
});
settingsRouter.post('/api-keys/:id/revoke', async (req, res) => {
  await transaction(async (tx) => {
    const k = await tx.apiKey.update({ where: { id: param(req, 'id') }, data: { revokedAt: new Date() } });
    await audit(tx, actorOf(req.auth), 'api_key.revoke', 'ApiKey', k);
  });
  res.json({ ok: true });
});

// Webhooks (Control Center → SocialSell)
const webhook = z.object({ name: required(80, 'Name'), url: z.url('Enter a full URL').max(500), events: z.array(z.enum(OUTBOUND_EVENTS)).min(1, 'Choose at least one event'), isActive: z.boolean().default(true) });
/** `field` names the form field the message belongs to. */
export function checkUrl(url: string, field = 'url') {
  const refuse = (m: string) => badRequest(m, { [field]: m });
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && config.allowPrivateWebhooks)) throw refuse('The address must start with https://');
  if (u.username || u.password) throw refuse('Do not put a user name or password in the address');
  if (isBlockedLiteral(u.hostname)) throw refuse('This address is on a private or local network. Use the public address of the receiver.');
}
settingsRouter.get('/webhooks', async (_req, res) => { res.json(await prisma.webhookEndpoint.findMany({ orderBy: { createdAt: 'asc' }, omit: { secretEnc: true } })); });
settingsRouter.post('/webhooks', async (req, res) => {
  const body = parse(webhook, req.body);
  checkUrl(body.url);
  const secret = `whsec_${randomToken(32)}`;
  await transaction(async (tx) => {
    const w = await tx.webhookEndpoint.create({ data: { ...body, secretEnc: encrypt(secret) } });
    await audit(tx, actorOf(req.auth), 'webhook.create', 'Webhook', w, { url: body.url, events: body.events });
  });
  res.status(201).json({ secret });
});
settingsRouter.patch('/webhooks/:id', async (req, res) => {
  const body = parse(webhook.partial().extend({ isActive: z.boolean().optional() }), req.body);
  if (body.url) checkUrl(body.url);
  await transaction(async (tx) => {
    const w = await tx.webhookEndpoint.update({ where: { id: param(req, 'id') }, data: body });
    await audit(tx, actorOf(req.auth), 'webhook.update', 'Webhook', w, body);
  });
  res.json({ ok: true });
});
settingsRouter.delete('/webhooks/:id', async (req, res) => {
  await transaction(async (tx) => {
    const w = await tx.webhookEndpoint.delete({ where: { id: param(req, 'id') } });
    await audit(tx, actorOf(req.auth), 'webhook.delete', 'Webhook', { id: w.id, name: w.name });
  });
  res.json({ ok: true });
});
settingsRouter.get('/webhook-deliveries', async (req, res) => {
  const q = parse(z.object({ endpointId: idField.optional() }), req.query);
  res.json(await prisma.webhookDelivery.findMany({ where: { endpointId: q.endpointId ?? { not: null } }, orderBy: { createdAt: 'desc' }, take: 50, include: { event: { select: { type: true } }, endpoint: { select: { name: true } } } }));
});
settingsRouter.post('/webhook-deliveries/:id/retry', async (req, res) => {
  // Deliveries to company installations are retried from Webhook activity instead.
  const r = await prisma.webhookDelivery.updateMany({ where: { id: param(req, 'id'), endpointId: { not: null } }, data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date(), lastError: null } });
  if (!r.count) throw notFound('Delivery');
  res.json({ ok: true });
});
