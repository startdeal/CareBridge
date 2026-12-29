// SocialSell's update requests ("Request an update"): they arrive as ticket.created with module "Update requests"
// on the same connection as tickets, and the requester's replies arrive as ticket.reply.created.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { REQUEST_MODULE } from '@sscc/shared';
import { sha256, sign } from '../src/lib/crypto.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeUser, prisma, reset, signIn } from './helpers.ts';

const URL = '/api/webhooks/socialsell';
interface Creds { id: string; key: string; signingSecret: string }
let admin: Client;
let acme: Creds, globex: Creds;

async function connect(company: string): Promise<Creds> {
  const companyId = (await admin.post('/companies', { name: company })).body.id;
  const r = await admin.post(`/companies/${companyId}/installations`, { name: 'Main', ratePerMinute: 6000 });
  expect(r.status, r.text).toBe(201);
  return r.body;
}
function send(c: Creds, body: unknown, secret = c.signingSecret) {
  const raw = JSON.stringify(body), ts = String(Math.floor(Date.now() / 1000));
  return request(app).post(URL).set({ 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(secret, ts, raw) }).send(raw);
}
let n = 0;
const eventId = () => `evt-request-${++n}`;
const SAM = { id: 'user-1', name: 'Sam', email: 'sam@shop.test' };
/** A request exactly as SocialSell sends it. */
const requested = (ticketId: string) => ({
  id: eventId(), type: 'ticket.created',
  data: { ticketId, requester: SAM, subject: 'Shopify sync', description: 'Please add a Shopify order sync.', category: 'FEATURE_REQUEST', priority: 'NORMAL', module: REQUEST_MODULE },
});
const replied = (ticketId: string, over: { id?: string; message?: string; createdAt?: string; author?: object } = {}, id = eventId()) => ({
  id, type: 'ticket.reply.created',
  data: { ticketId, reply: { id: `reply-${n}`, message: 'We are on Shopify Advanced, about 300 orders a day.', createdAt: '2026-12-10T11:08:31.512Z', author: SAM, ...over } },
});

async function drain() { for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return; }
const ticketOf = (c: Creds, ticketId: string) => prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: c.id, sourceTicketId: ticketId } } });
const eventOf = (c: Creds, id: string) => prisma.inboundEvent.findUniqueOrThrow({ where: { installationId_eventId: { installationId: c.id, eventId: id } } });
const repliesOf = async (c: Creds, ticketId: string) => prisma.ticketReply.findMany({ where: { ticketId: (await ticketOf(c, ticketId)).id }, orderBy: { createdAt: 'asc' } });
async function accept(c: Creds, body: unknown) {
  const r = await send(c, body);
  expect(r.status, r.text).toBe(202);
  await drain();
  return r.body as { duplicate: boolean };
}

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  acme = await connect('Acme');
  globex = await connect('Globex');
});
beforeEach(async () => { await drain(); });

describe('update requests from SocialSell', () => {
  it('arrive as tickets and have their own queue and filter', async () => {
    await accept(acme, requested('REQ-1'));
    const t = await ticketOf(acme, 'REQ-1');
    expect([t.module, t.category, t.source]).toEqual([REQUEST_MODULE, 'FEATURE_REQUEST', 'SOCIALSELL']);
    const queues = (await admin.get('/tickets/queues')).body;
    expect(queues.requests).toBe(1);
    const listed = (await admin.get(`/tickets?open=1&module=${encodeURIComponent(REQUEST_MODULE)}`)).body;
    expect(listed.items.map((x: { number: string }) => x.number)).toEqual([t.number]);
    expect((await admin.get('/tickets?module=Orders')).body.items).toEqual([]);
  });
});

describe('ticket.reply.created', () => {
  it('adds the requester reply once, as a customer message with its own time', async () => {
    await accept(acme, requested('REQ-2'));
    const e = replied('REQ-2');
    expect((await accept(acme, e)).duplicate).toBe(false);
    const r = (await repliesOf(acme, 'REQ-2'))[0]!;
    expect([r.authorType, r.authorName, r.body, r.externalRef, r.createdAt.toISOString()])
      .toEqual(['CUSTOMER', 'Sam', 'We are on Shopify Advanced, about 300 orders a day.', e.data.reply.id, '2026-12-10T11:08:31.512Z']);
    // Staff see it in the conversation through the API.
    const shown = (await admin.get(`/tickets/${(await ticketOf(acme, 'REQ-2')).number}`)).body;
    expect(shown.replies.map((x: { body: string }) => x.body)).toContain(r.body);
    expect(shown.replies.map((x: { recordedBy: unknown }) => x.recordedBy)).toEqual([null]); // the customer's own
    expect((await prisma.activity.findFirst({ where: { ticketId: r.ticketId, type: 'CUSTOMER_REPLIED' } }))?.actorType).toBe('CUSTOMER');
  });

  it('answers a repeated event ID as a duplicate and adds nothing', async () => {
    await accept(acme, requested('REQ-3'));
    const e = replied('REQ-3');
    await accept(acme, e);
    expect((await accept(acme, e)).duplicate).toBe(true);
    expect(await repliesOf(acme, 'REQ-3')).toHaveLength(1);
  });

  it('adds a reply ID only once, even under a different event ID', async () => {
    await accept(acme, requested('REQ-4'));
    await accept(acme, replied('REQ-4', { id: 'same-reply' }));
    const again = replied('REQ-4', { id: 'same-reply' });
    await accept(acme, again);
    expect((await eventOf(acme, again.id)).status).toBe('DONE');
    expect(await repliesOf(acme, 'REQ-4')).toHaveLength(1);
  });

  it('keeps several replies in order', async () => {
    await accept(acme, requested('REQ-5'));
    await accept(acme, replied('REQ-5', { message: 'First', createdAt: '2026-12-10T11:00:00.000Z' }));
    await accept(acme, replied('REQ-5', { message: 'Second', createdAt: '2026-12-10T11:05:00.000Z' }));
    expect((await repliesOf(acme, 'REQ-5')).map((r) => r.body)).toEqual(['First', 'Second']);
  });

  it('refuses invalid bodies with 400 and a wrong signature with 401', async () => {
    await accept(acme, requested('REQ-6'));
    const bad = [
      { ...replied('REQ-6'), data: { ...replied('REQ-6').data, companyId: 'x' } },
      replied('REQ-6', { extra: 1 } as object),
      replied('REQ-6', { message: '   ' }),
      replied('REQ-6', { author: { id: 'user-1', name: 'Sam' } }),
      replied('REQ-6', { createdAt: 'yesterday' }),
    ];
    for (const body of bad) expect((await send(acme, body)).status).toBe(400);
    expect((await send(acme, replied('REQ-6'), 'wrong-secret')).status).toBe(401);
    await drain();
    expect(await repliesOf(acme, 'REQ-6')).toHaveLength(0);
  });

  it('waits for a request it arrives before, then applies', async () => {
    const early = replied('REQ-7', { message: 'Sent before the request was processed' });
    expect((await send(acme, early)).status).toBe(202);
    await processDue(10);
    expect((await eventOf(acme, early.id)).status).toBe('PENDING');
    await accept(acme, requested('REQ-7'));
    await prisma.inboundEvent.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await drain();
    expect((await repliesOf(acme, 'REQ-7')).map((r) => r.body)).toEqual(['Sent before the request was processed']);
  });

  it("never reaches another installation's request, or someone else's", async () => {
    await accept(acme, requested('REQ-8'));
    const foreign = replied('REQ-8');
    expect((await send(globex, foreign)).status).toBe(202);
    await processDue(10);
    expect((await eventOf(globex, foreign.id)).status).toBe('PENDING'); // Globex has no such request
    const stranger = replied('REQ-8', { author: { id: 'user-2', name: 'Mallory', email: 'm@shop.test' } });
    await accept(acme, stranger);
    expect((await eventOf(acme, stranger.id)).status).toBe('FAILED');
    expect(await repliesOf(acme, 'REQ-8')).toHaveLength(0);
    await prisma.inboundEvent.updateMany({ where: { installationId: globex.id, status: 'PENDING' }, data: { status: 'FAILED' } });
  });

  it('moves a request waiting for the customer back to review, and reopens a closed one', async () => {
    await accept(acme, requested('REQ-9'));
    await prisma.ticket.update({ where: { id: (await ticketOf(acme, 'REQ-9')).id }, data: { status: 'WAITING_FOR_CUSTOMER' } });
    await accept(acme, replied('REQ-9'));
    expect((await ticketOf(acme, 'REQ-9')).status).toBe('UNDER_REVIEW');

    await accept(acme, requested('REQ-10'));
    await prisma.ticket.update({ where: { id: (await ticketOf(acme, 'REQ-10')).id }, data: { status: 'REJECTED', closedAt: new Date() } });
    await accept(acme, replied('REQ-10', { message: 'Could you reconsider?' }));
    const t = await ticketOf(acme, 'REQ-10');
    expect([t.status, t.reopenCount]).toEqual(['REOPENED', 1]);
    expect((await repliesOf(acme, 'REQ-10')).map((r) => r.body)).toEqual(['Could you reconsider?']);
  });

  it('removes anything that looks like a key from the message', async () => {
    await accept(acme, requested('REQ-11'));
    await accept(acme, replied('REQ-11', { message: 'Our key is sk-abcdefghijklmnopqrstuvwxyz123456 if needed' }));
    const r = (await repliesOf(acme, 'REQ-11'))[0]!;
    expect(r.body).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');
  });
});

describe('both ways on one connection', () => {
  it('sends staff replies back with the request ID, and never echoes the requester', async () => {
    expect((await admin.patch(`/installations/${acme.id}`, { outboundUrl: 'http://127.0.0.1:9/updates' })).status).toBe(200);
    try {
      await prisma.webhookDelivery.deleteMany();
      await accept(acme, requested('REQ-12'));
      await accept(acme, replied('REQ-12', { message: 'More detail from the requester' }));
      expect(await prisma.webhookDelivery.count({ where: { installationId: acme.id } })).toBe(0);

      const t = await ticketOf(acme, 'REQ-12');
      expect((await admin.post(`/tickets/${t.number}/replies`, { body: 'Planned for January.' })).status).toBe(201);
      const sent = await prisma.webhookDelivery.findMany({ where: { installationId: acme.id }, include: { event: true } });
      expect(sent.map((d) => d.event.type)).toEqual(['ticket.reply.created']);
      expect(sent[0]!.event.payload).toMatchObject({ externalTicketId: 'REQ-12', ticketNumber: t.number, reply: { message: 'Planned for January.', responder: { type: 'agent' } } });
      // Globex never hears about it.
      expect(await prisma.webhookDelivery.count({ where: { installationId: globex.id } })).toBe(0);
    } finally {
      await admin.patch(`/installations/${acme.id}`, { outboundUrl: null });
    }
  });

  it('still handles support tickets and their existing reply event', async () => {
    await accept(acme, { id: eventId(), type: 'ticket.created', data: { ticketId: 'TCK-1', requester: SAM, subject: 'Orders missing', description: 'No orders since 9am', category: 'BUG', priority: 'HIGH', module: 'Orders' } });
    await accept(acme, { id: eventId(), type: 'ticket.reply_added', data: { ticketId: 'TCK-1', replyId: 'r-old', requesterId: 'user-1', body: 'Still missing' } });
    const t = await ticketOf(acme, 'TCK-1');
    expect([t.module, t.priority]).toEqual(['Orders', 'HIGH']);
    expect((await repliesOf(acme, 'TCK-1')).map((r) => r.body)).toEqual(['Still missing']);
    expect((await admin.get('/tickets/queues')).body.requests).toBeGreaterThan(0);
  });
});

describe("ticket.reply.created from SocialSell's support team", () => {
  const ASHA = { id: 'admin-7', name: 'Asha Admin', email: 'asha@socialsell.test' };
  const support = (ticketId: string, over: object = {}, id?: string) => replied(ticketId, { message: 'Please reconnect Instagram and tell us.', author: ASHA, authorRole: 'support', ...over } as object, id);
  const shown = async (ticketId: string) => (await admin.get(`/tickets/${(await ticketOf(acme, ticketId)).number}`)).body as { status: string; firstResponseAt: string | null; replies: { id: string; body: string; authorType: string; authorName: string; createdAt: string; delivery: string | null; fromSocialSell: boolean; recordedBy: unknown }[]; activity: { type: string; summary: string }[] };

  it('is kept as a support reply with its author, text and time, apart from the customer and never sent back', async () => {
    await accept(acme, requested('SUP-1'));
    await prisma.installation.update({ where: { id: acme.id }, data: { outboundUrl: 'https://socialsell.test/updates' } });
    try {
      const t = await ticketOf(acme, 'SUP-1'), sent = () => prisma.outboundEvent.count({ where: { ticketId: t.id } }), before = await sent(), e = support('SUP-1');
      expect((await accept(acme, e)).duplicate).toBe(false);
      expect((await eventOf(acme, e.id)).status).toBe('DONE');
      const d = await shown('SUP-1');
      expect(d.replies).toEqual([expect.objectContaining({ body: 'Please reconnect Instagram and tell us.', authorType: 'USER', authorName: 'Asha Admin', createdAt: '2026-12-10T11:08:31.512Z', fromSocialSell: true, delivery: null, recordedBy: null })]);
      expect([d.status, d.firstResponseAt]).toEqual([t.status, '2026-12-10T11:08:31.512Z']);
      expect(d.activity.map((a) => a.summary)).toContain(`Asha Admin (SocialSell support) replied on ${t.number}`);
      expect(d.activity.some((a) => a.type === 'CUSTOMER_REPLIED')).toBe(false);
      expect((await prisma.auditLog.findFirstOrThrow({ where: { entityId: t.id, action: 'ticket.reply' } })).details).toEqual({ 'SocialSell user ID': 'admin-7' });
      expect((await prisma.notification.findMany({ where: { ticketId: t.id, type: { in: ['MANAGER_REPLIED', 'CUSTOMER_REPLIED'] } } })).map((n) => n.title)).toEqual(['Asha Admin (SocialSell support) replied to the customer']);
      expect(await sent()).toBe(before);
      // CareBridge's own reply on the same ticket still goes to SocialSell, and says so.
      expect((await admin.post(`/tickets/${t.id}/replies`, { body: 'We are on it too' })).body.delivery).toBe('QUEUED');
      expect(await prisma.outboundEvent.findMany({ where: { ticketId: t.id, type: 'ticket.reply.created' }, select: { payload: true } })).toEqual([{ payload: expect.objectContaining({ reply: expect.objectContaining({ message: 'We are on it too', responder: { type: 'agent', name: 'Ada Admin' } }) }) }]);
      expect((await shown('SUP-1')).replies.map((r) => [r.fromSocialSell, r.delivery]).sort()).toEqual([[false, 'QUEUED'], [true, null]]);
    } finally { await prisma.installation.update({ where: { id: acme.id }, data: { outboundUrl: null } }); }
  });

  it('keeps the conversation in order, and adds each reply once', async () => {
    await accept(acme, requested('SUP-2'));
    await accept(acme, replied('SUP-2', { id: 'c-1', message: 'It is broken', createdAt: '2026-12-10T11:00:00.000Z' }));
    const e = support('SUP-2', { id: 's-1', createdAt: '2026-12-10T11:05:00.000Z' });
    await accept(acme, e);
    await accept(acme, replied('SUP-2', { id: 'c-2', message: 'Works now', createdAt: '2026-12-10T11:10:00.000Z', authorRole: 'customer' } as object));
    expect((await accept(acme, e)).duplicate).toBe(true);
    await accept(acme, support('SUP-2', { id: 's-1', createdAt: '2026-12-10T11:05:00.000Z' })); // another event ID
    expect((await shown('SUP-2')).replies.map((r) => [r.authorType, r.authorName, r.fromSocialSell])).toEqual([['CUSTOMER', 'Sam', false], ['USER', 'Asha Admin', true], ['CUSTOMER', 'Sam', false]]);
    // The same event ID with the role changed is another message, not a repeat.
    const { authorRole: _, ...reply } = e.data.reply as typeof e.data.reply & { authorRole?: string };
    expect((await send(acme, { ...e, data: { ...e.data, reply } })).status).toBe(409);
  });

  it('leaves the status alone, also on a finished ticket, and stops it waiting for an answer', async () => {
    await accept(acme, requested('SUP-3'));
    const t = await ticketOf(acme, 'SUP-3');
    await accept(acme, replied('SUP-3'));
    for (const status of ['WAITING_FOR_CUSTOMER', 'COMPLETED', 'CLOSED', 'REJECTED'] as const) {
      await prisma.ticket.update({ where: { id: t.id }, data: { status } });
      const e = support('SUP-3');
      await accept(acme, e);
      expect([(await eventOf(acme, e.id)).status, (await ticketOf(acme, 'SUP-3')).status]).toEqual(['DONE', status]);
    }
    expect((await repliesOf(acme, 'SUP-3')).filter((r) => r.authorType === 'USER')).toHaveLength(4);
  });

  it('accepts a support author without an email, removes pasted secrets, and refuses everything else as before', async () => {
    await accept(acme, requested('SUP-4'));
    await accept(acme, support('SUP-4', { id: 'no-mail', author: { ...ASHA, email: '' }, message: 'password: hunter2hunter2' }));
    expect((await repliesOf(acme, 'SUP-4')).map((r) => r.body)).toEqual([expect.stringContaining('[removed')]);
    const bad: [object, string][] = [
      [{ authorRole: 'admin' }, 'authorRole'], [{ authorRole: '' }, 'authorRole'], [{ authorRole: null }, 'authorRole'], [{ authorRole: 'SUPPORT' }, 'authorRole'],
      [{ extra: 1 }, 'extra'], [{ author: { ...ASHA, role: 'support' } }, 'role'], [{ author: { ...ASHA, email: 'nope' } }, 'email'],
      [{ author: { id: 'admin-7', name: 'Asha' } }, 'email'], [{ message: ' ' }, 'message'],
      [{ authorRole: 'customer', author: { ...SAM, email: '' } }, 'email'], [{ authorRole: undefined, author: { ...SAM, email: '' } }, 'email'], [{ authorRole: undefined, extra: 1 }, 'extra'],
    ];
    for (const [over, names] of bad) { const r = await send(acme, support('SUP-4', over)); expect([r.status, r.body.error.code], names).toEqual([400, 'VALIDATION']); expect(JSON.stringify(r.body), names).toContain(names); }
    const e = support('SUP-4');
    expect((await send(acme, { ...e, data: { ...e.data, authorRole: 'support' } })).status).toBe(400); // only inside reply
    expect((await send(acme, support('SUP-4'), 'wrong-secret')).status).toBe(401);
  });

  it("reaches only this installation's tickets, and a role never lets someone else write as the customer", async () => {
    await accept(acme, requested('SUP-5'));
    const foreign = support('SUP-5');
    expect((await send(globex, foreign)).status).toBe(202);
    await processDue(10);
    expect((await eventOf(globex, foreign.id)).status).toBe('PENDING'); // Globex has no such ticket
    for (const authorRole of [undefined, 'customer']) {
      const e = support('SUP-5', { authorRole });
      await accept(acme, e);
      expect(await eventOf(acme, e.id)).toMatchObject({ status: 'FAILED', lastError: expect.stringContaining('different person') });
    }
    expect(await repliesOf(acme, 'SUP-5')).toEqual([]);
  });

  it('leaves payloads without the role exactly as they were, so repeats across the update are still recognised', async () => {
    await accept(acme, requested('SUP-6'));
    const e = replied('SUP-6');
    await accept(acme, e);
    expect((await eventOf(acme, e.id)).contentHash).toBe(sha256(JSON.stringify([e.type, e.data])));
  });
});
