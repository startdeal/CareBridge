// Editing and deleting internal messages: one's own only, for every role, shown to everyone in the conversation,
// with the history kept in the database.
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Permission } from '@sscc/shared';
import { config } from '../src/config.ts';
import { stopLive } from '../src/services/live.ts';
import { app, Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

type U = { id: string; name: string; email: string };
type M = { id: string; seq: number; body: string; mine: boolean; editedAt: string | null; deleted: boolean; replyTo: { body: string; files: number; deleted: boolean } | null; files: { id: string }[]; read: { by: number; of: number } | null };
const people: Record<string, { u: U; c: Client }> = {};
const ROLES = ['Admin', 'Manager', 'Developer', 'Sales Executive', 'Custom role'];
beforeAll(async () => {
  const R = await reset();
  const typed = (name: string, type: 'DEVELOPER' | 'SALES', perms: Permission[]) => prisma.role.create({ data: { name, type, permissions: { create: perms.map((permission) => ({ permission })) } } });
  const ids = { Admin: R.admin.id, Manager: R.manager.id, Developer: (await typed('Developer', 'DEVELOPER', ['tickets.view'])).id, 'Sales Executive': (await typed('Sales Executive', 'SALES', ['leads.view'])).id, 'Custom role': (await makeRole('Helper', ['dashboard.view'])).id };
  for (const r of ROLES) { const u = await makeUser(`${r} One`, ids[r as keyof typeof ids]); people[r] = { u, c: await signIn(u) }; }
  const o = await makeUser('Outside Dev', ids.Developer); people.Outsider = { u: o, c: await signIn(o) };
});
beforeEach(async () => { await prisma.conversation.deleteMany({}); await prisma.notification.deleteMany({}); await prisma.auditLog.deleteMany({}); await prisma.user.updateMany({ data: { bulkMessaging: false } }); });
afterAll(stopLive);

const p = (r: string) => people[r]!;
const direct = async (from: string, to: string) => (await p(from).c.post('/messages/direct', { userId: p(to).u.id })).body.id as string;
const say = async (r: string, id: string, body: string, o: object = {}) => { const x = await p(r).c.post(`/messages/conversations/${id}/messages`, { body, clientId: randomUUID(), ...o }); expect(x.status, x.text).toBe(201); return x.body.id as string; };
const edit = (r: string, id: string, m: string, body: string) => p(r).c.patch(`/messages/conversations/${id}/messages/${m}`, { body });
const del = (r: string, id: string, m: string) => p(r).c.delete(`/messages/conversations/${id}/messages/${m}`);
const read = async (r: string, id: string) => (await p(r).c.get(`/messages/conversations/${id}/messages`)).body.items as M[];
const one = async (r: string, id: string, m: string) => (await read(r, id)).find((x) => x.id === m)!;
const history = (messageId: string) => prisma.conversationMessageChange.findMany({ where: { messageId }, orderBy: { createdAt: 'asc' }, include: { message: { select: { senderId: true, createdAt: true } } } });
const group = async () => { const r = await p('Admin').c.post('/messages/groups', { name: 'Team', userIds: ROLES.slice(1).map((x) => p(x).u.id), clientId: randomUUID() }); expect(r.status, r.text).toBe(201); return r.body.id as string; };

describe('every role', () => {
  it.each(ROLES)('%s edits and deletes their own direct message, which the other person sees at once', async (r) => {
    const other = r === 'Developer' ? 'Manager' : 'Developer', id = await direct(r, other), m = await say(r, id, 'Meeting at 5');
    expect(await one(other, id, m)).toMatchObject({ body: 'Meeting at 5', editedAt: null, deleted: false });
    const e = await edit(r, id, m, '  Meeting at 6  ');
    expect(e.status, e.text).toBe(200);
    for (const who of [r, other]) expect(await one(who, id, m)).toMatchObject({ seq: 1, body: 'Meeting at 6', editedAt: expect.stringMatching(/Z$/), deleted: false });
    expect((await del(r, id, m)).status).toBe(200);
    for (const who of [r, other]) expect(await one(who, id, m)).toMatchObject({ seq: 1, body: '', editedAt: null, deleted: true, files: [] });
  });

  it('may change only their own messages in a group, Admin and the group\'s creator included', async () => {
    const id = await group(), by: Record<string, string> = {};
    for (const r of ROLES) by[r] = await say(r, id, `From ${r}`);
    for (const r of ROLES) for (const author of ROLES) {
      if (author === r) continue;
      const a = await edit(r, id, by[author]!, 'Changed'), b = await del(r, id, by[author]!);
      expect([a.status, b.status], `${r} on ${author}`).toEqual([403, 403]);
    }
    expect((await read('Admin', id)).map((x) => x.body).sort()).toEqual(ROLES.map((r) => `From ${r}`).sort());
    expect(await prisma.conversationMessageChange.count()).toBe(0);
    for (const r of ROLES) { expect((await edit(r, id, by[r]!, `Edited by ${r}`)).status).toBe(200); expect((await one('Admin', id, by[r]!)).body).toBe(`Edited by ${r}`); }
    for (const r of ROLES) expect((await del(r, id, by[r]!)).status).toBe(200);
    expect((await read('Manager', id)).every((x) => x.deleted && !x.body)).toBe(true);
  });
});

describe('access', () => {
  it('is refused as not found outside the conversation, to someone removed from it, and across conversations', async () => {
    const id = await group(), m = await say('Developer', id, 'Hello'), d = await direct('Developer', 'Manager'), own = await say('Developer', d, 'Direct');
    for (const x of [await edit('Outsider', id, m, 'x'), await del('Outsider', id, m), await edit('Developer', id, own, 'x'), await del('Developer', d, m), await edit('Developer', id, 'nothing', 'x')]) expect(x.status).toBe(404);
    // Admin is not in that direct conversation.
    for (const x of [await edit('Admin', d, own, 'x'), await del('Admin', d, own)]) expect(x.status).toBe(404);
    expect((await p('Admin').c.delete(`/messages/groups/${id}/members/${p('Developer').u.id}`)).status).toBe(200);
    for (const x of [await edit('Developer', id, m, 'x'), await del('Developer', id, m)]) expect(x.status).toBe(404);
    const nobody = new Client();
    for (const x of [await nobody.patch(`/messages/conversations/${id}/messages/${m}`, { body: 'x' }), await nobody.delete(`/messages/conversations/${id}/messages/${m}`)]) expect(x.status).toBe(401);
    expect(await one('Manager', id, m)).toMatchObject({ body: 'Hello', editedAt: null, deleted: false });
  });

  it('to the text of a bulk message needs the permission to send one; deleting it does not', async () => {
    const dev = p('Developer').u.id, allow = (allowed: boolean) => p('Admin').c.put(`/users/${dev}/bulk-messaging`, { allowed });
    await allow(true);
    const id = (await p('Developer').c.post('/messages/announcements', { title: 'Office', body: 'Closed Friday', audience: 'EVERYONE', clientId: randomUUID() })).body.id as string, m = (await read('Developer', id))[0]!.id;
    expect((await edit('Developer', id, m, 'Closed Monday')).status).toBe(200);
    expect((await one('Manager', id, m)).body).toBe('Closed Monday');
    expect((await edit('Manager', id, m, 'Open')).status).toBe(403);
    await allow(false);
    expect((await edit('Developer', id, m, 'Something for everyone')).status).toBe(403);
    expect((await one('Manager', id, m)).body).toBe('Closed Monday');
    expect((await del('Developer', id, m)).status).toBe(200);
    expect((await one('Manager', id, m)).deleted).toBe(true);
  });

  it('refuses empty, too long and unknown input, and any change after a deletion', async () => {
    const id = await direct('Manager', 'Developer'), m = await say('Manager', id, 'One');
    expect((await edit('Manager', id, m, '   ')).body.error).toMatchObject({ details: { body: 'Write a message, or delete it instead' } });
    expect((await edit('Manager', id, m, 'x'.repeat(5001))).status).toBe(400);
    expect((await p('Manager').c.patch(`/messages/conversations/${id}/messages/${m}`, { body: 'x', senderId: 'me' })).status).toBe(400);
    expect((await edit('Manager', id, m, 'One')).status).toBe(200); // nothing changed, so not "Edited"
    expect(await one('Manager', id, m)).toMatchObject({ body: 'One', editedAt: null });
    expect((await Promise.all([1, 2, 3].map(() => del('Manager', id, m)))).map((x) => x.status)).toEqual([200, 200, 200]);
    expect((await edit('Manager', id, m, 'Back')).status).toBe(409);
    expect(await history(m)).toHaveLength(1);
  });
});

describe('what is kept', () => {
  it('is the message, and every text it had, with who changed it and when; the audit log says only that it happened', async () => {
    const id = await direct('Sales Executive', 'Manager'), m = await say('Sales Executive', id, 'Price is 100'), me = p('Sales Executive').u.id;
    await edit('Sales Executive', id, m, 'Price is 200'); await edit('Sales Executive', id, m, 'Price is 300'); await del('Sales Executive', id, m);
    const h = await history(m);
    expect(h.map((x) => [x.kind, x.bodyBefore, x.bodyAfter])).toEqual([['EDITED', 'Price is 100', 'Price is 200'], ['EDITED', 'Price is 200', 'Price is 300'], ['DELETED', 'Price is 300', null]]);
    for (const x of h) { expect(x.changedById).toBe(me); expect(x.message.senderId).toBe(me); expect(+x.createdAt).toBeGreaterThanOrEqual(+x.message.createdAt); }
    const row = await prisma.conversationMessage.findUniqueOrThrow({ where: { id: m } });
    expect(row).toMatchObject({ body: 'Price is 300', editedAt: h[1]!.createdAt, deletedAt: h[2]!.createdAt });
    const log = await prisma.auditLog.findMany({ where: { entityId: id }, orderBy: { createdAt: 'asc' } });
    expect(log.map((x) => x.action)).toEqual(['message.edit', 'message.edit', 'message.delete']);
    expect(JSON.stringify(log)).not.toContain('Price');
    // Nowhere in what the people in it get.
    for (const r of ['Sales Executive', 'Manager']) for (const url of [`/messages/conversations/${id}/messages`, `/messages/conversations/${id}`, '/messages/conversations', '/messages/search?q=Price', '/notifications']) expect(JSON.stringify((await p(r).c.get(url)).body), url).not.toContain('Price');
  });

  it('are files, replies, numbers and read status; a deleted message\'s files can no longer be opened', async () => {
    const id = await direct('Developer', 'Manager'), png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const up = await p('Developer').c.upload(`/messages/conversations/${id}/messages`).field('body', 'See this').field('clientId', randomUUID()).attach('files', png, 'plan.png');
    expect(up.status, up.text).toBe(201);
    const m = up.body.id as string, answer = await say('Manager', id, 'Looks good', { replyToId: m });
    const file = (await one('Manager', id, m)).files[0]!.id, open = (r: string) => p(r).c.get(`/messages/files/${file}`);
    expect((await edit('Developer', id, m, 'See this plan')).status).toBe(200);
    expect(await one('Manager', id, m)).toMatchObject({ body: 'See this plan', files: [{ id: file }] });
    expect(await one('Developer', id, m)).toMatchObject({ read: { by: 1, of: 1 } });
    expect((await one('Developer', id, answer)).replyTo).toMatchObject({ body: 'See this plan', files: 1, deleted: false });
    expect((await open('Manager')).status).toBe(200);
    expect((await edit('Developer', id, m, '')).status).toBe(200); // the file alone is a message too
    expect((await del('Developer', id, m)).status).toBe(200);
    for (const r of ['Manager', 'Developer']) expect((await open(r)).status).toBe(404);
    const f = await prisma.conversationFile.findUniqueOrThrow({ where: { id: file } });
    expect(existsSync(path.join(config.uploadDir, f.storageKey))).toBe(true);
    // The answer stays, and shows that what it answered is gone. Nobody can answer it any more.
    expect(await one('Developer', id, answer)).toMatchObject({ body: 'Looks good', deleted: false, replyTo: { body: '', files: 0, deleted: true } });
    const late = await p('Manager').c.post(`/messages/conversations/${id}/messages`, { body: 'And?', clientId: randomUUID(), replyToId: m });
    expect(late.status).toBe(409);
    expect((await read('Manager', id)).map((x) => x.seq)).toEqual([2, 1]);
    // A deleted answer does not show what it answered either.
    await del('Manager', id, answer);
    expect((await one('Developer', id, answer)).replyTo).toBeNull();
  });

  it('is the unread count and the one notice; a change adds no new notice', async () => {
    const id = await direct('Developer', 'Manager'), m = await say('Developer', id, 'One'), count = async () => (await p('Manager').c.get('/messages/unread-count')).body.count;
    const notices = () => prisma.notification.findMany({ where: { userId: p('Manager').u.id } }), before = await notices();
    expect(before).toHaveLength(1);
    await edit('Developer', id, m, 'Two'); await del('Developer', id, m);
    expect(await notices()).toEqual(before);
    expect(await count()).toBe(1);
    expect((await p('Manager').c.get('/messages/conversations')).body.items[0]).toMatchObject({ unread: 1, last: { body: '', files: 0, deleted: true } });
    await p('Manager').c.post(`/messages/conversations/${id}/read`, { seq: 1 });
    expect(await count()).toBe(0);
    const again = await say('Developer', id, 'Three'); // writing goes on as before
    expect(await one('Manager', id, again)).toMatchObject({ seq: 2, body: 'Three' });
  });

  it('stays findable by its current text only, until it is deleted', async () => {
    const id = await direct('Developer', 'Manager'), m = await say('Developer', id, 'alphabet'), find = async (q: string) => ((await p('Manager').c.get(`/messages/search?q=${q}`)).body as { id: string }[]).length;
    await edit('Developer', id, m, 'bravery');
    expect([await find('alphabet'), await find('bravery')]).toEqual([0, 1]);
    await del('Developer', id, m);
    expect(await find('bravery')).toBe(0);
  });
});

describe('open screens', () => {
  let server: Server, port = 0;
  const open: AbortController[] = [];
  beforeAll(async () => { server = app.listen(0); await new Promise((r) => server.once('listening', r)); port = (server.address() as AddressInfo).port; });
  afterAll(() => { for (const x of open) x.abort(); server.closeAllConnections(); server.close(); });
  it('of the people in the conversation are told, without what was written', async () => {
    const id = await direct('Developer', 'Manager'), m = await say('Developer', id, 'One');
    const listen = async (u: U) => {
      const ac = new AbortController(), got = { raw: '' }; open.push(ac);
      const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sscc-request': '1' }, body: JSON.stringify({ email: u.email, password: (await import('./helpers.ts')).PASSWORD }) });
      const r = await fetch(`http://127.0.0.1:${port}/api/notifications/stream`, { headers: { cookie: login.headers.get('set-cookie')!.split(';')[0]! }, signal: ac.signal });
      void (async () => { try { for await (const x of r.body!) got.raw += Buffer.from(x as Uint8Array).toString(); } catch { /* closed */ } })();
      return got;
    };
    const [to, other] = await Promise.all([listen(p('Manager').u), listen(p('Outsider').u)]);
    const until = async (ok: () => boolean) => { for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (ok()) return; throw new Error('timed out'); };
    await until(() => to.raw.includes('event: notifications') && other.raw.includes('event: notifications'));
    await new Promise((r) => setTimeout(r, 400));
    for (const change of [() => edit('Developer', id, m, 'SECRET two'), () => del('Developer', id, m)]) {
      to.raw = ''; await change();
      await until(() => to.raw.includes(`event: message\ndata: ${JSON.stringify({ id })}`));
      expect(to.raw).not.toContain('SECRET');
    }
    expect(other.raw).not.toContain('event: message');
  });
});
