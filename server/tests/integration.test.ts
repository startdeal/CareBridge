import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { API_SCOPES, OUTBOUND_EVENTS } from '@sscc/shared';
import { sign } from '../src/lib/crypto.ts';
import { deliverPending } from '../src/integration/worker.ts';
import { app, Client, makeUser, prisma, reset, signIn } from './helpers.ts';

const BASE = '/api/integration/v1';
let admin: Client;
let creds: { key: string; signingSecret: string; prefix: string };
const call = (m: 'get' | 'post' | 'put', url: string, key = creds.key) => request(app)[m](BASE + url).set('Authorization', `Bearer ${key}`);
const ticket = (externalTicketId: string, over: object = {}) => ({ externalTicketId, customer: { externalId: 'C1' }, subject: 'From SocialSell', description: 'Help', priority: 'HIGH', ...over });

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  creds = (await admin.post('/settings/api-keys', { name: 'SocialSell', scopes: API_SCOPES })).body;
  for (const id of ['C1', 'C2']) expect((await call('put', `/customers/${id}`).send({ name: `Customer ${id}`, email: `${id}@x.test` })).status).toBe(201);
});

describe('API keys', () => {
  it('are required, hashed, scoped and revocable', async () => {
    expect((await request(app).get(`${BASE}/ping`)).status).toBe(401);
    expect((await call('get', '/ping', 'sscc_wrong')).status).toBe(401);
    expect((await call('get', '/ping')).status).toBe(200);
    expect(JSON.stringify(await prisma.apiKey.findMany())).not.toContain(creds.key);
    expect((await admin.get('/settings/api-keys')).text).not.toMatch(/keyHash|signingSecret/);
    const ro = (await admin.post('/settings/api-keys', { name: 'Read only', scopes: ['tickets:read'] })).body;
    expect((await call('post', '/tickets', ro.key).send(ticket('NOPE'))).body.error.code).toBe('MISSING_SCOPE');
    const row = await prisma.apiKey.findFirstOrThrow({ where: { name: 'Read only' } });
    await admin.post(`/settings/api-keys/${row.id}/revoke`);
    expect((await call('get', '/ping', ro.key)).status).toBe(401);
  });
  it('cannot be used for the admin API, nor a session for the integration API', async () => {
    expect((await request(app).get('/api/tickets').set('Authorization', `Bearer ${creds.key}`)).status).toBe(401);
    expect((await admin.get('/integration/v1/ping')).status).toBe(401);
  });
});

describe('customer sync', () => {
  it('creates then updates, ignoring late messages', async () => {
    const put = (b: object) => call('put', '/customers/S1').send({ name: 'Sync', email: 's1@x.test', ...b });
    expect((await put({ plan: 'Growth', updatedAt: '2026-05-02T00:00:00Z' })).status).toBe(201);
    expect((await put({ plan: 'Starter', updatedAt: '2026-05-01T00:00:00Z' })).body.ignored).toBe('stale');
    expect((await put({ plan: 'Business', updatedAt: '2026-05-03T00:00:00Z' })).body.plan).toBe('Business');
    expect(await prisma.customer.count({ where: { socialSellAccountId: 'S1' } })).toBe(1);
  });
  it('survives simultaneous first syncs', async () => {
    const rs = await Promise.all([1, 2, 3].map(() => call('put', '/customers/RACE').send({ name: 'Race', email: 'race@x.test' })));
    expect(rs.every((r) => r.status < 300), rs.map((r) => r.text).join()).toBe(true);
    expect(await prisma.customer.count({ where: { socialSellAccountId: 'RACE' } })).toBe(1);
  });
  it('links a hand-added customer only when the email is verified', async () => {
    const { id } = (await admin.post('/customers', { name: 'Manual', email: 'manual@x.test' })).body;
    await call('put', '/customers/M1').send({ name: 'Impostor', email: 'manual@x.test' });
    expect((await prisma.customer.findUniqueOrThrow({ where: { id } })).socialSellAccountId).toBeNull();
    await call('put', '/customers/M2').send({ name: 'Manual', email: 'manual@x.test', emailVerified: true });
    expect((await prisma.customer.findUniqueOrThrow({ where: { id } })).socialSellAccountId).toBe('M2');
  });
  it('imports in bulk and reports each result', async () => {
    const r = await call('post', '/customers/bulk').send({ customers: [{ externalId: 'B1', name: 'B1', email: 'b1@x.test' }, { externalId: 'B2', name: 'B2', email: 'bad' }] });
    expect(r.body.results.map((x: { ok: boolean }) => x.ok)).toEqual([true, false]);
  });
});

describe('tickets from SocialSell', () => {
  it('appear in the Control Center and notify the team', async () => {
    const r = await call('post', '/tickets').send(ticket('EXT-1', { priority: 'URGENT' }));
    expect(r.status, r.text).toBe(201);
    const t = (await admin.get(`/tickets/${r.body.ticketNumber}`)).body;
    expect([t.priority, t.status, t.source, t.externalRef, t.customer.socialSellAccountId]).toEqual(['URGENT', 'NEW', 'SOCIALSELL', 'EXT-1', 'C1']);
    expect((await admin.get('/notifications')).body.items[0].type).toBe('TICKET_URGENT');
  });
  it('are never duplicated', async () => {
    const rs = await Promise.all([1, 2, 3].map(() => call('post', '/tickets').send(ticket('EXT-DUP'))));
    expect(new Set(rs.map((r) => r.body.ticketNumber)).size).toBe(1);
    expect(await prisma.ticket.count({ where: { externalRef: 'EXT-DUP' } })).toBe(1);
    expect((await call('post', '/tickets').send(ticket('EXT-DUP', { customer: { externalId: 'C2' } }))).status).toBe(409);
  });
  it('honour Idempotency-Key', async () => {
    const send = (b: object) => call('post', '/tickets').set('Idempotency-Key', 'k1').send(b);
    const a = await send(ticket('EXT-IDEM')), b = await send(ticket('EXT-IDEM'));
    expect([a.status, b.status, b.headers['idempotent-replayed']]).toEqual([201, 201, 'true']);
    expect(b.body).toEqual(a.body);
    expect((await send(ticket('EXT-OTHER'))).status).toBe(422);
  });
  it('validate input and unknown customers', async () => {
    expect((await call('post', '/tickets').send({})).status).toBe(400);
    expect((await call('post', '/tickets').send(ticket('E', { priority: 'SUPER' }))).status).toBe(400);
    expect((await call('post', '/tickets').send(ticket('E', { customer: { externalId: 'GHOST' } }))).body.error.code).toBe('CUSTOMER_NOT_FOUND');
    expect((await call('post', '/tickets').send(ticket('E', { customer: { externalId: 'NEWBIE', name: 'New', email: 'new@x.test' } }))).status).toBe(201);
  });
  it('can only be reached through the customer who owns them', async () => {
    await call('post', '/tickets').send(ticket('OWN-1'));
    expect((await call('get', '/customers/C1/tickets/OWN-1')).status).toBe(200);
    expect((await call('get', '/customers/C2/tickets/OWN-1')).status).toBe(404);
    expect((await call('post', '/customers/C2/tickets/OWN-1/replies').send({ body: 'x' })).status).toBe(404);
    expect((await call('post', '/customers/C2/tickets/OWN-1/status').send({ action: 'close' })).status).toBe(404);
  });
  it('accept replies once, and let the customer close and reopen', async () => {
    await call('post', '/tickets').send(ticket('CONV-1'));
    const reply = () => call('post', '/customers/C1/tickets/CONV-1/replies').send({ body: 'More info', externalReplyId: 'R1' });
    expect([(await reply()).status, (await reply()).status]).toEqual([201, 200]);
    expect((await call('post', '/customers/C1/tickets/CONV-1/status').send({ action: 'close' })).body.status).toBe('CLOSED');
    expect((await call('post', '/customers/C1/tickets/CONV-1/status').send({ action: 'reopen' })).body.status).toBe('UNDER_REVIEW');
    expect((await call('get', '/customers/C1/tickets/CONV-1')).body.replies.length).toBe(1);
  });
});

describe('privacy', () => {
  it('never exposes internal notes, private files, staff emails or draft proposals', async () => {
    const { ticketNumber: n } = (await call('post', '/tickets').send(ticket('PRIV-1'))).body;
    const id = (await admin.get(`/tickets/${n}`)).body.customer.id;
    await admin.upload(`/tickets/${n}/notes`).field('body', 'SECRET-NOTE').attach('files', Buffer.from('SECRET'), 'secret-file.txt');
    await admin.post(`/customers/${id}/notes`, { body: 'SECRET-CUSTOMER' });
    await admin.patch(`/customers/${id}`, { notes: 'SECRET-FIELD' });
    await admin.post(`/tickets/${n}/replies`, { body: 'Public answer' });
    await admin.post('/proposals', { customerId: id, title: 'SECRET-DRAFT' });
    const p = (await admin.post('/proposals', { customerId: id, title: 'Offer', estimatedPrice: 100, internalNotes: 'SECRET-MARGIN' })).body;
    await admin.put(`/proposals/${p.id}/status`, { status: 'SENT' });
    const all = await Promise.all(['/customers/C1', '/customers/C1/tickets', `/customers/C1/tickets/${n}`, '/customers/C1/proposals', '/events?limit=200'].map((u) => call('get', u)));
    const text = all.map((r) => { expect(r.status).toBe(200); return r.text; }).join('\n');
    expect(text).toContain('Public answer');
    expect(text).toContain('Offer');
    expect(text).not.toMatch(/secret/i);
    expect(text).not.toContain('@test.local');
    const file = await prisma.attachment.findFirstOrThrow({ where: { fileName: 'secret-file.txt' } });
    expect((await call('get', `/customers/C1/tickets/${n}/attachments/${file.id}`)).status).toBe(404);
  });
});

describe('proposals through SocialSell', () => {
  it('can be accepted once by their own customer', async () => {
    const c = await prisma.customer.findUniqueOrThrow({ where: { socialSellAccountId: 'C1' } });
    const p = (await admin.post('/proposals', { customerId: c.id, title: 'Chatbot', estimatedPrice: 100 })).body;
    const decide = (who: string, decision: string) => call('post', `/customers/${who}/proposals/${p.number}/decision`).send({ decision });
    expect((await decide('C1', 'accepted')).status).toBe(404); // still a draft
    await admin.put(`/proposals/${p.id}/status`, { status: 'SENT' });
    expect((await decide('C2', 'accepted')).status).toBe(404);
    expect((await decide('C1', 'accepted')).body.status).toBe('ACCEPTED');
    expect((await decide('C1', 'rejected')).status).toBe(409);
    expect((await admin.get('/notifications')).body.items[0].type).toBe('PROPOSAL_ACCEPTED');
  });
});

describe('signed inbound webhook', () => {
  const send = (body: object, o: { secret?: string; ts?: string; raw?: string } = {}) => {
    const raw = JSON.stringify(body), ts = o.ts ?? String(Math.floor(Date.now() / 1000));
    return request(app).post(`${BASE}/webhooks/socialsell`).set({ 'content-type': 'application/json', 'x-sscc-key': creds.prefix, 'x-sscc-timestamp': ts, 'x-sscc-signature': sign(o.secret ?? creds.signingSecret, ts, raw) }).send(o.raw ?? raw);
  };
  it('processes each event exactly once', async () => {
    const e = { id: 'evt-1', type: 'ticket.created', data: ticket('HOOK-1') };
    const a = await send(e), b = await send(e);
    expect([a.status, b.status, b.headers['idempotent-replayed']]).toEqual([201, 201, 'true']);
    expect((await send({ id: 'evt-2', type: 'ticket.reply_added', data: { customerExternalId: 'C1', ticketRef: 'HOOK-1', body: 'hi' } })).status).toBe(201);
    expect((await send({ id: 'evt-3', type: 'customer.upserted', data: { externalId: 'H1', name: 'Hook', email: 'h@x.test' } })).status).toBe(201);
    expect((await send({ id: 'evt-4', type: 'toString', data: {} })).status).toBe(422);
  });
  it('rejects forged, altered and replayed-late messages', async () => {
    const e = { id: 'evt-x', type: 'ticket.created', data: ticket('HOOK-X') };
    expect((await send(e, { secret: 'wrong' })).status).toBe(401);
    expect((await send(e, { raw: JSON.stringify({ ...e, id: 'changed' }) })).status).toBe(401);
    expect((await send(e, { ts: String(Math.floor(Date.now() / 1000) - 3600) })).status).toBe(401);
    expect(await prisma.ticket.count({ where: { externalRef: 'HOOK-X' } })).toBe(0);
  });
});

describe('outbound webhooks', () => {
  it('deliver signed events, and retry failures', async () => {
    const got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
    let answer = 500;
    const receiver = http.createServer((req, res) => { let body = ''; req.on('data', (d) => { body += d; }).on('end', () => { got.push({ headers: req.headers, body }); res.writeHead(answer).end(); }); });
    await new Promise<void>((ok) => receiver.listen(0, '127.0.0.1', ok));
    const { secret } = (await admin.post('/settings/webhooks', { name: 'Test', url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`, events: OUTBOUND_EVENTS })).body;
    expect((await admin.get('/settings/webhooks')).text).not.toContain('secretEnc');
    const t = (await call('post', '/tickets').send(ticket('OUT-1'))).body;
    await admin.put(`/tickets/${t.ticketNumber}/status`, { status: 'IN_PROGRESS' });
    expect(await deliverPending()).toBe(2);
    expect(await prisma.webhookDelivery.count({ where: { status: 'PENDING', attempts: 1, responseStatus: 500 } })).toBe(2);
    expect(await deliverPending()).toBe(0); // backing off
    answer = 204;
    got.length = 0;
    for (const d of await prisma.webhookDelivery.findMany()) await admin.post(`/settings/webhook-deliveries/${d.id}/retry`);
    expect(await deliverPending()).toBe(2);
    expect(await prisma.webhookDelivery.count({ where: { status: 'DELIVERED' } })).toBe(2);
    for (const g of got) expect(g.headers['x-sscc-signature']).toBe(sign(secret, String(g.headers['x-sscc-timestamp']), g.body));
    const changed = got.map((g) => JSON.parse(g.body)).find((b) => b.type === 'ticket.status_changed');
    expect([changed.data.previousStatus, changed.data.ticket.status, changed.data.ticket.externalTicketId]).toEqual(['NEW', 'IN_PROGRESS', 'OUT-1']);
    await new Promise((ok) => receiver.close(ok));
  });
  it('offer the same events for polling', async () => {
    const first = (await call('get', '/events?limit=3')).body;
    expect(first.items.length).toBe(3);
    const next = (await call('get', `/events?limit=200&after=${first.next}`)).body;
    expect(next.items.map((e: { id: string }) => e.id)).not.toContain(first.items[0].id);
    expect((await call('get', '/events?customerExternalId=C2&limit=200')).text).not.toContain('"customerExternalId":"C1"');
  });
});
