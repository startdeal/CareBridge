import { gzipSync } from 'node:zlib';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { API_SCOPES, OUTBOUND_EVENTS } from '@sscc/shared';
import { sha256, sign } from '../src/lib/crypto.ts';
import { redact } from '../src/webhooks/events.ts';
import { backoffSeconds, giveUpOnLost, MAX_ATTEMPTS, processDue } from '../src/webhooks/queue.ts';
import { flushStats } from '../src/webhooks/stats.ts';
import { app, Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

const URL = '/api/webhooks/socialsell';
interface Creds { id: string; keyId: string; key: string; signingSecret: string }
interface Sent { status: string; eventId: string; duplicate: boolean }
let admin: Client, manager: Client;
let acme: Creds, globex: Creds;
const companies: Record<string, string> = {};
const nowTs = () => String(Math.floor(Date.now() / 1000));

async function connect(company: string, installation = 'Main', extra: object = {}): Promise<Creds> {
  companies[company] ??= (await admin.post('/companies', { name: company })).body.id;
  const r = await admin.post(`/companies/${companies[company]}/installations`, { name: installation, ratePerMinute: 6000, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.body;
}
function send(c: Pick<Creds, 'key' | 'signingSecret'>, body: unknown, o: { ts?: string; raw?: string; headers?: Record<string, string> } = {}) {
  const raw = o.raw ?? JSON.stringify(body), ts = o.ts ?? nowTs();
  return request(app).post(URL).set({ 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(c.signingSecret, ts, JSON.stringify(body)), ...o.headers }).send(raw);
}
let n = 0;
const eventId = () => `evt-test-${++n}`;
const ticket = (ticketId: string, over: object = {}, id = eventId()) => ({ id, type: 'ticket.created', data: { ticketId, requester: { id: 'user-1', name: 'Sam', email: 'sam@shop.test' }, subject: `Subject ${ticketId}`, description: 'Please help', ...over } });
const reply = (ticketId: string, replyId: string, over: object = {}) => ({ id: eventId(), type: 'ticket.reply_added', data: { ticketId, replyId, requesterId: 'user-1', body: `Reply ${replyId}`, ...over } });
const action = (type: string, ticketId: string, requesterId = 'user-1') => ({ id: eventId(), type, data: { ticketId, requesterId } });

/** Works through the queue until nothing more is due. */
async function drain() { for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return; }
const ticketsOf = (c: Creds) => prisma.ticket.findMany({ where: { installationId: c.id }, include: { customer: true, replies: { orderBy: { createdAt: 'asc' } } } });
const eventOf = (c: Creds, id: string) => prisma.inboundEvent.findUniqueOrThrow({ where: { installationId_eventId: { installationId: c.id, eventId: id } } });
const makeDue = () => prisma.inboundEvent.updateMany({ where: { status: { in: ['PENDING', 'PROCESSING'] } }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });

/** Makes the database refuse an insert while `fn` runs, to imitate an outage. */
async function broken(table: string, fn: () => Promise<void>) {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated outage'; END $$`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER test_outage BEFORE INSERT ON "${table}" FOR EACH ROW EXECUTE FUNCTION test_outage()`);
  try { await fn(); } finally { await prisma.$executeRawUnsafe(`DROP TRIGGER test_outage ON "${table}"`); await prisma.$executeRawUnsafe('DROP FUNCTION test_outage()'); }
}

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  manager = await signIn(await makeUser('Mo Manager', R.manager.id));
  acme = await connect('Acme');
  globex = await connect('Globex');
});
beforeEach(async () => { await drain(); await prisma.inboundEvent.deleteMany(); });

describe('several companies on one endpoint', () => {
  it('keeps them apart even when every ID is the same', async () => {
    const same = ticket('T-1', {}, 'evt-same-for-both');
    for (const c of [acme, globex]) {
      const r = await send(c, same);
      expect([r.status, (r.body as Sent).duplicate], r.text).toEqual([202, false]);
    }
    await drain();
    const [a, g] = [(await ticketsOf(acme))[0]!, (await ticketsOf(globex))[0]!];
    expect([a.companyId, a.customer.companyId, a.customer.company]).toEqual([companies.Acme, companies.Acme, 'Acme']);
    expect([g.companyId, g.customer.companyId, g.customer.company]).toEqual([companies.Globex, companies.Globex, 'Globex']);
    expect(a.customerId).not.toBe(g.customerId);
    expect(a.number).not.toBe(g.number);

    expect((await send(globex, reply('T-1', 'R-1', { body: 'Globex only' }))).status).toBe(202);
    await drain();
    expect((await ticketsOf(acme))[0]!.replies).toEqual([]);
    expect((await ticketsOf(globex))[0]!.replies.map((r) => r.body)).toEqual(['Globex only']);
  });

  it('keeps two installations of one company apart too', async () => {
    const second = await connect('Acme', 'Branch');
    await send(acme, ticket('SHARED', { subject: 'From main' }));
    await send(second, ticket('SHARED', { subject: 'From branch' }));
    await drain();
    expect((await ticketsOf(second)).map((t) => [t.subject, t.companyId])).toEqual([['From branch', companies.Acme]]);
  });

  it('tells staff which installation raised a ticket, in the list, on the ticket and as a filter', async () => {
    const second = await connect('Acme', 'Warehouse');
    for (const c of [acme, globex, second]) await send(c, ticket('NAMED', { subject: 'Same subject' }));
    await drain();
    const list = async (q: string) => (await admin.get(`/tickets?pageSize=100&${q}`)).body as { total: number; items: { number: string; subject: string; installation: { id: string; name: string; company: { name: string } } | null }[] };
    for (const [c, company, name] of [[acme, 'Acme', null], [second, 'Acme', 'Warehouse'], [globex, 'Globex', null]] as const) {
      const t = (await ticketsOf(c)).find((x) => x.sourceTicketId === 'NAMED')!;
      const shown = (await list('q=NAMED')).items.find((x) => x.number === t.number)!.installation!;
      expect([shown.id, shown.company.name]).toEqual([t.installationId, company]);
      if (name) expect(shown.name).toBe(name);
      const one = (await admin.get(`/tickets/${t.number}`)).body.installation;
      expect(one).toEqual(shown); // its name only: no address, no keys
      const only = await list(`installation=${t.installationId}`);
      expect(only.total).toBe((await ticketsOf(c)).length);
      expect(only.items.every((x) => x.installation!.id === t.installationId)).toBe(true);
    }
    const made = await admin.post('/tickets', { customerId: (await prisma.customer.create({ data: { name: 'Walk In', email: 'walk@in.test' } })).id, subject: 'By hand', description: 'Made here' });
    expect((await admin.get(`/tickets/${made.body.number}`)).body.installation).toBeNull();
    const all = (await admin.get('/tickets/installations')).body as { id: string; name: string }[];
    expect(all.map((i) => i.name)).toContain('Warehouse');
    // Someone who only opens their own tickets is not told about installations they have nothing from.
    const dev = await signIn(await makeUser('Dee Dev', (await makeRole('Ticket worker', ['tickets.view'])).id));
    expect((await dev.get('/tickets/installations')).body).toEqual([]);
    expect((await dev.get(`/tickets?installation=${all[0]!.id}`)).body.total).toBe(0);
  });

  it('cannot touch a ticket that only another company has', async () => {
    await send(acme, ticket('ACME-ONLY'));
    await drain();
    for (const e of [reply('ACME-ONLY', 'X'), action('ticket.closed', 'ACME-ONLY')]) {
      expect((await send(globex, e)).status).toBe(202);
      await drain();
      expect((await eventOf(globex, e.id)).lastError).toMatch(/No ticket/);
      await prisma.inboundEvent.deleteMany();
    }
    const t = (await ticketsOf(acme)).find((x) => x.sourceTicketId === 'ACME-ONLY')!;
    expect([t.status, t.replies.length]).toEqual(['NEW', 0]);
  });

  it('refuses a company ID, or any other unexpected field, in the payload', async () => {
    const e = ticket('SPOOF');
    for (const bad of [
      { ...e, companyId: companies.Globex }, { ...e, installationId: globex.id },
      { ...e, data: { ...e.data, companyId: companies.Globex } },
      { ...e, data: { ...e.data, password: 'x' } }, { ...e, data: { ...e.data, accessToken: 'x' } },
      { ...e, data: { ...e.data, products: [] } }, { ...e, data: { ...e.data, conversations: [] } },
      { ...e, data: { ...e.data, requester: { ...e.data.requester, password: 'x' } } },
    ]) expect((await send(acme, bad)).status).toBe(400);
    expect(await prisma.inboundEvent.count()).toBe(0);
  });

  it('is protected by the database as well', async () => {
    await send(acme, ticket('DB-1'));
    await drain();
    const t = (await ticketsOf(acme)).find((x) => x.sourceTicketId === 'DB-1')!;
    const other = await prisma.customer.findFirstOrThrow({ where: { installationId: globex.id } });
    await expect(prisma.ticket.update({ where: { id: t.id }, data: { customerId: other.id } })).rejects.toThrow();
    await expect(prisma.customer.update({ where: { id: t.customerId }, data: { installationId: globex.id } })).rejects.toThrow();
    await expect(prisma.installation.update({ where: { id: acme.id }, data: { companyId: companies.Globex! } })).rejects.toThrow();
    await prisma.ticket.update({ where: { id: t.id }, data: { companyId: null } }); // put back by the trigger
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).companyId).toBe(companies.Acme);
  });

  it('is out of reach of the older integration API and its webhooks', async () => {
    const { key } = (await admin.post('/settings/api-keys', { name: 'Older', scopes: API_SCOPES })).body;
    await admin.post('/settings/webhooks', { name: 'Older', url: 'http://127.0.0.1:9/none', events: OUTBOUND_EVENTS });
    await send(acme, ticket('HIDDEN', { subject: 'HIDDEN-SUBJECT', requester: { id: 'user-9', name: 'Hidden', email: 'hidden@shop.test' } }));
    await drain();
    expect(await prisma.webhookDelivery.count()).toBe(0);
    const call = (m: 'get' | 'put', u: string) => request(app)[m](`/api/integration/v1${u}`).set('Authorization', `Bearer ${key}`);
    expect((await call('get', '/events?limit=200')).text).not.toContain('HIDDEN-SUBJECT');
    await call('put', '/customers/user-9').send({ name: 'Thief', email: 'hidden@shop.test', emailVerified: true });
    const c = await prisma.customer.findFirstOrThrow({ where: { installationId: acme.id, sourceUserId: 'user-9' } });
    expect([c.name, c.socialSellAccountId]).toEqual(['Hidden', null]);
    const t = await prisma.ticket.findFirstOrThrow({ where: { sourceTicketId: 'HIDDEN' } });
    await admin.patch(`/customers/${c.id}`, { socialSellAccountId: 'LINKED' });
    expect((await call('get', `/customers/LINKED/tickets/${t.number}`)).status).toBe(404);
    expect((await call('get', '/customers/LINKED')).status).toBe(404);
  });
});

describe('credentials', () => {
  it('are refused when wrong, mixed up or missing', async () => {
    const e = ticket('NO');
    const good = { key: acme.key, signingSecret: acme.signingSecret };
    const cases = [
      send({ ...good, key: 'nonsense' }, e),
      send({ ...good, key: `${acme.keyId}.${'A'.repeat(43)}` }, e), // right ID, wrong secret part
      send({ ...good, signingSecret: 'cbs_wrong' }, e),
      send({ ...good, signingSecret: globex.signingSecret }, e), // another company's secret
      send({ key: globex.key, signingSecret: acme.signingSecret }, e),
      send(good, e, { raw: JSON.stringify({ ...e, id: 'changed-after-signing' }) }),
      send(good, e, { ts: String(Number(nowTs()) - 301) }), send(good, e, { ts: String(Number(nowTs()) + 310) }), send(good, e, { ts: 'soon' }),
      send(good, e, { headers: { 'x-carebridge-signature': '' } }),
      send(good, e, { headers: { authorization: '' } }),
      request(app).post(URL).send(e), admin.post('/webhooks/socialsell', e), // a staff session is not enough
    ];
    const answers = await Promise.all(cases);
    expect(answers.map((r) => r.status)).toEqual(cases.map(() => 401));
    expect(new Set(answers.map((r) => r.text)).size).toBe(1); // never says which part was wrong
    expect(await prisma.inboundEvent.count()).toBe(0);
  });

  it('are stored hashed or encrypted, and never shown again', async () => {
    const stored = JSON.stringify(await prisma.installationCredential.findMany()) + JSON.stringify(await prisma.auditLog.findMany());
    for (const secret of [acme.key, acme.signingSecret]) expect(stored).not.toContain(secret);
    expect((await prisma.installationCredential.findUniqueOrThrow({ where: { keyId: acme.keyId } })).keyHash).toBe(sha256(acme.key));
    const listed = (await admin.get('/companies')).text;
    expect(listed).toContain(acme.keyId);
    expect(listed).not.toMatch(/keyHash|signingSecret/);
    expect(new Set([acme.key, globex.key]).size + new Set([acme.signingSecret, globex.signingSecret]).size).toBe(4);
  });

  it('stop working the moment they are revoked', async () => {
    const c = await connect('Revoked Ltd');
    expect((await send(c, ticket('R1'))).status).toBe(202);
    const row = await prisma.installationCredential.findUniqueOrThrow({ where: { keyId: c.keyId } });
    expect((await admin.post(`/installations/${acme.id}/credentials/${row.id}/revoke`)).status).toBe(404); // not that installation's key
    await admin.post(`/installations/${c.id}/credentials/${row.id}/revoke`);
    expect((await send(c, ticket('R2'))).status).toBe(401);
    expect((await send(acme, ticket('R3'))).status).toBe(202); // others carry on
  });

  it('can be regenerated, at once or with time to switch over', async () => {
    const old = await connect('Rotating Ltd');
    const next: Creds = { ...(await admin.post(`/installations/${old.id}/credentials`, { keepOldHours: 24 })).body, id: old.id };
    expect([(await send(old, ticket('K1'))).status, (await send(next, ticket('K2'))).status]).toEqual([202, 202]);
    await prisma.installationCredential.update({ where: { keyId: old.keyId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect([(await send(old, ticket('K3'))).status, (await send(next, ticket('K4'))).status]).toEqual([401, 202]);
    const last: Creds = { ...(await admin.post(`/installations/${old.id}/credentials`)).body, id: old.id };
    expect([(await send(next, ticket('K5'))).status, (await send(last, ticket('K6'))).status]).toEqual([401, 202]);
    // The installation is the same, so an event sent before and after still counts as one.
    const e = ticket('K7');
    await send(last, e);
    const again: Creds = { ...(await admin.post(`/installations/${old.id}/credentials`)).body, id: old.id };
    expect((await send(again, e)).body.duplicate).toBe(true);
  });

  it('are refused while the installation or company is disabled', async () => {
    const c = await connect('Paused Ltd');
    await admin.patch(`/installations/${c.id}`, { isActive: false });
    expect((await send(c, ticket('D1'))).body.error.code).toBe('INSTALLATION_DISABLED');
    await admin.patch(`/installations/${c.id}`, { isActive: true });
    await admin.patch(`/companies/${companies['Paused Ltd']}`, { isActive: false });
    expect((await send(c, ticket('D2'))).status).toBe(403);
    expect((await send({ ...c, signingSecret: 'x' }, ticket('D2'))).status).toBe(401); // nothing is revealed without a valid signature
  });

  it('are managed only by people with the settings permission', async () => {
    expect((await manager.get('/companies')).status).toBe(403);
    expect((await manager.post('/companies', { name: 'X' })).status).toBe(403);
    expect((await manager.post(`/installations/${acme.id}/credentials`)).status).toBe(403);
    expect((await manager.get('/webhook-monitor')).status).toBe(403);
    expect((await manager.post('/webhook-monitor/events/retry-failed')).status).toBe(403);
    expect((await request(app).get('/api/companies')).status).toBe(401);
    expect((await admin.post('/companies', { name: 'Acme' })).status).toBe(409);
    const log = await prisma.auditLog.findMany({ where: { entityType: { in: ['Company', 'Installation'] } } });
    expect(new Set(log.map((l) => l.action))).toEqual(new Set(['company.create', 'company.update', 'installation.create', 'installation.update', 'credential.regenerate', 'credential.revoke']));
  });
});

describe('requests', () => {
  it('are validated before anything is stored', async () => {
    const e = ticket('V1');
    const status = async (body: unknown, o = {}) => (await send(acme, body, o)).status;
    expect(await status({ ...e, id: 'short' })).toBe(400);
    expect(await status({ ...e, type: 'customer.upserted' })).toBe(422);
    expect(await status({ ...e, type: 'toString' })).toBe(422);
    expect(await status(ticket('V1', { subject: '' }))).toBe(400);
    expect(await status(ticket('V1', { priority: 'SUPER' }))).toBe(400);
    expect(await status(ticket('V1', { requester: { id: 'u', name: 'x', email: 'bad' } }))).toBe(400);
    expect(await status([1])).toBe(400);
    const raw = '{"broken';
    const ts = nowTs();
    expect((await send(acme, null, { raw, ts, headers: { 'x-carebridge-signature': sign(acme.signingSecret, ts, raw) } })).body.error.code).toBe('INVALID_JSON');
    expect(await prisma.inboundEvent.count()).toBe(0);
  });
  it('are limited in size and format', async () => {
    expect((await send(acme, ticket('BIG', { description: 'x'.repeat(70_000) }))).status).toBe(413);
    expect((await send(acme, ticket('TYPE'), { headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    const zipped = gzipSync(JSON.stringify(ticket('ZIP')));
    const ts = nowTs();
    expect((await request(app).post(URL).set({ 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: `Bearer ${acme.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(acme.signingSecret, ts, zipped) }).serialize((x) => x as unknown as string).send(zipped)).status).toBe(415);
    expect((await request(app).get(URL)).status).toBe(404);
  });
  it('survive characters the database cannot store', async () => {
    const e = ticket('ODD', { subject: 'A\u0000B \ud800 ok', description: 'नमस्ते 🙏' });
    expect((await send(acme, e)).status).toBe(202);
    await drain();
    const t = (await ticketsOf(acme)).find((x) => x.sourceTicketId === 'ODD')!;
    expect([t.subject, t.description]).toEqual(['AB � ok', 'नमस्ते 🙏']);
  });
  it('have pasted secrets removed before they are stored', async () => {
    const secrets = ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz', `EAA${'b'.repeat(60)}`, 'AKIAIOSFODNN7EXAMPLE', acme.key, `AIza${'c'.repeat(35)}`];
    await send(acme, ticket('LEAK', { subject: `Key ${secrets[0]}`, description: `${secrets.join(' ')} password: hunter22 and my password is wrong` }));
    const queued = JSON.stringify(await prisma.inboundEvent.findMany({ select: { payload: true } }));
    for (const s of [...secrets, 'hunter22']) expect(queued).not.toContain(s);
    expect(queued).toContain('my password is wrong');
    expect(redact('Order 12345678 is late, see https://shop.test/a?b=1')).toBe('Order 12345678 is late, see https://shop.test/a?b=1');
  });
  it('can test the connection without creating anything', async () => {
    const e = { id: eventId(), type: 'connection.test', data: {} };
    const before = await prisma.ticket.count();
    expect((await send(acme, e)).status).toBe(202);
    await drain();
    expect([(await eventOf(acme, e.id)).status, await prisma.ticket.count()]).toEqual(['DONE', before]);
  });
});

describe('duplicates', () => {
  it('are accepted but take effect once, however many arrive together', async () => {
    const e = ticket('DUP');
    const rs = await Promise.all(Array.from({ length: 25 }, () => send(acme, e)));
    expect(rs.map((r) => r.status)).toEqual(rs.map(() => 202));
    expect(rs.filter((r) => !(r.body as Sent).duplicate).length).toBe(1);
    await Promise.all([drain(), drain()]);
    expect((await send(acme, e)).body.duplicate).toBe(true);
    await drain();
    expect(await prisma.ticket.count({ where: { sourceTicketId: 'DUP' } })).toBe(1);
  });
  it('are recognised when formatted differently, and refused when the content differs', async () => {
    const e = ticket('FMT');
    await send(acme, e);
    const { id, type, data } = e;
    expect((await send(acme, { data: Object.fromEntries(Object.entries(data).reverse()), type, id })).body).toMatchObject({ duplicate: true });
    expect((await send(acme, ticket('FMT', { subject: 'Other' }, id))).body.error.code).toBe('EVENT_ID_REUSED');
  });
  it('with a new event ID still create only one ticket and one reply', async () => {
    await Promise.all([send(acme, ticket('TWICE')), send(acme, ticket('TWICE'))]);
    await Promise.all([drain(), drain()]);
    await makeDue();
    await drain();
    for (let i = 0; i < 2; i++) await send(acme, reply('TWICE', 'SAME'));
    await drain();
    const l = (await ticketsOf(acme)).filter((t) => t.sourceTicketId === 'TWICE');
    expect([l.length, l[0]!.replies.length]).toEqual([1, 1]);
    expect(await prisma.inboundEvent.count({ where: { status: { not: 'DONE' } } })).toBe(0);
  });
});

describe('rate limit', () => {
  it('applies to one installation exactly, without affecting others', async () => {
    const c = await connect('Busy Ltd', 'Main', { ratePerMinute: 10 });
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => send(c, ticket(`B${i}`))));
    const ok = rs.filter((r) => r.status === 202).length;
    expect(ok).toBeGreaterThanOrEqual(10);
    expect(ok).toBeLessThanOrEqual(11); // one may refill while the test runs
    const limited = rs.find((r) => r.status === 429)!;
    expect([limited.body.error.code, Number(limited.headers['retry-after']) > 0]).toEqual(['RATE_LIMITED', true]);
    expect((await send(acme, ticket('CALM'))).status).toBe(202);
    await prisma.webhookRate.update({ where: { installationId: c.id }, data: { fullAt: { decrement: 12 } } }); // 12 seconds later
    expect([(await send(c, ticket('L1'))).status, (await send(c, ticket('L2'))).status]).toEqual([202, 202]);
  });
  it('cannot be used up by someone without the signing secret', async () => {
    const c = await connect('Target Ltd', 'Main', { ratePerMinute: 2 });
    for (let i = 0; i < 10; i++) expect((await send({ ...c, signingSecret: 'x' }, ticket('T'))).status).toBe(401);
    expect((await send(c, ticket('T'))).status).toBe(202);
  });
});

describe('failure and recovery', () => {
  it('never answers 202 unless the event was stored', async () => {
    const e = ticket('LOST');
    await broken('InboundEvent', async () => {
      const r = await send(acme, e);
      expect([r.status, r.headers['retry-after']]).toEqual([503, '5']);
    });
    expect(await prisma.inboundEvent.count()).toBe(0);
    expect((await send(acme, e)).body).toMatchObject({ duplicate: false }); // SocialSell's retry goes through
    await drain();
    expect(await prisma.ticket.count({ where: { sourceTicketId: 'LOST' } })).toBe(1);
  });

  it('retries automatically, leaves nothing half done, and recovers', async () => {
    const e = ticket('RETRY', { requester: { id: 'retry-user', name: 'Retry', email: 'retry@shop.test' } });
    await broken('Ticket', async () => {
      await send(acme, e);
      expect(await processDue()).toEqual(['retry']);
      expect(await prisma.customer.count({ where: { sourceUserId: 'retry-user' } })).toBe(0); // rolled back with the ticket
      const ev = await eventOf(acme, e.id);
      expect([ev.status, ev.attempts, ev.payload !== null]).toEqual(['PENDING', 1, true]);
      expect(ev.lastError).toMatch(/simulated outage/);
      expect(ev.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 3000);
      expect(await processDue()).toEqual([]); // waits its turn
      await makeDue();
      expect(await processDue()).toEqual(['retry']);
    });
    await makeDue();
    expect(await processDue()).toEqual(['done']);
    const ev = await eventOf(acme, e.id);
    expect([ev.status, ev.attempts, ev.payload, ev.lastError]).toEqual(['DONE', 3, null, null]);
    expect(await prisma.ticket.count({ where: { sourceTicketId: 'RETRY' } })).toBe(1);
  });

  it('waits longer each time', () => {
    const typical = [1, 2, 3, 4].map((a) => backoffSeconds(a));
    expect(typical.every((s, i) => s >= 5 * 2 ** i * 0.8 && s <= 5 * 2 ** i * 1.2)).toBe(true);
    expect(backoffSeconds(MAX_ATTEMPTS)).toBeLessThanOrEqual(4320);
  });

  it('sets an event aside after the last attempt, and an administrator can retry it', async () => {
    const e = ticket('DEAD');
    await broken('Ticket', async () => {
      await send(acme, e);
      for (let i = 0; i < MAX_ATTEMPTS; i++) { await makeDue(); await processDue(); }
      await makeDue();
      expect(await processDue()).toEqual([]);
    });
    const ev = await eventOf(acme, e.id);
    expect([ev.status, ev.attempts, ev.nextAttemptAt]).toEqual(['FAILED', MAX_ATTEMPTS, null]);
    const listed = await admin.get('/webhook-monitor/events?status=FAILED');
    expect(listed.body.items.map((x: { eventId: string }) => x.eventId)).toEqual([e.id]);
    expect(listed.text).not.toContain('sam@shop.test'); // no customer content on the monitoring screen
    expect((await admin.post(`/webhook-monitor/events/${ev.id}/retry`)).status).toBe(200);
    await drain();
    expect((await eventOf(acme, e.id)).status).toBe('DONE');
    expect((await admin.post(`/webhook-monitor/events/${ev.id}/retry`)).status).toBe(404);
  });

  it('does not retry what can never succeed', async () => {
    await send(acme, ticket('OWNED'));
    const e = reply('OWNED', 'R', { requesterId: 'someone-else' });
    await send(acme, e);
    await drain();
    expect([(await eventOf(acme, e.id)).status, (await eventOf(acme, e.id)).attempts]).toEqual(['FAILED', 1]);
  });

  it('picks up work left behind by a worker that died', async () => {
    const e = ticket('CRASH');
    await send(acme, e);
    await prisma.inboundEvent.updateMany({ data: { status: 'PROCESSING', attempts: 1, lease: 'dead-worker', nextAttemptAt: new Date(Date.now() + 60_000) } });
    expect(await processDue()).toEqual([]); // still leased
    await makeDue();
    expect(await processDue()).toEqual(['done']);
    expect(await prisma.ticket.count({ where: { sourceTicketId: 'CRASH' } })).toBe(1);
  });

  it('gives up on an event that keeps killing its worker', async () => {
    await send(acme, ticket('POISON'));
    await prisma.inboundEvent.updateMany({ data: { status: 'PROCESSING', attempts: MAX_ATTEMPTS, lease: 'x', nextAttemptAt: new Date(Date.now() - 1000) } });
    expect(await processDue()).toEqual([]);
    await giveUpOnLost();
    expect((await prisma.inboundEvent.findFirstOrThrow()).status).toBe('FAILED');
  });

  it('shares work between workers without doing any of it twice', async () => {
    await Promise.all(Array.from({ length: 40 }, (_, i) => send(i % 2 ? acme : globex, ticket(`SHARE-${i}`, { requester: { id: `new-${i % 4}`, name: 'N', email: 'n@shop.test' } }))));
    const done = (await Promise.all([1, 2, 3, 4].map(async () => { let x = 0; for (;;) { const r = await processDue(5); if (!r.length) return x; x += r.filter((y) => y === 'done').length; } }))).reduce((a, b) => a + b, 0);
    expect(done).toBe(40);
    const l = await prisma.ticket.findMany({ where: { sourceTicketId: { startsWith: 'SHARE-' } } });
    expect([l.length, new Set(l.map((t) => t.number)).size]).toEqual([40, 40]);
    expect(await prisma.customer.count({ where: { sourceUserId: { startsWith: 'new-' } } })).toBe(4);
  });
});

describe('order', () => {
  it('is kept within a ticket', async () => {
    await send(acme, ticket('ORD'));
    for (const r of ['1', '2', '3', '4']) await send(acme, reply('ORD', r));
    await send(acme, action('ticket.closed', 'ORD'));
    await send(acme, action('ticket.reopened', 'ORD'));
    await send(acme, reply('ORD', '5'));
    await Promise.all([drain(), drain(), drain()]);
    await drain();
    const t = (await ticketsOf(acme)).find((x) => x.sourceTicketId === 'ORD')!;
    expect(t.replies.map((r) => r.externalRef)).toEqual(['1', '2', '3', '4', '5']);
    expect([t.status, t.reopenCount]).toEqual(['REOPENED', 1]);
  });
  it('copes with a reply arriving before its ticket', async () => {
    await send(acme, reply('LATE', 'R1'));
    expect(await processDue()).toEqual(['retry']);
    await send(acme, ticket('LATE'));
    expect(await processDue()).toEqual(['done']); // not held up by the waiting reply
    await makeDue();
    expect(await processDue()).toEqual(['done']);
    expect((await ticketsOf(acme)).find((t) => t.sourceTicketId === 'LATE')!.replies.length).toBe(1);
  });
});

describe('monitoring', () => {
  it('counts requests, failures, backlog and processing time', async () => {
    await flushStats();
    await prisma.webhookStat.deleteMany();
    await send(acme, ticket('M1'));
    await send({ ...acme, signingSecret: 'x' }, ticket('M2'));
    await send({ ...acme, key: 'x' }, ticket('M3'));
    await send(acme, { id: 'bad' });
    await drain();
    await send(acme, ticket('M4'));
    await new Promise((ok) => setTimeout(ok, 100));
    await flushStats();
    const m = (await admin.get('/webhook-monitor')).body;
    expect([m.lastHour.accepted, m.lastHour.rejected, m.lastDay.accepted]).toEqual([2, 3, 2]);
    expect(m.lastHour.avgMs).toBeGreaterThan(0);
    expect(Object.fromEntries(m.outcomes.map((o: { outcome: string; count: number }) => [o.outcome, o.count]))).toEqual({ accepted: 2, bad_signature: 1, invalid_key: 1, validation: 1 });
    expect([m.queue.waiting, m.queue.failed]).toEqual([1, 0]);
    expect([m.processing.done >= 1, m.processing.avgMs > 0]).toEqual([true, true]);
    expect(m.byInstallation.map((x: { name: string; accepted: number; rejected: number }) => [x.name, x.accepted, x.rejected])).toEqual([['Acme · Main', 2, 2], ['Unidentified', 0, 1]]);
    expect((await request(app).get('/api/webhooks/metrics').set('Authorization', 'Bearer ')).status).toBe(401); // off by default
  });
});
