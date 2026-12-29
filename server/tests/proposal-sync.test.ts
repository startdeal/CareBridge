// Proposals sent to the customer's SocialSell installation, and the customer's response coming back,
// over the real signed webhooks in both directions. SocialSell is played by a local HTTP receiver; the bodies follow
// SocialSell's own contract (Social-sell docs/carebridge-proposals.md), which its receiver validates.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { sign } from '../src/lib/crypto.ts';
import { deliverPending } from '../src/integration/worker.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeUser, prisma, reset, signIn } from './helpers.ts';

interface Creds { id: string; keyId: string; key: string; signingSecret: string }
interface Got { raw: string; timestamp: string; signature: string; body: { id: string; type: string; sequence: string; data: Record<string, any> } }

let admin: Client, managerId: string;
let acme: Creds, globex: Creds, quiet: Creds;
let got: Got[] = [];
let answer: number | ((type: string) => number) = 200;
let server: http.Server, url = '';
const companies: Record<string, string> = {};
let n = 0;

async function connect(company: string, name = 'Main') {
  companies[company] ??= (await admin.post('/companies', { name: company })).body.id;
  const r = await admin.post(`/companies/${companies[company]}/installations`, { name, ratePerMinute: 6000 });
  expect(r.status, r.text).toBe(201);
  return r.body as Creds;
}
/** SocialSell sending a signed event. */
function send(c: Creds, type: string, data: object) {
  const body = JSON.stringify({ id: `evt-prop-${++n}`, type, data }), ts = String(Math.floor(Date.now() / 1000));
  return request(app).post('/api/webhooks/socialsell').set({ 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(c.signingSecret, ts, body) }).send(body);
}
async function drainInbound() { for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return; }
async function deliver() {
  for (let i = 0; i < 50; i++) {
    await prisma.webhookDelivery.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    if (!(await deliverPending(10, 5_000))) return;
  }
}
/** A SocialSell event, processed; returns how it ended. */
async function respond(c: Creds, type: string, data: object) {
  const r = await send(c, type, data);
  expect(r.status, r.text).toBe(202);
  await drainInbound();
  return prisma.inboundEvent.findUniqueOrThrow({ where: { installationId_eventId: { installationId: c.id, eventId: r.body.eventId } }, select: { status: true, lastError: true } });
}
async function ticketFrom(c: Creds, ticketId: string, requester = 'user-1') {
  expect((await send(c, 'ticket.created', { ticketId, requester: { id: requester, name: `Shopper ${requester}`, email: `${requester}@shop.test` }, subject: `Help with ${ticketId}`, description: 'Please help' })).status).toBe(202);
  await drainInbound();
  return prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: c.id, sourceTicketId: ticketId } }, include: { customer: true } });
}
async function proposal(body: Record<string, unknown>) {
  const r = await admin.post('/proposals', { title: 'WhatsApp ordering', description: 'Take orders over WhatsApp.', estimatedPrice: 450.5, currency: 'EUR', estimatedDays: 10, internalNotes: 'SECRET-MARGIN 60%', ...body });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; number: string };
}
const setStatus = (id: string, status: string) => admin.put(`/proposals/${id}/status`, { status });
const ticketStatus = async (id: string) => (await prisma.ticket.findUniqueOrThrow({ where: { id } })).status;
const proposalOf = (id: string) => prisma.proposal.findUniqueOrThrow({ where: { id } });
const view = async (id: string) => (await admin.get(`/proposals/${id}`)).body;
const ofType = (type: string) => got.filter((g) => g.body.type === type);
const types = () => got.map((g) => g.body.type).sort();
const resend = (id: string) => admin.post(`/proposals/${id}/resend`, {});
/** What SocialSell repeats of the proposal in every action (its proposalFacts), plus its ticket when there is one. */
const facts = (p: { id: string; number: string }, ticketId?: string, amount = '450.50') => ({
  proposalId: p.id, title: 'WhatsApp ordering', description: 'Take orders over WhatsApp.', currency: 'EUR', amount, proposalNumber: p.number, version: 1,
  ...(ticketId ? { ticketId } : {}),
});
const person = { id: '5b0c2f9e-1d3a-4f6b-9c8d-7e6f5a4b3c2d', name: 'Kasun Perera', email: 'kasun@shop.test' };
const viewed = (p: { id: string; number: string }, ticketId?: string) => ({ ...facts(p, ticketId), viewedAt: new Date().toISOString(), viewedBy: person });
const decided = (p: { id: string; number: string }, decision: 'ACCEPTED' | 'REJECTED', ticketId?: string, extra: Record<string, unknown> = {}) =>
  ({ ...facts(p, ticketId), decision, decidedAt: new Date().toISOString(), decidedBy: person, ...extra });
/** SocialSell's amount rule (proposal-carebridge.js `money`). */
const SS_AMOUNT = /^\d{1,14}(\.\d{1,4})?$/;

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  managerId = (await makeUser('Mo Manager', R.manager.id)).id;
  server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { raw += c; });
    req.on('end', () => {
      got.push({ raw, timestamp: String(req.headers['x-carebridge-timestamp']), signature: String(req.headers['x-carebridge-signature']), body: JSON.parse(raw) as Got['body'] });
      const body = JSON.parse(raw) as Got['body'];
      const code = typeof answer === 'function' ? answer(body.type) : answer;
      res.writeHead(code, { 'content-type': 'application/json' });
      // Like SocialSell's receiver: a refusal names the problem.
      res.end(code === 200 ? '{"received":true}' : JSON.stringify({ error: { code: code === 400 ? 'proposal_invalid' : 'unavailable', message: code === 400 ? 'The proposal is not valid: data.amount: Invalid input.' : 'receiver is down' } }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/carebridge/updates`;
  acme = await connect('Acme');
  globex = await connect('Globex');
  quiet = await connect('Quiet Co'); // never given an update address
  for (const c of [acme, globex]) expect((await admin.patch(`/installations/${c.id}`, { outboundUrl: url })).status).toBe(200);
});
afterAll(async () => { server.closeAllConnections(); await new Promise((ok) => server.close(ok)); });
beforeEach(async () => { await deliver(); got = []; answer = 200; });

describe('sending a proposal to SocialSell', () => {
  it('delivers a ticket proposal in SocialSell\'s fields, signed, never with internal notes; the ticket follows', async () => {
    const t = await ticketFrom(acme, 'T-1');
    const service = (await admin.post('/services', { name: 'WhatsApp channel', description: 'x' })).body.id as string;
    await deliver(); got = []; // the service itself, for the catalogue
    const p = await proposal({ customerId: t.customerId, ticketId: t.id, serviceId: service });
    await deliver();
    expect(got).toHaveLength(0); // drafts stay private
    expect((await setStatus(p.id, 'SENT')).status).toBe(200);
    expect(await ticketStatus(t.id)).toBe('PROPOSAL_SENT');
    await deliver();
    expect(types()).toEqual(['proposal.sent', 'ticket.status.updated']);
    const sent = ofType('proposal.sent')[0]!;
    expect(sent.signature.split(',').map((x) => x.trim())).toContain(sign(acme.signingSecret, sent.timestamp, sent.raw));
    expect(sent.body.data).toMatchObject({
      proposalId: p.id, proposalNumber: p.number, ticketId: t.id, ticketNumber: t.number, externalTicketId: 'T-1', requesterId: 'user-1',
      title: 'WhatsApp ordering', description: 'Take orders over WhatsApp.', currency: 'EUR', amount: '450.50',
      delivery: { estimatedDays: 10 }, service: 'WhatsApp channel', sentBy: { type: 'agent', name: 'Ada Admin' },
    });
    // SocialSell requires amount as a decimal string or number, and reads no CareBridge-only price field.
    expect(sent.body.data.amount).toMatch(SS_AMOUNT);
    expect(sent.body.data).not.toHaveProperty('estimatedPrice');
    expect(sent.body.data).not.toHaveProperty('internalNotes');
    expect(sent.raw).not.toContain('SECRET-MARGIN');
    const s = (await view(p.id)).socialSell;
    expect(s).toMatchObject({ connected: true, installation: { name: 'Main', canReceive: true }, viewedAt: null, decision: null });
    expect(s.deliveries[0]).toMatchObject({ type: 'proposal.sent', status: 'DELIVERED' });
  });

  it('sends to the customer\'s own installation only, with or without one of their SocialSell tickets', async () => {
    const t = await ticketFrom(acme, 'T-2', 'user-2');
    await ticketFrom(globex, 'G-1', 'user-2'); // the same ID in another company is someone else
    const p = await proposal({ customerId: t.customerId, estimatedDays: null });
    // Without a ticket it is standalone: the client is named by requesterId, and no ticket field is sent.
    expect((await setStatus(p.id, 'SENT')).status).toBe(200);
    await deliver();
    expect(types()).toEqual(['proposal.sent']);
    expect(got[0]!.body.data).toMatchObject({ proposalId: p.id, standalone: true, requesterId: 'user-2', amount: '450.50', currency: 'EUR' });
    for (const k of ['ticketId', 'ticketNumber', 'externalTicketId']) expect(got[0]!.body.data).not.toHaveProperty(k);
    expect((await view(p.id)).socialSell).toMatchObject({ connected: true, notShown: false });
    // A ticket made in CareBridge is unknown to SocialSell, so it is not named there.
    const own = (await admin.post('/tickets', { customerId: t.customerId, subject: 'Logged by phone', description: 'x' })).body.id as string;
    await setStatus(p.id, 'DRAFT');
    await admin.patch(`/proposals/${p.id}`, { ticketId: own });
    await setStatus(p.id, 'SENT');
    await deliver();
    expect(ofType('proposal.withdrawn')[0]!.body.data).toMatchObject({ proposalId: p.id, standalone: true, requesterId: 'user-2' });
    expect(ofType('proposal.sent')[1]!.body.data).toMatchObject({ proposalId: p.id, standalone: true });
    expect(ofType('proposal.sent')[1]!.body.data).not.toHaveProperty('ticketId');
    // One of their SocialSell tickets is.
    await setStatus(p.id, 'DRAFT');
    expect((await admin.patch(`/proposals/${p.id}`, { ticketId: t.id })).status).toBe(200);
    expect((await setStatus(p.id, 'SENT')).status).toBe(200);
    got = [];
    await deliver();
    got = ofType('proposal.sent');
    expect(got).toHaveLength(1);
    expect(got[0]!.body.data).toMatchObject({ proposalId: p.id, requesterId: 'user-2', externalTicketId: 'T-2', amount: '450.50', currency: 'EUR' });
    expect(got[0]!.body.data).not.toHaveProperty('standalone');
    expect(got[0]!.body.data).not.toHaveProperty('delivery');
    expect(got[0]!.signature.split(',').map((x) => x.trim())).toContain(sign(acme.signingSecret, got[0]!.timestamp, got[0]!.raw));
  });

  it('cannot be delivered to another company, even by a bug: the database refuses it', async () => {
    const t = await ticketFrom(acme, 'T-4', 'user-4');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    const d = await prisma.webhookDelivery.findFirstOrThrow({ where: { installationId: acme.id, event: { proposalId: p.id } } });
    await expect(prisma.webhookDelivery.create({ data: { eventId: d.eventId, installationId: globex.id } })).rejects.toThrow(/not about a ticket from this installation/);
    await expect(prisma.webhookDelivery.update({ where: { id: d.id }, data: { installationId: globex.id } })).rejects.toThrow(/not about a ticket from this installation/);
  });

  it('sends nothing for customers added in CareBridge, and says so to staff', async () => {
    const c = (await admin.post('/customers', { name: 'Walk-in', email: 'walkin@shop.test' })).body.id as string;
    const p = await proposal({ customerId: c, estimatedPrice: null });
    expect((await setStatus(p.id, 'SENT')).body.error.code).toBe('PROPOSAL_INCOMPLETE'); // a final quotation has a price, for everyone
    await admin.patch(`/proposals/${p.id}`, { estimatedPrice: 450.5 });
    expect((await setStatus(p.id, 'SENT')).status).toBe(200);
    await deliver();
    expect(got).toHaveLength(0);
    expect((await view(p.id)).socialSell).toMatchObject({ connected: false, deliveries: [] });
  });

  it('queues nothing while the installation has no update address, and shows why', async () => {
    const t = await ticketFrom(quiet, 'Q-1');
    const p = await proposal({ customerId: t.customerId });
    await setStatus(p.id, 'SENT');
    expect(await prisma.webhookDelivery.count({ where: { installationId: quiet.id } })).toBe(0);
    expect((await view(p.id)).socialSell).toMatchObject({ connected: true, installation: { canReceive: false } });
  });

  it('will not send SocialSell a proposal without a price or description, and changes nothing', async () => {
    const t = await ticketFrom(acme, 'T-5', 'user-5');
    for (const missing of [{ estimatedPrice: null }, { description: '' }]) {
      const p = await proposal({ customerId: t.customerId, ticketId: t.id, ...missing });
      const r = await setStatus(p.id, 'SENT');
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('PROPOSAL_INCOMPLETE');
      expect((await proposalOf(p.id)).status).toBe('DRAFT');
    }
    expect(await ticketStatus(t.id)).toBe('NEW');
    await deliver();
    expect(ofType('proposal.sent')).toHaveLength(0);
  });

  it('shows why SocialSell refused a delivery, retries it, and never holds up the ticket\'s own updates', async () => {
    const t = await ticketFrom(acme, 'T-3', 'user-3');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    answer = (type) => (type === 'proposal.sent' ? 400 : 200);
    await setStatus(p.id, 'SENT');
    await deliverPending(10, 5_000);
    const d = (await view(p.id)).socialSell.deliveries[0];
    expect(d).toMatchObject({ type: 'proposal.sent', status: 'PENDING', attempts: 1 });
    expect(d.lastError).toBe('The server answered 400: The proposal is not valid: data.amount: Invalid input.');
    // The ticket's status change was delivered even though the proposal is still being retried.
    expect(ofType('ticket.status.updated')).toHaveLength(1);
    answer = 200;
    await deliver();
    expect((await view(p.id)).socialSell.deliveries[0].status).toBe('DELIVERED');
  });
});

describe('sending existing proposals again', () => {
  it('delivers one marked as sent before proposals reached SocialSell, without changing it or its ticket', async () => {
    const t = await ticketFrom(acme, 'T-30', 'user-30');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    // As such a proposal is stored: sent, but nothing was ever queued for it.
    await prisma.proposal.update({ where: { id: p.id }, data: { status: 'SENT', sentAt: new Date() } });
    await prisma.ticket.update({ where: { id: t.id }, data: { status: 'PROPOSAL_SENT' } });
    expect((await view(p.id)).socialSell.deliveries).toEqual([]);
    const before = await prisma.activity.count({ where: { proposalId: p.id } });
    const r = await resend(p.id);
    expect(r.status, r.text).toBe(200);
    await deliver();
    expect(types()).toEqual(['proposal.sent']);
    expect(got[0]!.body.data).toMatchObject({ proposalId: p.id, externalTicketId: 'T-30', amount: '450.50' });
    expect((await proposalOf(p.id)).status).toBe('SENT');
    expect(await ticketStatus(t.id)).toBe('PROPOSAL_SENT');
    expect(await prisma.activity.count({ where: { proposalId: p.id } })).toBe(before);
    expect(await prisma.auditLog.count({ where: { action: 'proposal.resend', entityId: p.id } })).toBe(1);
  });

  it('replaces a copy that is still being retried, so the new one is not held up behind it', async () => {
    const t = await ticketFrom(acme, 'T-31', 'user-31');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    answer = 400;
    await setStatus(p.id, 'SENT');
    await deliverPending(10, 5_000);
    answer = 200;
    got = [];
    expect((await resend(p.id)).body).toMatchObject({ ok: true, replaced: 1 });
    await deliver();
    expect(types().filter((x) => x.startsWith('proposal.'))).toEqual(['proposal.sent']); // only the new copy
    const ds = (await view(p.id)).socialSell.deliveries;
    expect(ds.map((d: { status: string }) => d.status)).toEqual(['DELIVERED', 'FAILED']);
    expect(ds[1].lastError).toBe('Replaced by a new copy sent by Ada Admin');
    // Each copy carries the same proposalId, so SocialSell updates its one proposal rather than adding another.
    expect(new Set(ofType('proposal.sent').map((g) => g.body.data.proposalId))).toEqual(new Set([p.id]));
  });

  it('only sends again a proposal that is waiting for a connected customer', async () => {
    const t = await ticketFrom(acme, 'T-32', 'user-32');
    const draft = await proposal({ customerId: t.customerId });
    expect((await resend(draft.id)).body.error.code).toBe('PROPOSAL_NOT_OPEN');
    const c = (await admin.post('/customers', { name: 'Walk-in 2', email: 'walkin2@shop.test' })).body.id as string;
    const manual = await proposal({ customerId: c });
    await setStatus(manual.id, 'SENT');
    expect((await resend(manual.id)).body.error.code).toBe('NOT_CONNECTED');
    await deliver();
    expect(got).toHaveLength(0);
  });
});

describe('the customer\'s response from SocialSell', () => {
  it('records a view once per sending, by the person who opened it, without changing anything else', async () => {
    const t = await ticketFrom(acme, 'T-10', 'user-10');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    for (let i = 0; i < 2; i++) expect((await respond(acme, 'proposal.viewed', viewed(p, 'T-10'))).status).toBe('DONE');
    const seen = await prisma.activity.findMany({ where: { proposalId: p.id, type: 'PROPOSAL_VIEWED' } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.actorName).toBe('Kasun Perera');
    expect((await proposalOf(p.id)).status).toBe('SENT');
    expect(await ticketStatus(t.id)).toBe('PROPOSAL_SENT');
    expect((await view(p.id)).socialSell.viewedAt).not.toBeNull();
  });

  it('accepts: the proposal, its ticket, staff notifications and SocialSell all follow; a repeat does nothing', async () => {
    const t = await ticketFrom(acme, 'T-11', 'user-11');
    await prisma.customer.update({ where: { id: t.customerId }, data: { accountManagerId: managerId } });
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    await deliver();
    got = [];
    expect((await respond(acme, 'proposal.accepted', decided(p, 'ACCEPTED', 'T-11', { note: 'Please start next week.' }))).status).toBe('DONE');
    expect((await prisma.activity.findFirstOrThrow({ where: { proposalId: p.id, type: 'PROPOSAL_FEEDBACK' } })).summary).toBe(`Customer's note on accepting ${p.number}: Please start next week.`);
    const after = await proposalOf(p.id);
    expect(after.status).toBe('ACCEPTED');
    expect(after.decidedAt).not.toBeNull();
    expect(await ticketStatus(t.id)).toBe('IN_PROGRESS');
    expect(await prisma.notification.count({ where: { proposalId: p.id, type: 'PROPOSAL_ACCEPTED' } })).toBeGreaterThan(0);
    await deliver();
    expect(types()).toEqual(['ticket.status.updated']); // SocialSell already has the decision
    expect(got[0]!.body.data).toMatchObject({ newStatus: 'IN_PROGRESS', updatedBy: { type: 'customer', name: 'Kasun Perera' } });
    expect((await view(p.id)).socialSell.decision).toMatchObject({ status: 'ACCEPTED', by: 'customer', name: 'Kasun Perera' });
    got = [];
    expect((await respond(acme, 'proposal.accepted', decided(p, 'ACCEPTED', 'T-11'))).status).toBe('DONE');
    await deliver();
    expect(got).toHaveLength(0);
  });

  it('rejects with the customer\'s note, minus anything that looks like a key', async () => {
    const t = await ticketFrom(acme, 'T-12', 'user-12');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    expect((await respond(acme, 'proposal.rejected', decided(p, 'REJECTED', 'T-12', { note: 'Too expensive. password: hunter22' }))).status).toBe('DONE');
    expect((await proposalOf(p.id)).status).toBe('REJECTED');
    expect(await ticketStatus(t.id)).toBe('UNDER_REVIEW');
    const note = await prisma.activity.findFirstOrThrow({ where: { proposalId: p.id, type: 'PROPOSAL_FEEDBACK' } });
    expect(note.summary).toContain('Too expensive.');
    expect(note.summary).not.toContain('hunter22');
  });

  it('accepts a decision on a proposal with no ticket, from its own client only', async () => {
    const t = await ticketFrom(acme, 'T-14', 'user-14');
    const p = await proposal({ customerId: t.customerId });
    await setStatus(p.id, 'SENT');
    expect((await respond(acme, 'proposal.accepted', { ...decided(p, 'ACCEPTED'), requesterId: 'user-10' })).lastError).toContain('different person');
    expect((await respond(acme, 'proposal.viewed', { ...viewed(p), requesterId: 'user-14' })).status).toBe('DONE');
    expect((await respond(acme, 'proposal.accepted', decided(p, 'ACCEPTED', 'T-14'))).lastError).toContain('not sent for this ticket');
    expect((await respond(acme, 'proposal.accepted', { ...decided(p, 'ACCEPTED'), requesterId: 'user-14' })).status).toBe('DONE');
    expect((await proposalOf(p.id)).status).toBe('ACCEPTED');
    expect(await ticketStatus(t.id)).toBe('NEW'); // their ticket has nothing to do with it
  });

  it('refuses other companies, other tickets and people, unsent, closed and changed proposals, changing nothing', async () => {
    const t = await ticketFrom(acme, 'T-13', 'user-13');
    const sent = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(sent.id, 'SENT');
    const draft = await proposal({ customerId: t.customerId });
    expect(await respond(globex, 'proposal.accepted', decided(sent, 'ACCEPTED', 'T-13'))).toMatchObject({ status: 'FAILED', lastError: expect.stringContaining('No proposal') });
    expect((await respond(acme, 'proposal.accepted', decided(sent, 'ACCEPTED', 'T-other'))).lastError).toContain('not sent for this ticket');
    expect((await respond(acme, 'proposal.accepted', { ...decided(sent, 'ACCEPTED', 'T-13'), requesterId: 'someone-else' })).lastError).toContain('different person');
    expect((await respond(acme, 'proposal.accepted', decided(draft, 'ACCEPTED'))).status).toBe('FAILED');
    expect((await respond(acme, 'proposal.viewed', { ...viewed(sent), proposalId: 'no-such-id' })).status).toBe('FAILED');
    // A price the customer was not shown is not accepted.
    expect((await respond(acme, 'proposal.accepted', decided(sent, 'ACCEPTED', 'T-13', { amount: '999.00' }))).lastError).toContain('changed after the customer saw it');
    expect((await proposalOf(sent.id)).status).toBe('SENT');
    expect((await proposalOf(draft.id)).status).toBe('DRAFT');
    expect((await setStatus(sent.id, 'CANCELLED')).status).toBe(200);
    const late = await respond(acme, 'proposal.accepted', decided(sent, 'ACCEPTED', 'T-13'));
    expect(late).toMatchObject({ status: 'FAILED', lastError: expect.stringContaining('cancelled') });
    expect((await proposalOf(sent.id)).status).toBe('CANCELLED');
  });

  it('refuses malformed responses at the door', async () => {
    const p = { id: 'x', number: 'SP-1' };
    expect((await send(acme, 'proposal.accepted', { title: 'no id' })).status).toBe(400);
    expect((await send(acme, 'proposal.accepted', { ...decided(p, 'ACCEPTED'), price: 1 })).status).toBe(400);
    expect((await send(acme, 'proposal.accepted', decided(p, 'REJECTED'))).status).toBe(400);
    expect((await send(acme, 'proposal.rejected', { ...decided(p, 'REJECTED'), amount: 'lots' })).status).toBe(400);
  });
});

describe('staff decisions and ticket status', () => {
  it('keeps manual decisions and shows they were recorded by staff; each status change reaches SocialSell in order', async () => {
    const t = await ticketFrom(acme, 'T-20', 'user-20');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    await deliver();
    got = [];
    expect((await setStatus(p.id, 'ACCEPTED')).status).toBe(200);
    expect(await ticketStatus(t.id)).toBe('IN_PROGRESS');
    for (const s of ['IN_PROGRESS', 'DELIVERED']) expect((await setStatus(p.id, s)).status).toBe(200);
    await deliver();
    // SocialSell hears each change staff make, in order, without internal notes; the ticket's status follows too.
    expect(types()).toEqual(['proposal.status.updated', 'proposal.status.updated', 'proposal.status.updated', 'ticket.status.updated']);
    expect(ofType('proposal.status.updated').map((g) => [g.body.data.previousStatus, g.body.data.status])).toEqual([['SENT', 'ACCEPTED'], ['ACCEPTED', 'IN_PROGRESS'], ['IN_PROGRESS', 'DELIVERED']]);
    expect(ofType('proposal.status.updated')[0]!.body.data).toMatchObject({ proposalId: p.id, ticketId: t.id, externalTicketId: 'T-20', requesterId: 'user-20', updatedBy: { type: 'agent', name: 'Ada Admin' } });
    expect(got.map((g) => g.raw).join('')).not.toContain('SECRET-MARGIN');
    expect((await view(p.id)).socialSell.decision).toMatchObject({ status: 'ACCEPTED', by: 'staff', name: 'Ada Admin' });
    // A later customer decision the other way is refused, so the two cannot disagree silently.
    expect((await respond(acme, 'proposal.rejected', decided(p, 'REJECTED', 'T-20'))).lastError).toContain('can no longer be rejected');
  });

  it('withdraws in SocialSell when a sent proposal goes back to draft or is cancelled; the ticket is released unless another is out', async () => {
    const t = await ticketFrom(acme, 'T-21', 'user-21');
    const a = await proposal({ customerId: t.customerId, ticketId: t.id, title: 'A' });
    const b = await proposal({ customerId: t.customerId, ticketId: t.id, title: 'B' });
    await setStatus(a.id, 'SENT');
    await setStatus(b.id, 'SENT');
    await setStatus(a.id, 'DRAFT');
    expect(await ticketStatus(t.id)).toBe('PROPOSAL_SENT'); // B is still out
    await setStatus(b.id, 'CANCELLED');
    expect(await ticketStatus(t.id)).toBe('UNDER_REVIEW');
    await deliver();
    const withdrawn = ofType('proposal.withdrawn').map((g) => g.body.data);
    // Two proposals are delivered independently (order is kept per proposal), so either may arrive first.
    expect(withdrawn.map((d) => d.proposalId).sort()).toEqual([a.id, b.id].sort());
    expect(withdrawn.find((d) => d.proposalId === a.id)).toMatchObject({ externalTicketId: 'T-21', ticketId: t.id, withdrawnBy: { type: 'agent', name: 'Ada Admin' } });
    // Sending again after an edit sends the new version, and the ticket moves back.
    got = [];
    expect((await admin.patch(`/proposals/${a.id}`, { estimatedPrice: 300 })).status).toBe(200);
    await setStatus(a.id, 'SENT');
    expect(await ticketStatus(t.id)).toBe('PROPOSAL_SENT');
    await deliver();
    expect(ofType('proposal.sent')[0]!.body.data).toMatchObject({ proposalId: a.id, amount: '300.00' });
    // Cancelling after the customer decided sends nothing: SocialSell keeps their decision.
    got = [];
    await setStatus(a.id, 'ACCEPTED');
    await setStatus(a.id, 'CANCELLED');
    await deliver();
    expect(ofType('proposal.withdrawn')).toHaveLength(0);
  });

  it('delivers each proposal\'s updates in order, even after a failed attempt', async () => {
    const t = await ticketFrom(acme, 'T-22', 'user-22');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    answer = 500;
    await setStatus(p.id, 'SENT');
    await setStatus(p.id, 'DRAFT');
    await deliverPending(10, 5_000);
    answer = 200;
    got = [];
    await deliver();
    const mine = got.filter((g) => g.body.type.startsWith('proposal.'));
    expect(mine.map((g) => g.body.type)).toEqual(['proposal.sent', 'proposal.withdrawn']);
    expect(Number(mine[0]!.body.sequence)).toBeLessThan(Number(mine[1]!.body.sequence));
  });

  it('revises a decided proposal as a new one, which SocialSell shows; the decided one stays as it is', async () => {
    const t = await ticketFrom(acme, 'T-23', 'user-23');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    expect((await respond(acme, 'proposal.rejected', decided(p, 'REJECTED', 'T-23'))).status).toBe('DONE');
    expect((await view(p.id)).socialSell.decided).toBe(true);
    await deliver();
    got = [];
    // Two clicks at once make one new version.
    const [a, b] = await Promise.all([setStatus(p.id, 'DRAFT'), setStatus(p.id, 'DRAFT')]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.id).toBe(b.body.id);
    expect(a.body.id).not.toBe(p.id);
    expect([a.body.created, b.body.created].sort()).toEqual([false, true]);
    expect(await proposalOf(p.id)).toMatchObject({ status: 'REJECTED', number: p.number });
    const next = await proposalOf(a.body.id);
    expect(next).toMatchObject({ status: 'DRAFT', ticketId: t.id, customerId: t.customerId, title: 'WhatsApp ordering', currency: 'EUR', estimatedDays: 10, internalNotes: 'SECRET-MARGIN 60%', sentAt: null });
    expect(Number(next.estimatedPrice)).toBe(450.5);
    await deliver();
    expect(got.filter((g) => g.body.type.startsWith('proposal.'))).toHaveLength(0); // the customer decided: nothing to take back
    await admin.patch(`/proposals/${next.id}`, { estimatedPrice: 300 });
    expect((await setStatus(next.id, 'SENT')).status).toBe(200);
    await deliver();
    expect(ofType('proposal.sent').map((g) => [g.body.data.proposalId, g.body.data.amount])).toEqual([[next.id, '300.00']]);
    expect((await respond(acme, 'proposal.accepted', decided(next, 'ACCEPTED', 'T-23', { amount: '300.00' }))).status).toBe('DONE');
    // Once that version is out, revising the first again makes another.
    expect((await setStatus(p.id, 'DRAFT')).body).toMatchObject({ created: true });
  });

  it('takes the old offer back in SocialSell when staff recorded the rejection; others go back to draft as before', async () => {
    const t = await ticketFrom(acme, 'T-24', 'user-24');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    await setStatus(p.id, 'REJECTED');
    await deliver();
    got = [];
    const r = await setStatus(p.id, 'DRAFT');
    expect(r.body.created).toBe(true);
    await deliver();
    expect(ofType('proposal.withdrawn').map((g) => g.body.data.proposalId)).toEqual([p.id]);
    // Never in SocialSell: the same proposal is changed.
    const c = (await admin.post('/customers', { name: 'Walk-in Three', email: 'walkin3@shop.test' })).body.id as string;
    const own = await proposal({ customerId: c });
    await setStatus(own.id, 'SENT');
    await setStatus(own.id, 'REJECTED');
    expect((await setStatus(own.id, 'DRAFT')).body).toMatchObject({ id: own.id, created: false });
    expect((await proposalOf(own.id)).status).toBe('DRAFT');
  });

  it('withdraws a sent proposal when it is deleted, before saying it was deleted', async () => {
    const t = await ticketFrom(acme, 'T-25', 'user-25');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    await deliver();
    got = [];
    const r = await admin.delete(`/proposals/${p.id}`).send({ confirm: true });
    expect(r.status, r.text).toBeLessThan(300);
    await deliver();
    expect(got.map((g) => g.body.type).filter((x) => x.startsWith('proposal.'))).toEqual(['proposal.withdrawn', 'proposal.deleted']);
  });

  it('tells Admins and the author when the customer\'s decision could not be recorded', async () => {
    const t = await ticketFrom(acme, 'T-26', 'user-26');
    const p = await proposal({ customerId: t.customerId, ticketId: t.id });
    await setStatus(p.id, 'SENT');
    await prisma.notification.deleteMany({ where: { type: 'INTEGRATION_FAILED' } });
    for (let i = 0; i < 2; i++) expect((await respond(acme, 'proposal.accepted', decided(p, 'ACCEPTED', 'T-26', { amount: '1.00' }))).status).toBe('FAILED');
    const told = await prisma.notification.findMany({ where: { type: 'INTEGRATION_FAILED' }, include: { user: true } });
    expect(told).toEqual([expect.objectContaining({ title: `Customer's acceptance of ${p.number} was not recorded`, proposalId: p.id, user: expect.objectContaining({ name: 'Ada Admin' }) })]); // once, though it failed twice
    // Another company naming this proposal learns nothing, and neither does the notice.
    await respond(globex, 'proposal.accepted', decided(p, 'ACCEPTED', 'T-26'));
    expect((await prisma.notification.findFirstOrThrow({ where: { type: 'INTEGRATION_FAILED', id: { not: told[0]!.id } } }))).toMatchObject({ proposalId: null, customerId: null, title: 'A SocialSell update failed' });
  });
});
