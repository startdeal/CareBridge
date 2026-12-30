// Internal messages: direct conversations, groups, bulk messages, who may do what, unread counts, files, live updates,
// and that nothing of it reaches customers, tickets or SocialSell.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Permission } from '@sscc/shared';
import { config } from '../src/config.ts';
import { stopLive } from '../src/services/live.ts';
import { app, Client, makeRole, makeUser, PASSWORD, prisma, reset, signIn } from './helpers.ts';

type U = { id: string; name: string; email: string };
let R: Awaited<ReturnType<typeof reset>>;
let ada: U, mo: U, dev1: U, dev2: U, sal1: U, sal2: U, gone: U;
let admin: Client, manager: Client, d1: Client, d2: Client, s1: Client, s2: Client;
const typed = async (name: string, type: 'DEVELOPER' | 'SALES', perms: Permission[]) => prisma.role.create({ data: { name, type, permissions: { create: perms.map((permission) => ({ permission })) } } });

beforeAll(async () => {
  R = await reset();
  const developer = await typed('Developer', 'DEVELOPER', ['dashboard.view', 'tickets.view']), sales = await typed('Sales Executive', 'SALES', ['leads.view']);
  ada = await makeUser('Ada Admin', R.admin.id); mo = await makeUser('Mo Manager', R.manager.id);
  dev1 = await makeUser('Dev One', developer.id); dev2 = await makeUser('Dev Two', developer.id);
  sal1 = await makeUser('Sal One', sales.id); sal2 = await makeUser('Sal Two', sales.id);
  gone = await makeUser('Gone Dev', developer.id);
  await prisma.user.update({ where: { id: gone.id }, data: { isActive: false } });
  [admin, manager, d1, d2, s1, s2] = await Promise.all([ada, mo, dev1, dev2, sal1, sal2].map(signIn)) as [Client, Client, Client, Client, Client, Client];
});
beforeEach(async () => {
  await prisma.conversation.deleteMany({});
  await prisma.notification.deleteMany({});
  await prisma.user.updateMany({ data: { bulkMessaging: false } });
});
afterAll(stopLive);

const key = () => randomUUID();
const direct = async (c: Client, to: U) => (await c.post('/messages/direct', { userId: to.id })).body.id as string;
const say = (c: Client, id: string, body: string, o: object = {}) => c.post(`/messages/conversations/${id}/messages`, { body, clientId: key(), ...o });
const read = async (c: Client, id: string) => (await c.get(`/messages/conversations/${id}/messages`)).body as { items: { id: string; seq: number; body: string; mine: boolean; sender: { name: string }; replyTo: { body: string } | null; files: { id: string }[]; read: { by: number; of: number } | null }[]; more: boolean };
const unread = async (c: Client) => (await c.get('/messages/unread-count')).body.count as number;
const list = async (c: Client, q = '') => (await c.get(`/messages/conversations?q=${encodeURIComponent(q)}`)).body.items as { id: string; kind: string; title: string; unread: number; last: { body: string } | null }[];
const seen = (c: Client, id: string, seq: number) => c.post(`/messages/conversations/${id}/read`, { seq });
const notices = async (u: U, onlyUnread = true) => prisma.notification.findMany({ where: { userId: u.id, type: 'MESSAGE_RECEIVED', ...(onlyUnread && { readAt: null }) } });
const group = (c: Client, name: string, people: U[], o: object = {}) => c.post('/messages/groups', { name, userIds: people.map((p) => p.id), clientId: key(), ...o });
const announce = (c: Client, o: object) => c.post('/messages/announcements', { title: 'Office closed', body: 'On Friday', audience: 'EVERYONE', clientId: key(), ...o });
const allow = (u: U, allowed = true) => admin.put(`/users/${u.id}/bulk-messaging`, { allowed });
const recipients = async (id: string) => (await prisma.conversationParticipant.findMany({ where: { conversationId: id }, select: { user: { select: { name: true } } } })).map((p) => p.user.name).sort();

describe('direct messages', () => {
  it('work between any two people without a permission, with replies, sender, time and history', async () => {
    const id = await direct(s1, dev1);
    expect(await list(d1)).toEqual([]); // nothing is shown until something is written
    const first = await say(s1, id, 'Can you look at the demo?');
    expect(first.status, first.text).toBe(201);
    expect((await say(d1, id, 'Yes, today.', { replyToId: first.body.id })).status).toBe(201);
    const got = await read(s1, id);
    expect(got.items.map((m) => [m.seq, m.sender.name, m.body, m.mine, m.replyTo?.body ?? null])).toEqual([[2, 'Dev One', 'Yes, today.', false, 'Can you look at the demo?'], [1, 'Sal One', 'Can you look at the demo?', true, null]]);
    expect(got.items[0]).toMatchObject({ createdAt: expect.stringMatching(/^\d{4}-.*Z$/) });
    expect((await s1.get(`/messages/conversations/${id}`)).body).toMatchObject({ kind: 'DIRECT', title: 'Dev One', canPost: true, canManage: false, person: { role: 'Developer', isActive: true } });
    expect(await list(d1)).toEqual([expect.objectContaining({ id, title: 'Sal One', unread: 0, last: expect.objectContaining({ body: 'Yes, today.', mine: true }) })]);
  });

  it('keep one conversation per pair, whoever opens it and however often', async () => {
    const ids = await Promise.all([direct(s1, dev1), direct(d1, sal1), direct(s1, dev1), direct(d1, sal1)]);
    expect(new Set(ids).size).toBe(1);
    expect(await prisma.conversation.count()).toBe(1);
    expect(await prisma.conversationParticipant.count()).toBe(2);
  });

  it('are refused to oneself, to someone unknown or deactivated, and stay readable after a deactivation', async () => {
    expect((await s1.post('/messages/direct', { userId: sal1.id })).status).toBe(400);
    expect((await s1.post('/messages/direct', { userId: 'nobody' })).status).toBe(404);
    expect((await s1.post('/messages/direct', { userId: gone.id })).status).toBe(404);
    const id = await direct(s1, sal2);
    await say(s1, id, 'Hello');
    await prisma.user.update({ where: { id: sal2.id }, data: { isActive: false } });
    try {
      expect((await say(s1, id, 'Still there?')).status).toBe(409);
      expect((await s1.get(`/messages/conversations/${id}`)).body.canPost).toBe(false);
      expect((await read(s1, id)).items).toHaveLength(1);
    } finally { await prisma.user.update({ where: { id: sal2.id }, data: { isActive: true } }); }
  });

  it('store a message once when it is sent again, also at the same moment', async () => {
    const id = await direct(s1, dev1), clientId = key();
    const rs = await Promise.all([1, 2, 3, 4].map(() => say(s1, id, 'Only once', { clientId })));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
    expect(await unread(d1)).toBe(1);
    expect(await notices(dev1)).toHaveLength(1);
  });

  it('number messages sent at the same moment one after another, and count them all', async () => {
    const id = await direct(s1, dev1);
    await Promise.all(Array.from({ length: 12 }, (_, i) => say(i % 2 ? s1 : d1, id, `Message ${i}`)));
    expect((await read(s1, id)).items.map((m) => m.seq)).toEqual(Array.from({ length: 12 }, (_, i) => 12 - i));
  });

  it('refuse an empty or too long message, and a reply to a message of another conversation', async () => {
    const id = await direct(s1, dev1), other = (await say(s1, await direct(s1, dev2), 'Elsewhere')).body.id;
    expect((await say(s1, id, '   ')).status).toBe(400);
    expect((await say(s1, id, 'x'.repeat(5001))).status).toBe(400);
    expect((await say(s1, id, 'Hi', { clientId: 'short' })).status).toBe(400);
    expect((await say(s1, id, 'Hi', { replyToId: other })).status).toBe(400);
    expect((await read(s1, id)).items).toEqual([]);
  });

  it('page back through a long history without gaps, and open around a found message', async () => {
    const id = await direct(s1, dev1);
    await prisma.conversationMessage.createMany({ data: Array.from({ length: 95 }, (_, i) => ({ conversationId: id, seq: i + 1, senderId: sal1.id, body: i === 9 ? 'The needle' : `Line ${i + 1}`, clientId: `c${i}` })) });
    await prisma.conversation.update({ where: { id }, data: { lastSeq: 95 } });
    const all: number[] = []; let before: number | undefined, more = true;
    while (more) { const p = (await d1.get(`/messages/conversations/${id}/messages${before ? `?before=${before}` : ''}`)).body; all.push(...p.items.map((m: { seq: number }) => m.seq)); before = all.at(-1); more = p.more; }
    expect(all).toEqual(Array.from({ length: 95 }, (_, i) => 95 - i));
    const [hit] = (await d1.get('/messages/search?q=needle')).body;
    expect(hit).toMatchObject({ seq: 10, sender: 'Sal One', conversation: { id, title: 'Sal One' } });
    expect((await d1.get(`/messages/conversations/${id}/messages?around=${hit.seq}`)).body.items.map((m: { seq: number }) => m.seq)).toEqual(Array.from({ length: 30 }, (_, i) => 30 - i));
  });
});

describe('unread counts and read status', () => {
  it('count per conversation and in total, survive signing out, and clear by reading', async () => {
    const a = await direct(s1, dev1), b = await direct(admin, dev1);
    await say(s1, a, 'One'); await say(s1, a, 'Two'); await say(admin, b, 'Three');
    expect(await unread(d1)).toBe(3);
    expect(await unread(s1)).toBe(0); // one's own never count
    await d1.post('/auth/logout');
    d1 = await signIn(dev1);
    expect(await unread(d1)).toBe(3);
    expect((await list(d1)).map((c) => [c.title, c.unread])).toEqual([['Ada Admin', 1], ['Sal One', 2]]);
    expect((await read(s1, a)).items[0]!.read).toEqual({ by: 0, of: 1 });
    await seen(d1, a, 1); // only as far as was shown
    expect(await unread(d1)).toBe(2);
    expect((await read(s1, a)).items.map((m) => m.read!.by)).toEqual([0, 1]);
    await seen(d1, a, 999); // never beyond what exists
    await say(s1, a, 'Four');
    expect((await list(d1)).find((c) => c.id === a)!.unread).toBe(1);
    await seen(d1, a, 1); // never backwards
    expect((await list(d1)).find((c) => c.id === a)!.unread).toBe(1);
  });

  it('give one unread notice per conversation, linked to it, cleared by reading everything', async () => {
    const id = await direct(s1, dev1);
    await say(s1, id, 'SECRET one'); await say(s1, id, 'SECRET two');
    const [n, ...rest] = await notices(dev1);
    expect(rest).toEqual([]);
    expect(n).toMatchObject({ title: 'Sal One sent you a message', conversationId: id });
    expect(JSON.stringify(n)).not.toContain('SECRET');
    expect((await d1.get('/notifications')).body.items[0]).toMatchObject({ type: 'MESSAGE_RECEIVED', conversation: { id } });
    expect(await notices(sal1)).toEqual([]);
    await seen(d1, id, 1);
    expect(await notices(dev1)).toHaveLength(1);
    await seen(d1, id, 2);
    expect(await notices(dev1)).toEqual([]);
    await say(s1, id, 'Again');
    expect(await notices(dev1)).toHaveLength(1);
    expect(await notices(dev1, false)).toHaveLength(2);
    await say(d1, id, 'Answered without opening it first');
    expect([await unread(d1), await notices(dev1)]).toEqual([0, []]);
  });

  it('loses no unread message that arrives while the conversation is being read', async () => {
    const id = await direct(s1, dev1);
    for (let i = 0; i < 5; i++) {
      const { seq } = (await say(s1, id, `Before ${i}`)).body;
      await Promise.all([seen(d1, id, seq), say(s1, id, `Meanwhile ${i}`)]);
      expect(await unread(d1)).toBe(1);
      expect(await notices(dev1)).toHaveLength(1);
      await seen(d1, id, seq + 1);
    }
  });
});

describe('the bulk messaging permission', () => {
  const tries = (c: Client, id = 'x') => [group(c, 'Mine', [dev1]), announce(c, {}), c.patch(`/messages/groups/${id}`, { name: 'Mine' }), c.post(`/messages/groups/${id}/members`, { userIds: [dev2.id] }), c.delete(`/messages/groups/${id}/members/${dev2.id}`)];

  it('is Admin\'s, and off for everyone else until Admin allows it', async () => {
    expect((await admin.get('/auth/me')).body.permissions).toContain('messages.bulk');
    for (const c of [manager, d1, s1]) {
      expect((await c.get('/auth/me')).body.permissions).not.toContain('messages.bulk');
      for (const r of await Promise.all(tries(c))) expect(r.status).toBe(403);
    }
    expect(await prisma.conversation.count()).toBe(0);
  });

  it.each(['GENERAL', 'DEVELOPER', 'SALES'] as const)('can be given to a %s role, for groups, their management and bulk messages alike, and taken away again', async (type) => {
    const made = await admin.post('/roles', { name: `Broadcaster ${type}`, description: '', type, permissions: ['messages.bulk'] });
    expect(made.status, made.text).toBe(201);
    const roleId = made.body.id as string, u = await makeUser(`Role ${type}`, roleId), c = await signIn(u);
    expect((await admin.get('/roles')).body.find((r: { id: string }) => r.id === roleId)).toMatchObject({ permissions: ['messages.bulk'], kept: [] });
    expect((await c.get('/auth/me')).body.permissions).toEqual(['messages.bulk']);
    expect((await admin.get(`/users/${u.id}`)).body).toMatchObject({ bulkMessaging: false, role: { id: roleId, bulkMessaging: true } });
    const g = await group(c, 'Ours', [dev1]);
    expect(g.status, g.text).toBe(201);
    const id = g.body.id as string, manage = async () => [(await c.patch(`/messages/groups/${id}`, { name: 'Ours too' })).status, (await c.post(`/messages/groups/${id}/members`, { userIds: [dev2.id] })).status, (await c.delete(`/messages/groups/${id}/members/${dev2.id}`)).status, (await announce(c, {})).status];
    expect(await manage()).toEqual([200, 200, 200, 201]);
    expect((await c.get(`/messages/conversations/${id}`)).body.canManage).toBe(true);
    // Taken from the role: gone for its people at the next request; direct messages and the group itself go on.
    expect((await admin.patch(`/roles/${roleId}`, { permissions: [] })).status).toBe(200);
    expect(await manage()).toEqual([403, 403, 403, 403]);
    expect((await group(c, 'Another', [dev1])).status).toBe(403);
    expect((await say(c, id, 'Still a member')).status).toBe(201);
    expect((await say(c, await direct(c, dev1), 'Hello')).status).toBe(201);
    expect(await prisma.auditLog.findMany({ where: { entityId: roleId, action: 'role.update' }, select: { actorName: true, details: true } })).toEqual([{ actorName: 'Ada Admin', details: { added: [], removed: ['messages.bulk'] } }]);
    await prisma.user.update({ where: { id: u.id }, data: { isActive: false } });
  });

  it('counts from the role or the person: either is enough, and neither changes the other', async () => {
    const role = await makeRole('Either', []), plain = await makeRole('Neither', []), u = await makeUser('Eli Either', role.id), mate = await makeUser('Eva Either', role.id), [c, m] = await Promise.all([signIn(u), signIn(mate)]);
    const give = (on: boolean) => admin.patch(`/roles/${role.id}`, { permissions: on ? ['messages.bulk'] : [] });
    const state = async (x: Client, id: string) => { const s = (await admin.get(`/users/${id}`)).body, r = (await announce(x, {})).status; return [s.role.bulkMessaging, s.bulkMessaging, r === 201 ? 'may' : r]; };
    expect(await state(c, u.id)).toEqual([false, false, 403]);
    await allow(u);
    expect(await state(c, u.id)).toEqual([false, true, 'may']);
    expect(await state(m, mate.id)).toEqual([false, false, 403]); // only that person
    await give(true);
    expect(await state(c, u.id)).toEqual([true, true, 'may']);
    expect(await state(m, mate.id)).toEqual([true, false, 'may']); // the whole role
    await allow(u, false); // taking the person's own away leaves the role's
    expect(await state(c, u.id)).toEqual([true, false, 'may']);
    await allow(u);
    await give(false); // and taking the role's away leaves the person's own
    expect(await state(c, u.id)).toEqual([false, true, 'may']);
    expect(await state(m, mate.id)).toEqual([false, false, 403]);
    // Another role: the person's own goes with them, the role's does not.
    await give(true);
    for (const x of [u, mate]) expect((await admin.patch(`/users/${x.id}`, { roleId: plain.id })).status).toBe(200);
    expect(await state(c, u.id)).toEqual([false, true, 'may']);
    expect(await state(m, mate.id)).toEqual([false, false, 403]);
    // The team list says the same, and gives away no other permission of the role.
    expect((await admin.get('/users')).body.find((x: { id: string }) => x.id === u.id)).toMatchObject({ bulkMessaging: true, role: { id: plain.id, name: 'Neither', key: null, bulkMessaging: false } });
    expect(JSON.stringify((await admin.get('/users')).body)).not.toContain('"permission');
    await prisma.user.updateMany({ where: { id: { in: [u.id, mate.id] } }, data: { isActive: false } });
  });

  it('is put into a role by Admin alone, and nobody can hand out a role with it without having it', async () => {
    const lead = await makeUser('Lou Lead', (await makeRole('Staffing', ['users.view', 'users.create', 'users.manage'])).id), t = await signIn(lead);
    const role = await makeRole('With Bulk', ['messages.bulk']), member = await makeUser('Mia Member', role.id);
    for (const x of [t, manager, s1]) {
      expect((await x.post('/roles', { name: 'Mine', description: '', permissions: ['messages.bulk'] })).status).toBe(403);
      expect((await x.patch(`/roles/${R.manager.id}`, { permissions: ['messages.bulk'] })).status).toBe(403);
    }
    expect((await t.patch(`/users/${sal2.id}`, { roleId: role.id })).status).toBe(403);
    expect((await t.post('/users', { name: 'New One', email: 'new.one@test.dev', roleId: role.id, password: 'Another-passw0rd!' })).status).toBe(403);
    expect((await t.post(`/users/${member.id}/reset-password`, { password: 'Another-passw0rd!' })).status).toBe(403);
    expect((await t.get(`/users/${member.id}`)).body).toMatchObject({ editable: false, role: { bulkMessaging: true } });
    await prisma.user.updateMany({ where: { id: { in: [lead.id, member.id] } }, data: { isActive: false } });
  });

  it('is given and taken by Admin alone, for one person, at once, and recorded', async () => {
    expect((await allow(sal1)).status).toBe(200);
    expect((await s1.get('/auth/me')).body.permissions).toContain('messages.bulk');
    expect((await s2.get('/auth/me')).body.permissions).not.toContain('messages.bulk');
    const g = await group(s1, 'Sales talk', [sal2]);
    expect(g.status, g.text).toBe(201);
    // Having it does not let anyone pass it on, not even with the right to manage users.
    const lead = await makeUser('Tia Lead', (await makeRole('Team Lead', ['users.view', 'users.manage'])).id), t = await signIn(lead);
    await allow(lead);
    for (const c of [s1, t, manager]) expect((await c.put(`/users/${sal2.id}/bulk-messaging`, { allowed: true })).status).toBe(403);
    expect((await admin.patch(`/users/${sal2.id}`, { name: 'Sal Two', bulkMessaging: true })).status).toBe(200); // only its own endpoint changes it
    expect((await prisma.user.findUniqueOrThrow({ where: { id: sal2.id } })).bulkMessaging).toBe(false);
    await allow(sal1, false);
    for (const r of await Promise.all(tries(s1, g.body.id))) expect(r.status).toBe(403);
    expect((await say(s1, g.body.id, 'Still a member')).status).toBe(201);
    expect((await s1.get(`/messages/conversations/${g.body.id}`)).body.canManage).toBe(false);
    expect(await prisma.auditLog.findMany({ where: { action: 'user.bulk_messaging', entityId: sal1.id }, orderBy: { createdAt: 'asc' }, select: { actorName: true, details: true } })).toEqual([{ actorName: 'Ada Admin', details: { bulkMessaging: { from: false, to: true } } }, { actorName: 'Ada Admin', details: { bulkMessaging: { from: true, to: false } } }]);
    expect((await allow(ada, false)).status).toBe(409);
    expect((await admin.put('/users/nobody/bulk-messaging', { allowed: true })).status).toBe(404);
    await prisma.user.update({ where: { id: lead.id }, data: { isActive: false } });
  });

  it('protects those who have it from someone who could otherwise take over their account', async () => {
    const lead = await makeUser('Pat Lead', (await makeRole('Resetter', ['users.view', 'users.manage'])).id), t = await signIn(lead);
    const plain = await makeUser('Plain Person', (await makeRole('Nothing', [])).id);
    expect((await t.get(`/users/${plain.id}`)).body.editable).toBe(true);
    await allow(plain);
    expect((await t.get(`/users/${plain.id}`)).body).toMatchObject({ editable: false, bulkMessaging: true });
    expect((await t.post(`/users/${plain.id}/reset-password`, { password: 'Another-passw0rd!' })).status).toBe(403);
    await prisma.user.updateMany({ where: { id: { in: [lead.id, plain.id] } }, data: { isActive: false } });
  });
});

describe('groups', () => {
  it('hold each person once, let members talk, and stay closed to everyone else', async () => {
    const g = await group(admin, 'Launch', [dev1, sal1, dev1, ada]);
    expect(g.status, g.text).toBe(201);
    const id = g.body.id as string;
    expect(await recipients(id)).toEqual(['Ada Admin', 'Dev One', 'Sal One']);
    expect((await notices(dev1))[0]).toMatchObject({ title: 'Ada Admin added you to Launch', conversationId: id });
    expect((await say(d1, id, 'Ready')).status).toBe(201);
    expect((await say(s1, id, 'Me too')).status).toBe(201);
    expect(await unread(admin)).toBe(2);
    expect((await d1.get(`/messages/conversations/${id}`)).body).toMatchObject({ title: 'Launch', canPost: true, canManage: false, members: [{ name: 'Ada Admin' }, { name: 'Dev One' }, { name: 'Sal One' }] });
    for (const c of [d2, s2, manager]) {
      expect((await c.get(`/messages/conversations/${id}`)).status).toBe(404);
      expect((await c.get(`/messages/conversations/${id}/messages`)).status).toBe(404);
      expect((await say(c, id, 'Let me in')).status).toBe(404);
      expect((await seen(c, id, 1)).status).toBe(404);
      expect(await list(c)).toEqual([]);
      expect((await c.get('/messages/search?q=Ready')).body).toEqual([]);
    }
    await seen(admin, id, 2); await seen(s1, id, 2);
    const mine = (await read(d1, id)).items.find((m) => m.mine)!;
    expect(mine.read).toEqual({ by: 2, of: 2 });
    expect((await d1.get(`/messages/conversations/${id}/messages/${mine.id}/readers`)).body).toMatchObject({ read: [{ name: 'Ada Admin' }, { name: 'Sal One' }], unread: [] });
    expect((await s1.get(`/messages/conversations/${id}/messages/${mine.id}/readers`)).status).toBe(404); // the sender's to see
  });

  it('take a reply for the whole group, with the message answered, and tell each member once', async () => {
    const id = (await group(admin, 'Launch', [dev1, sal1])).body.id as string, first = (await say(d1, id, 'Ready on Monday')).body.id as string;
    await prisma.notification.deleteMany({});
    const r = await say(s1, id, 'Great', { replyToId: first });
    expect(r.status, r.text).toBe(201);
    expect(await prisma.conversationMessage.findUniqueOrThrow({ where: { id: r.body.id } })).toMatchObject({ body: 'Great', replyToId: first, conversationId: id });
    for (const c of [admin, d1, s1]) expect((await read(c, id)).items[0]).toMatchObject({ body: 'Great', replyTo: { id: first, sender: 'Dev One', body: 'Ready on Monday' } });
    for (const u of [ada, dev1]) expect(await notices(u)).toEqual([expect.objectContaining({ conversationId: id, title: 'New message in Launch', body: 'From Sal One' })]);
    expect(await notices(sal1)).toEqual([]);
    expect(await list(s1)).toHaveLength(1); // no direct conversation was opened on the way
  });

  it('are created once however often the request arrives, and refuse unusable people', async () => {
    const clientId = key(), rs = await Promise.all([1, 2, 3].map(() => group(admin, 'Once', [dev1], { clientId })));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(await prisma.conversation.count()).toBe(1);
    for (const people of [[], [ada], [dev1, gone], [{ ...dev1, id: 'nobody' }]]) expect((await group(admin, 'Bad', people)).status).toBe(400);
    expect((await group(admin, '  ', [dev1])).status).toBe(400);
    expect(await prisma.conversation.count()).toBe(1);
  });

  it('lose a removed person at once, history kept, and take them back without a second entry', async () => {
    const id = (await group(admin, 'Ops', [dev1, dev2])).body.id as string;
    const file = await d1.upload(`/messages/conversations/${id}/messages`).field('clientId', key()).attach('files', Buffer.from('plan'), 'plan.txt');
    expect(file.status, file.text).toBe(201);
    const fileId = (await read(d2, id)).items[0]!.files[0]!.id;
    expect((await d2.get(`/messages/files/${fileId}`)).status).toBe(200);
    await say(d2, id, 'From Two');
    await say(d1, id, 'Unread by Two');
    expect((await admin.delete(`/messages/groups/${id}/members/${dev2.id}`)).status).toBe(200);
    for (const r of [await d2.get(`/messages/conversations/${id}`), await d2.get(`/messages/conversations/${id}/messages`), await say(d2, id, 'Back?'), await d2.get(`/messages/files/${fileId}`)]) expect(r.status).toBe(404);
    expect([await unread(d2), await list(d2), await notices(dev2)]).toEqual([0, [], []]);
    expect((await d2.get('/notifications')).body.items[0].conversation).toBeNull();
    await say(d1, id, 'Without Two');
    expect((await read(d1, id)).items.map((m) => m.body)).toContain('From Two');
    expect((await admin.post(`/messages/groups/${id}/members`, { userIds: [dev2.id, dev1.id] })).status).toBe(200);
    expect(await recipients(id)).toEqual(['Ada Admin', 'Dev One', 'Dev Two']);
    expect(await unread(d2)).toBe(0);
    expect((await read(d1, id)).items[0]!.read).toEqual({ by: 0, of: 1 }); // only Admin was there when it was sent
    expect((await admin.delete(`/messages/groups/${id}/members/${ada.id}`)).status).toBe(400);
    expect((await admin.patch(`/messages/groups/${id}`, { name: 'Operations' })).status).toBe(200);
    expect((await list(d2))[0]!.title).toBe('Operations');
  });

  it('can be managed only from inside: not even Admin opens one they are not in', async () => {
    await allow(sal1);
    const id = (await group(s1, 'Private', [sal2])).body.id as string, dm = await direct(s1, dev1), m = await say(s1, dm, 'Just us');
    expect(m.status).toBe(201);
    for (const x of [id, dm]) for (const r of [await admin.get(`/messages/conversations/${x}`), await admin.get(`/messages/conversations/${x}/messages`), await say(admin, x, 'Hi'), await admin.patch(`/messages/groups/${x}`, { name: 'Taken' })]) expect(r.status).toBe(404);
    expect((await s1.patch(`/messages/groups/${dm}`, { name: 'Not a group' })).status).toBe(409);
    expect((await s1.post(`/messages/groups/${dm}/members`, { userIds: [dev2.id] })).status).toBe(409);
    // The audit log says that something was done, never what a group is called or what was written.
    const log = JSON.stringify(await prisma.auditLog.findMany({ where: { entityType: 'Conversation' } }));
    expect(log).toContain('message.group_create');
    for (const s of ['Private', 'Just us']) expect(log).not.toContain(s);
  });
});

describe('bulk messages', () => {
  it('reach exactly the chosen audience, each person once, without deactivated people', async () => {
    const everyone = ['Ada Admin', 'Dev One', 'Dev Two', 'Mo Manager', 'Sal One', 'Sal Two'];
    for (const [audience, want, userIds] of [
      ['EVERYONE', everyone], ['DEVELOPERS', ['Ada Admin', 'Dev One', 'Dev Two']], ['SALES', ['Ada Admin', 'Sal One', 'Sal Two']],
      ['SELECTED', ['Ada Admin', 'Dev One', 'Mo Manager'], [dev1.id, mo.id, dev1.id, ada.id].join(',')],
    ] as const) {
      const r = await announce(admin, { audience, title: audience, ...(userIds && { userIds }) });
      expect(r.status, r.text).toBe(201);
      expect(await recipients(r.body.id)).toEqual(want);
    }
    expect([await unread(d1), await unread(d2), await unread(s1), await unread(manager), await unread(admin)]).toEqual([3, 2, 2, 2, 0]);
    expect(await notices(dev1)).toHaveLength(3);
    expect(await prisma.auditLog.findFirst({ where: { action: 'message.announce' }, orderBy: { createdAt: 'desc' } })).toMatchObject({ entityName: '', details: { to: 'Selected people', recipients: 2 } });
  });

  it('are sent once however often the request arrives', async () => {
    const clientId = key(), rs = await Promise.all([1, 2, 3, 4].map(() => announce(admin, { clientId })));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    expect([await prisma.conversation.count(), await prisma.conversationMessage.count(), await unread(d1)]).toEqual([1, 1, 1]);
  });

  it('are read by the people who got them, written by the sender only, and answered directly', async () => {
    await allow(sal1);
    const id = (await announce(s1, {})).body.id as string;
    const seenBy = (await d1.get(`/messages/conversations/${id}`)).body;
    expect(seenBy).toMatchObject({ kind: 'ANNOUNCEMENT', title: 'Office closed', audience: 'EVERYONE', canPost: false, canManage: false, members: null, createdBy: { name: 'Sal One' } });
    for (const c of [d1, admin]) expect((await say(c, id, 'Reply all')).status).toBe(403);
    expect((await say(s1, id, 'Also on Monday')).status).toBe(201);
    expect(await unread(d1)).toBe(2);
    await seen(d1, id, 2);
    expect((await read(s1, id)).items[0]!.read).toEqual({ by: 1, of: 5 });
    const back = await direct(d1, sal1);
    expect((await say(d1, back, 'Thanks')).status).toBe(201);
    expect(await unread(s1)).toBe(1);
    await allow(sal1, false);
    expect((await say(s1, id, 'One more')).status).toBe(403);
    expect((await s1.get(`/messages/conversations/${id}`)).body.canPost).toBe(false);
  });

  it('are answered to their sender with the message answered kept as such, not written into the text', async () => {
    await allow(sal1);
    const id = (await announce(s1, { title: 'Test message 4', body: 'Please confirm' })).body.id as string, original = (await read(d1, id)).items[0]!.id;
    const back = await direct(d1, sal1), answer = await say(d1, back, 'Confirmed', { replyToId: original });
    expect(answer.status, answer.text).toBe(201);
    expect(await prisma.conversationMessage.findUniqueOrThrow({ where: { id: answer.body.id } })).toMatchObject({ body: 'Confirmed', replyToId: original, conversationId: back, senderId: dev1.id });
    // Only the sender of the bulk message gets it, once, with what it answers.
    expect((await read(s1, back)).items).toEqual([expect.objectContaining({ body: 'Confirmed', replyTo: expect.objectContaining({ id: original, sender: 'Sal One', body: 'Please confirm' }) })]);
    expect(await notices(sal1)).toEqual([expect.objectContaining({ conversationId: back, title: 'Dev One sent you a message' })]);
    expect((await read(s1, id)).items).toHaveLength(1);
    for (const c of [d2, admin]) expect((await c.get(`/messages/conversations/${back}`)).status).toBe(404);
    // Nowhere else: not to another person, not in a group, not by its own sender, not by someone who never got it.
    expect((await say(d1, await direct(d1, sal2), 'Confirmed', { replyToId: original })).status).toBe(400);
    const g = (await group(s1, 'Both', [dev1])).body.id as string;
    expect((await say(d1, g, 'Confirmed', { replyToId: original })).status).toBe(400);
    expect((await say(s1, back, 'Mine', { replyToId: original })).status).toBe(400);
    const few = (await announce(s1, { audience: 'SELECTED', userIds: dev2.id })).body.id as string, other = (await read(d2, few)).items[0]!.id;
    expect((await say(d1, back, 'What was it?', { replyToId: other })).status).toBe(400);
    // Deleted meanwhile: what was answered is gone from the answer too, and it cannot be answered again.
    expect((await s1.delete(`/messages/conversations/${id}/messages/${original}`)).status).toBe(200);
    expect((await read(d1, back)).items[0]!.replyTo).toMatchObject({ body: '', deleted: true });
    expect((await say(d1, back, 'Again', { replyToId: original })).status).toBe(409);
  });

  it('are refused without a title, a message, a known audience or anyone to receive them', async () => {
    for (const o of [{ title: '' }, { body: '' }, { audience: 'CUSTOMERS' }, { audience: 'SELECTED' }, { audience: 'SELECTED', userIds: gone.id }]) expect((await announce(admin, o)).status, JSON.stringify(o)).toBe(400);
    await prisma.user.updateMany({ where: { id: { in: [sal1.id, sal2.id] } }, data: { isActive: false } });
    try { expect((await announce(admin, { audience: 'SALES' })).status).toBe(400); } finally { await prisma.user.updateMany({ where: { id: { in: [sal1.id, sal2.id] } }, data: { isActive: true } }); }
    expect(await prisma.conversation.count()).toBe(0);
  });
});

describe('files', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const stored = () => readdirSync(config.uploadDir).length;

  it('go only to the people in the conversation, as downloads', async () => {
    const id = await direct(s1, dev1), r = await s1.upload(`/messages/conversations/${id}/messages`).field('body', 'See this').field('clientId', key()).attach('files', png, 'shot.png').attach('files', Buffer.from('a,b'), 'list.csv');
    expect(r.status, r.text).toBe(201);
    const files = (await read(d1, id)).items[0]!.files as { id: string; fileName?: string; storageKey?: string }[];
    expect(files.map((f) => f.fileName)).toEqual(['list.csv', 'shot.png']);
    expect(files[0]).not.toHaveProperty('storageKey');
    const got = await d1.get(`/messages/files/${files[1]!.id}`);
    expect([got.status, got.headers['content-type'], got.headers['content-disposition'], got.body.equals(png)]).toEqual([200, 'image/png', 'attachment; filename=shot.png', true]);
    for (const c of [admin, manager, d2, s2]) expect((await c.get(`/messages/files/${files[1]!.id}`)).status).toBe(404);
    expect((await new Client().get(`/messages/files/${files[1]!.id}`)).status).toBe(401);
    expect((await d1.get('/messages/search?q=shot.png')).body).toHaveLength(1);
  });

  it('are refused when they are not what they say, and never left behind', async () => {
    const id = await direct(s1, dev1), before = stored(), url = `/messages/conversations/${id}/messages`;
    expect((await s1.upload(url).field('clientId', key()).attach('files', Buffer.from('MZ'), 'tool.exe')).status).toBe(400);
    expect((await s1.upload(url).field('clientId', key()).attach('files', Buffer.from('not a picture'), 'fake.png')).status).toBe(400);
    expect((await d2.upload(url).field('clientId', key()).attach('files', png, 'shot.png')).status).toBe(404); // not in it
    expect((await d2.upload('/messages/announcements').field('clientId', key()).attach('files', png, 'shot.png')).status).toBe(403);
    expect(stored()).toBe(before);
    const clientId = key(), send = () => s1.upload(url).field('clientId', clientId).attach('files', png, 'shot.png');
    expect([(await send()).status, (await send()).status]).toEqual([201, 200]);
    expect(stored()).toBe(before + 1); // the repeat's copy is removed again
    expect(existsSync(path.join(config.uploadDir, (await prisma.conversationFile.findFirstOrThrow()).storageKey))).toBe(true);
  });
});

describe('separation', () => {
  it('needs signing in', async () => {
    for (const u of ['/messages/unread-count', '/messages/people', '/messages/conversations', '/messages/search?q=hello']) expect((await new Client().get(u)).status).toBe(401);
  });

  it('lists colleagues without email addresses or deactivated people', async () => {
    const people = (await s1.get('/messages/people')).body;
    expect(people.map((p: U) => p.name)).toEqual(['Ada Admin', 'Dev One', 'Dev Two', 'Mo Manager', 'Sal Two']);
    expect(JSON.stringify(people)).not.toContain('@');
  });

  it('creates nothing for customers or SocialSell', async () => {
    const count = async () => [await prisma.outboundEvent.count(), await prisma.webhookDelivery.count(), await prisma.activity.count(), await prisma.ticketReply.count(), await prisma.ticketNote.count(), await prisma.attachment.count()];
    const before = await count();
    await say(s1, await direct(s1, dev1), 'Internal'); await group(admin, 'G', [dev1]); await announce(admin, {});
    expect(await count()).toEqual(before);
    // The code that talks to SocialSell never mentions these tables.
    const src = path.join(import.meta.dirname, '../src');
    for (const dir of ['integration', 'webhooks']) for (const f of readdirSync(path.join(src, dir)).filter((x) => x.endsWith('.ts'))) expect(readFileSync(path.join(src, dir, f), 'utf8'), `${dir}/${f}`).not.toMatch(/conversationMessage|conversationParticipant|conversationFile|\.conversation\b|services\/messages/);
  });
});

describe('live updates', () => {
  let server: Server, base: string;
  const open: AbortController[] = [];
  beforeAll(async () => { server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
  afterAll(async () => { for (const a of open) a.abort(); server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  async function stream(u: U) {
    const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'x-sscc-request': '1', 'content-type': 'application/json' }, body: JSON.stringify({ email: u.email, password: PASSWORD }) });
    const ac = new AbortController(), s = { raw: '' };
    open.push(ac);
    const res = await fetch(`${base}/api/notifications/stream`, { headers: { cookie: r.headers.get('set-cookie')!.split(';')[0]! }, signal: ac.signal });
    void (async () => { const d = new TextDecoder(); try { for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) s.raw += d.decode(c, { stream: true }); } catch { /* closed */ } })();
    await until(() => s.raw.includes('event: notifications'));
    return s;
  }
  const until = async (ok: () => boolean) => { for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (ok()) return; throw new Error('timed out'); };
  const events = (s: { raw: string }) => [...s.raw.matchAll(/event: message\ndata: (\{.*\})\n\n/g)].map((m) => m[1]);

  it('tell the people in the conversation, and only them, without saying what was written', async () => {
    const id = await direct(s1, dev1), [to, from, other] = await Promise.all([stream(dev1), stream(sal1), stream(dev2)]);
    await say(s1, id, 'TOP SECRET');
    await until(() => events(to).length > 0 && events(from).length > 0);
    expect(events(to)).toEqual([JSON.stringify({ id })]);
    await until(() => to.raw.includes('{"unread":1}')); // the bell
    from.raw = '';
    await seen(d1, id, 1); // the sender sees that it was read
    await until(() => events(from).length > 0);
    await new Promise((r) => setTimeout(r, 400));
    expect(events(other)).toEqual([]);
    expect(to.raw + from.raw + other.raw).not.toContain('SECRET');
  });

  it('change the menu at once when bulk messaging is allowed or taken away', async () => {
    const s = await stream(sal2);
    await allow(sal2);
    await until(() => s.raw.includes('event: access'));
    await allow(sal2, false);
  });
});
