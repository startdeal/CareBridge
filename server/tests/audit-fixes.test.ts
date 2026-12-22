// Fixes from the application audit: private webhook addresses written as IPv6, who may change a customer's account
// manager, internal proposal history, the "needs your reply" list, report counts and follow-up reminders.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Permission } from '@sscc/shared';
import { config } from '../src/config.ts';
import { isBlockedLiteral } from '../src/integration/worker.ts';
import { sendDueCustomerFollowUps } from '../src/services/customer-follow-ups.ts';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

const DEV: Permission[] = ['dashboard.view', 'reports.view', 'tickets.view', 'tickets.reply', 'tickets.change_status', 'tickets.edit'];
let admin: Client, editor: Client, dev: Client, viewer: Client;
let adminId = '', editorId = '', devId = '', customerId = '';

beforeAll(async () => {
  const R = await reset();
  const a = await makeUser('Ada Admin', R.admin.id); adminId = a.id; admin = await signIn(a);
  // Can edit the customers they see, but not see every customer.
  const e = await makeUser('Eli Editor', (await makeRole('Editor', ['customers.view', 'customers.edit', 'tickets.view'])).id); editorId = e.id; editor = await signIn(e);
  const d = await makeUser('Dev Dana', (await admin.post('/roles', { name: 'Developer', description: '', type: 'DEVELOPER', permissions: DEV })).body.id); devId = d.id; dev = await signIn(d);
  // Sees every proposal and its payments, but may not read internal notes.
  viewer = await signIn(await makeUser('Val Viewer', (await makeRole('Viewer', ['services.view', 'customers.view', 'customers.view_all', 'tickets.view', 'tickets.view_all'])).id));
  customerId = (await admin.post('/customers', { name: 'Riya Shopper', email: 'riya@shop.test' })).body.id;
});

describe('webhook addresses', () => {
  it('blocks private and loopback IP addresses written in the URL, IPv6 in brackets included', async () => {
    const saved = config.allowPrivateWebhooks;
    config.allowPrivateWebhooks = false;
    try {
      for (const h of ['[::1]', '[::ffff:7f00:1]', '[::ffff:127.0.0.1]', '[fd00::1]', '[fe80::1]', '127.0.0.1', '10.1.2.3', '192.168.1.5', '169.254.169.254']) expect(isBlockedLiteral(new URL(`https://${h}/x`).hostname), h).toBe(true);
      for (const h of ['[2606:4700:4700::1111]', '93.184.216.34', 'example.com']) expect(isBlockedLiteral(new URL(`https://${h}/x`).hostname), h).toBe(false);
      for (const url of ['https://[::1]/hook', 'https://[::ffff:7f00:1]:8443/hook', 'https://127.0.0.1/hook']) {
        const r = await admin.post('/settings/webhooks', { name: 'Internal', url, events: ['ticket.created'] });
        expect(r.status, url).toBe(400);
        expect(r.body.error.details.url).toMatch(/private or local network/);
      }
      expect((await admin.post('/settings/webhooks', { name: 'Public', url: 'https://hooks.example.com/in', events: ['ticket.created'] })).status).toBe(201);
    } finally {
      config.allowPrivateWebhooks = saved;
    }
  });
});

describe('account managers', () => {
  it('offers only people who can be account managers', async () => {
    expect((await editor.get('/customers/managers')).status).toBe(403); // only an Admin chooses one
    const names = (await admin.get('/customers/managers')).body.map((u: { name: string }) => u.name);
    expect(names).toEqual(expect.arrayContaining(['Ada Admin', 'Eli Editor', 'Val Viewer']));
    expect(names).not.toContain('Dev Dana'); // no customers.view: the server would refuse them
  });

  it('only an Admin may change it, so nobody can hand themselves a customer', async () => {
    // The editor sees the customer through one ticket assigned to them.
    await admin.post('/tickets', { customerId, subject: 'Login fails', description: 'Cannot log in', category: 'BUG', assigneeId: editorId });
    expect((await editor.get(`/customers/${customerId}`)).status).toBe(200);
    const r = await editor.patch(`/customers/${customerId}`, { accountManagerId: editorId });
    expect(r.status).toBe(403);
    expect(r.body.error.message).toBe('Only an administrator can choose or change a customer\'s account manager.');
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })).accountManagerId).toBeNull();
    // Other changes still work, and sending the same manager back is not a change.
    expect((await editor.patch(`/customers/${customerId}`, { phone: '+91 90000 00000', accountManagerId: null })).status).toBe(200);
    expect((await admin.patch(`/customers/${customerId}`, { accountManagerId: editorId })).status).toBe(200);
    expect((await editor.patch(`/customers/${customerId}`, { accountManagerId: editorId, plan: '' })).status).toBe(200);
  });
});

describe('proposal history', () => {
  it('leaves internal entries out for people who may not read internal notes', async () => {
    const p = (await admin.post('/proposals', { customerId, title: 'Checkout page', description: 'A custom page.', estimatedPrice: 1000, currency: 'INR' })).body;
    await prisma.activity.create({ data: { customerId, proposalId: p.id, type: 'PROPOSAL_DELETED', summary: 'Internal: SECRET-REASON', isInternal: true, actorType: 'SYSTEM', actorName: 'Test' } });
    const seen = (c: Client) => c.get(`/proposals/${p.id}`).then((r) => r.body.activity.map((h: { summary: string }) => h.summary).join('|'));
    expect(await seen(admin)).toContain('SECRET-REASON');
    const v = await viewer.get(`/proposals/${p.id}`);
    expect(v.status).toBe(200);
    expect(JSON.stringify(v.body.activity)).not.toContain('SECRET-REASON');
    expect(v.body.activity.length).toBeGreaterThan(0); // the rest of the history is still there
  });
});

describe('ticket lists and reports', () => {
  it('lists the tickets waiting for a reply, where the requester wrote last', async () => {
    const raise = async (subject: string) => (await admin.post('/tickets', { customerId, subject, description: 'Details', category: 'BUG', assigneeId: devId })).body.id as string;
    const [owed, answered, quiet] = [await raise('Owed a reply'), await raise('Answered'), await raise('No replies')];
    const reply = (ticketId: string, authorType: 'CUSTOMER' | 'USER', minutes: number) => prisma.ticketReply.create({ data: { ticketId, authorType, authorName: authorType, body: 'Hi', createdAt: new Date(Date.now() - minutes * 60_000) } });
    await reply(owed, 'USER', 10); await reply(owed, 'CUSTOMER', 5);
    await reply(answered, 'CUSTOMER', 10); await reply(answered, 'USER', 5);
    const ids = (await dev.get('/tickets?assignee=me&open=1&awaiting=reply')).body.items.map((t: { id: string }) => t.id);
    expect(ids).toEqual([owed]);
    expect(quiet).toBeTruthy();
    // The dashboard's figure counts the same tickets.
    expect((await dev.get('/dashboard/developer')).body.counts.needsReply).toBe(1);
    expect((await dev.get('/tickets?awaiting=other')).status).toBe(400);
  });

  it('counts every urgent ticket (the list shows the oldest 20) and leaves deleted tickets out of workload', async () => {
    const before = (await admin.get('/reports')).body;
    const devOpen = (r: { managers: { id: string; open: number }[] }) => r.managers.find((m) => m.id === devId)?.open ?? 0;
    for (let i = 0; i < 21; i++) await admin.post('/tickets', { customerId, subject: `Urgent ${i}`, description: 'Down', category: 'BUG', priority: 'URGENT' });
    const r = (await admin.get('/reports')).body;
    expect(r.urgentCount).toBe((before.urgentCount ?? 0) + 21);
    expect(r.urgentPending).toHaveLength(20);
    // A ticket deleted in SocialSell no longer counts towards its assignee's workload.
    const t = await prisma.ticket.findFirstOrThrow({ where: { assigneeId: devId, subject: 'No replies' } });
    await prisma.ticket.update({ where: { id: t.id }, data: { deletedAt: new Date() } });
    expect(devOpen((await admin.get('/reports')).body)).toBe(devOpen(before) - 1);
  });
});

describe('customer follow-up reminders', () => {
  it('are not held up by older follow-ups nobody can be told about', async () => {
    const orphan = await prisma.customer.create({ data: { name: 'No Manager', email: 'nomanager@shop.test' } });
    const old = new Date(Date.now() - 86_400_000);
    await prisma.customerFollowUp.createMany({ data: Array.from({ length: 205 }, () => ({ customerId: orphan.id, kind: 'RENEWAL' as const, dueAt: old, createdBy: 'Gone', createdById: null })) });
    const managed = await prisma.customer.create({ data: { name: 'Managed', email: 'managed@shop.test', accountManagerId: adminId } });
    const f = await prisma.customerFollowUp.create({ data: { customerId: managed.id, kind: 'RENEWAL', dueAt: new Date(Date.now() - 60_000), createdBy: 'Ada Admin', createdById: adminId, note: 'Call about renewal' } });
    expect(await sendDueCustomerFollowUps()).toBe(1);
    expect((await prisma.customerFollowUp.findUniqueOrThrow({ where: { id: f.id } })).remindedAt).not.toBeNull();
    expect(await prisma.notification.count({ where: { userId: adminId, type: 'CUSTOMER_FOLLOW_UP_DUE', customerId: managed.id } })).toBe(1);
    expect(await prisma.customerFollowUp.count({ where: { customerId: orphan.id, remindedAt: null } })).toBe(205); // still waiting for someone
  });
});
