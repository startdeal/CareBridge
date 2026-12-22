// ticket.updated and ticket.deleted from SocialSell: edits and soft deletes of tickets it created.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { sign } from '../src/lib/crypto.ts';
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
const eventId = () => `evt-change-${++n}`;
const created = (ticketId: string) => ({ id: eventId(), type: 'ticket.created', data: { ticketId, requester: { id: 'user-1', name: 'Sam', email: 'sam@shop.test' }, subject: 'Orders missing', description: 'No orders since 9am', category: 'BUG', priority: 'NORMAL', module: 'Orders' } });
const updated = (ticketId: string, over: object = {}, at = new Date().toISOString(), id = eventId()) => ({
  id, type: 'ticket.updated',
  data: { ticketId, subject: 'Orders missing on Instagram', description: 'No Instagram orders since 9am', category: 'INTEGRATION', priority: 'URGENT', module: 'Messages', updatedAt: at, ...over },
});
const deleted = (ticketId: string, at = new Date().toISOString()) => ({ id: eventId(), type: 'ticket.deleted', data: { ticketId, deletedAt: at } });

async function drain() { for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return; }
const ticketOf = (c: Creds, ticketId: string) => prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: c.id, sourceTicketId: ticketId } } });
const eventOf = (c: Creds, id: string) => prisma.inboundEvent.findUniqueOrThrow({ where: { installationId_eventId: { installationId: c.id, eventId: id } } });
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

describe('ticket.updated', () => {
  it('overwrites the details of that exact ticket, records it, and survives a re-read', async () => {
    await accept(acme, created('U-1'));
    const before = await ticketOf(acme, 'U-1');
    const at = new Date().toISOString();
    await accept(acme, updated('U-1', {}, at));
    const t = await ticketOf(acme, 'U-1');
    expect([t.id, t.number]).toEqual([before.id, before.number]);
    expect([t.subject, t.description, t.category, t.priority, t.module]).toEqual(['Orders missing on Instagram', 'No Instagram orders since 9am', 'INTEGRATION', 'URGENT', 'Messages']);
    expect(t.sourceUpdatedAt?.toISOString()).toBe(at);
    expect(await prisma.ticket.count({ where: { installationId: acme.id } })).toBe(1);
    const history = await prisma.activity.findMany({ where: { ticketId: t.id }, select: { type: true, actorType: true } });
    expect(history).toEqual(expect.arrayContaining([{ type: 'TICKET_UPDATED', actorType: 'CUSTOMER' }, { type: 'PRIORITY_CHANGED', actorType: 'CUSTOMER' }]));
    // What staff see through the API is the stored record.
    const shown = (await admin.get(`/tickets/${t.number}`)).body;
    expect([shown.subject, shown.priority, shown.deletedAt]).toEqual(['Orders missing on Instagram', 'URGENT', null]);
  });

  it('applies a repeat of the same event ID only once', async () => {
    await accept(acme, created('U-2'));
    const e = updated('U-2', { subject: 'First edit' });
    expect((await accept(acme, e)).duplicate).toBe(false);
    await prisma.ticket.update({ where: { id: (await ticketOf(acme, 'U-2')).id }, data: { subject: 'Changed meanwhile' } });
    expect((await accept(acme, e)).duplicate).toBe(true);
    expect((await ticketOf(acme, 'U-2')).subject).toBe('Changed meanwhile');
  });

  it('ignores an older edit that arrives after a newer one', async () => {
    await accept(acme, created('U-3'));
    await accept(acme, updated('U-3', { subject: 'Newer' }, '2026-12-10T10:00:00.000Z'));
    await accept(acme, updated('U-3', { subject: 'Older' }, '2026-12-10T09:00:00.000Z'));
    expect((await ticketOf(acme, 'U-3')).subject).toBe('Newer');
  });

  it('changes nothing when the values are the same', async () => {
    await accept(acme, created('U-4'));
    const t = await ticketOf(acme, 'U-4');
    await accept(acme, updated('U-4', { subject: t.subject, description: t.description, category: t.category, priority: t.priority, module: t.module }));
    expect(await prisma.activity.count({ where: { ticketId: t.id, type: { in: ['TICKET_UPDATED', 'PRIORITY_CHANGED'] } } })).toBe(0);
  });

  it('waits for a ticket.created it arrives before, then applies', async () => {
    const early = updated('U-5', { subject: 'Edited early' });
    expect((await send(acme, early)).status).toBe(202);
    await processDue(10);
    const waiting = await eventOf(acme, early.id);
    expect([waiting.status, waiting.lastError]).toEqual(['PENDING', 'No ticket with this ID has arrived from this installation.']);
    await accept(acme, created('U-5'));
    await prisma.inboundEvent.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await drain();
    expect((await ticketOf(acme, 'U-5')).subject).toBe('Edited early');
    expect((await eventOf(acme, early.id)).status).toBe('DONE');
  });

  it("never touches another installation's ticket with the same ID", async () => {
    await accept(acme, created('SHARED-1'));
    const e = updated('SHARED-1', { subject: 'From Globex' });
    expect((await send(globex, e)).status).toBe(202);
    await processDue(10);
    expect((await eventOf(globex, e.id)).status).toBe('PENDING'); // no such ticket for Globex
    expect((await ticketOf(acme, 'SHARED-1')).subject).toBe('Orders missing');
    await prisma.inboundEvent.deleteMany({ where: { installationId: globex.id } });
  });

  it('refuses invalid bodies and bad signatures before storing anything', async () => {
    const before = await prisma.inboundEvent.count();
    const ok = updated('U-6');
    for (const bad of [
      { ...ok, data: { ...ok.data, companyId: 'x' } },
      { ...ok, data: { ...ok.data, category: 'NOPE' } },
      { ...ok, data: { ...ok.data, priority: 'HUGE' } },
      { ...ok, data: { ...ok.data, ticketId: undefined } },
      { ...ok, data: { ...ok.data, subject: '   ' } },
      { ...ok, data: { ...ok.data, updatedAt: 'yesterday' } },
      { ...ok, data: { ...ok.data, requester: { id: 'x' } } },
      { ...deleted('U-6'), data: { ticketId: 'U-6' } },
    ]) expect((await send(acme, bad)).status).toBe(400);
    expect((await send(acme, ok, 'cbs_wrong_secret')).status).toBe(401);
    expect(await prisma.inboundEvent.count()).toBe(before);
  });
});

describe('ticket.deleted', () => {
  it('soft-deletes: kept with its history, out of lists and counts, still opens read-only', async () => {
    await accept(acme, created('D-1'));
    const t = await ticketOf(acme, 'D-1');
    expect((await admin.post(`/tickets/${t.id}/replies`, { body: 'Looking into it' })).status).toBe(201);
    const queuesBefore = (await admin.get('/tickets/queues')).body;
    const at = new Date().toISOString();
    await accept(acme, deleted('D-1', at));

    const d = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id }, include: { replies: true, activities: true } });
    expect(d.deletedAt?.toISOString()).toBe(at);
    expect(d.replies).toHaveLength(1);
    expect(d.activities.map((a) => a.type)).toContain('TICKET_DELETED');

    const list = (await admin.get('/tickets?view=all&pageSize=100')).body;
    expect(list.items.map((x: { id: string }) => x.id)).not.toContain(t.id);
    const onlyDeleted = (await admin.get('/tickets?deleted=1')).body;
    expect(onlyDeleted.items.map((x: { id: string }) => x.id)).toContain(t.id);
    const queues = (await admin.get('/tickets/queues')).body;
    expect([queues.all, queues.deleted]).toEqual([queuesBefore.all - 1, queuesBefore.deleted + 1]);
    const customer = (await admin.get(`/customers/${t.customerId}`)).body;
    expect(customer.tickets.map((x: { id: string }) => x.id)).not.toContain(t.id);
    const dashboard = await admin.get('/dashboard');
    expect(dashboard.status).toBe(200);

    const shown = await admin.get(`/tickets/${t.number}`);
    expect([shown.status, shown.body.deletedAt]).toEqual([200, at]);
    for (const r of [
      await admin.post(`/tickets/${t.id}/replies`, { body: 'Hello?' }),
      await admin.put(`/tickets/${t.id}/status`, { status: 'IN_PROGRESS' }),
      await admin.put(`/tickets/${t.id}/priority`, { priority: 'LOW' }),
      await admin.patch(`/tickets/${t.id}`, { subject: 'Staff edit' }),
    ]) expect([r.status, r.body.error?.code]).toEqual([409, 'TICKET_DELETED']);
    expect((await admin.post(`/tickets/${t.id}/notes`, { body: 'Customer deleted it' })).status).toBe(201);
  });

  it('does nothing on a repeat, and ignores edits made after it', async () => {
    await accept(acme, created('D-2'));
    const first = deleted('D-2', '2026-12-10T10:00:00.000Z');
    await accept(acme, first);
    await accept(acme, deleted('D-2', '2026-12-10T11:00:00.000Z'));
    expect((await accept(acme, first)).duplicate).toBe(true);
    await accept(acme, updated('D-2', { subject: 'After deletion' }, '2026-12-10T12:00:00.000Z'));
    const t = await prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: acme.id, sourceTicketId: 'D-2' } }, include: { activities: true } });
    expect(t.deletedAt?.toISOString()).toBe('2026-12-10T10:00:00.000Z');
    expect(t.subject).toBe('Orders missing');
    expect(t.activities.filter((a) => a.type === 'TICKET_DELETED')).toHaveLength(1);
  });
});

describe('no echo back to SocialSell', () => {
  it('sends no update for edits or deletions SocialSell made', async () => {
    expect((await admin.patch(`/installations/${acme.id}`, { outboundUrl: 'http://127.0.0.1:9/updates' })).status).toBe(200);
    await accept(acme, created('E-1'));
    await prisma.webhookDelivery.deleteMany();
    await accept(acme, updated('E-1'));
    await accept(acme, deleted('E-1'));
    expect(await prisma.webhookDelivery.count()).toBe(0);
    await admin.patch(`/installations/${acme.id}`, { outboundUrl: null });
  });
});

describe('existing events', () => {
  it('still create, reply, close and reopen as before', async () => {
    await accept(acme, created('X-1'));
    await accept(acme, { id: eventId(), type: 'ticket.reply_added', data: { ticketId: 'X-1', replyId: 'R-1', requesterId: 'user-1', body: 'Any news?' } });
    await accept(acme, { id: eventId(), type: 'ticket.closed', data: { ticketId: 'X-1', requesterId: 'user-1' } });
    expect((await ticketOf(acme, 'X-1')).status).toBe('CLOSED');
    await accept(acme, { id: eventId(), type: 'ticket.reopened', data: { ticketId: 'X-1', requesterId: 'user-1' } });
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: (await ticketOf(acme, 'X-1')).id }, include: { replies: true } });
    expect([t.status, t.replies.length, t.deletedAt]).toEqual(['REOPENED', 1, null]);
  });
});
