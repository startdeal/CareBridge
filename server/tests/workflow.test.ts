import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { PRIORITIES, TICKET_STATUSES } from '@sscc/shared';
import { transaction } from '../src/lib/prisma.ts';
import { addReply } from '../src/services/tickets.ts';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

let admin: Client, manager: Client, other: Client;
let U: Record<'admin' | 'manager' | 'other', { id: string; email: string }>;
let customerId: string, secondCustomerId: string;

const newTicket = async (c: Client, body: object = {}) => {
  const r = await c.post('/tickets', { customerId, subject: 'Cannot log in', description: 'Details', ...body });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; number: string };
};

beforeAll(async () => {
  const R = await reset();
  U = { admin: await makeUser('Ada Admin', R.admin.id), manager: await makeUser('Max Manager', R.manager.id), other: await makeUser('Olga Other', R.manager.id) };
  [admin, manager, other] = await Promise.all([signIn(U.admin), signIn(U.manager), signIn(U.other)]);
  customerId = (await admin.post('/customers', { name: 'Acme Owner', company: 'Acme', email: 'owner@acme.test', phone: '+91 98765 43210', plan: 'Growth', socialSellAccountId: 'SSA-1', purchaseDate: '2026-01-31' })).body.id;
  secondCustomerId = (await admin.post('/customers', { name: 'Second Co', email: 'x@second.test' })).body.id;
});

describe('customers', () => {
  it('supports create, search, filter, sort, edit and activation', async () => {
    const r = await admin.post('/customers', { name: 'Zed Zebra', company: 'Zoo Ltd', email: 'ZED@Zoo.test', plan: 'Starter' });
    expect(r.status).toBe(201);
    expect((await admin.get('/customers?q=zoo')).body.items[0].email).toBe('zed@zoo.test');
    expect((await admin.patch(`/customers/${r.body.id}`, { status: 'INACTIVE' })).status).toBe(200);
    expect((await admin.get('/customers?status=INACTIVE')).body.items.map((c: { name: string }) => c.name)).toEqual(['Zed Zebra']);
    expect((await admin.get('/customers?sort=name&dir=desc')).body.items[0].name).toBe('Zed Zebra');
    const tl = await admin.get(`/customers/${r.body.id}/timeline`);
    expect(tl.body.items.map((x: { summary: string }) => x.summary)).toEqual(['Customer deactivated', 'Customer created']);
    expect((await admin.delete(`/customers/${r.body.id}`)).status).toBe(200);
  });
  it('rejects bad and duplicate data', async () => {
    expect((await admin.post('/customers', { name: '', email: 'a@b.test' })).status).toBe(400);
    expect((await admin.post('/customers', { name: 'x', email: 'nope' })).body.error.details.email).toBeTruthy();
    expect((await admin.post('/customers', { name: 'x', email: 'owner@acme.test' })).body.error.code).toBe('DUPLICATE_EMAIL');
    expect((await admin.post('/customers', { name: 'x', email: 'n@b.test', socialSellAccountId: 'SSA-1' })).body.error.code).toBe('DUPLICATE_ACCOUNT_ID');
  });
  it('keeps the purchase date as entered', async () => {
    expect((await admin.get(`/customers/${customerId}`)).body.purchaseDate.slice(0, 10)).toBe('2026-01-31');
  });
  it('will not delete a customer with history', async () => {
    await newTicket(admin);
    expect((await admin.delete(`/customers/${customerId}`)).body.error.code).toBe('HAS_HISTORY');
  });
});

describe('tickets', () => {
  it('numbers tickets SS-<year>-00001 without clashes under load', async () => {
    const l = await Promise.all(Array.from({ length: 12 }, () => newTicket(admin)));
    const year = new Date().getUTCFullYear();
    expect(new Set(l.map((t) => t.number)).size).toBe(12);
    for (const t of l) expect(t.number).toMatch(new RegExp(`^SS-${year}-\\d{5}$`));
  });
  it('creates only one ticket when the form is submitted twice', async () => {
    const body = { customerId, subject: 'Double click', description: 'x', clientRequestId: crypto.randomUUID() };
    const rs = await Promise.all([admin.post('/tickets', body), admin.post('/tickets', body), admin.post('/tickets', body)]);
    expect(new Set(rs.map((r) => r.body.number)).size).toBe(1);
    expect(await prisma.ticket.count({ where: { subject: 'Double click' } })).toBe(1);
  });
  it.each(PRIORITIES)('supports priority %s: create, filter, and change independently of status', async (priority) => {
    const t = await newTicket(admin, { priority, subject: `P ${priority}` });
    const l = (await admin.get(`/tickets?priority=${priority}&pageSize=100`)).body.items as { id: string; priority: string }[];
    expect(l.every((x) => x.priority === priority)).toBe(true);
    expect(l.map((x) => x.id)).toContain(t.id);
    const next = PRIORITIES.find((p) => p !== priority)!;
    expect((await admin.put(`/tickets/${t.id}/priority`, { priority: next })).status).toBe(200);
    const d = (await admin.get(`/tickets/${t.id}`)).body;
    expect([d.priority, d.status]).toEqual([next, 'NEW']);
  });
  it('rejects any other priority or status', async () => {
    const t = await newTicket(admin);
    expect((await admin.put(`/tickets/${t.id}/priority`, { priority: 'CRITICAL' })).status).toBe(400);
    expect((await admin.put(`/tickets/${t.id}/status`, { status: 'DONE' })).status).toBe(400);
    expect((await admin.get('/tickets?priority=CRITICAL')).status).toBe(400);
  });
  it('reaches every status and enforces the workflow', async () => {
    const t = await newTicket(admin, { assigneeId: U.manager.id });
    const seen = new Set<string>(['NEW', (await admin.get(`/tickets/${t.id}`)).body.status]);
    for (const status of ['UNDER_REVIEW', 'ASSIGNED', 'IN_PROGRESS']) {
      expect((await admin.put(`/tickets/${t.id}/status`, { status })).status, status).toBe(200);
      seen.add(status);
    }
    // Reopened comes only from Fixed (the fix did not hold) or from reopening a finished ticket.
    expect((await admin.put(`/tickets/${t.id}/status`, { status: 'REOPENED' })).body.error.code).toBe('INVALID_TRANSITION');
    for (const status of ['WAITING_FOR_CUSTOMER', 'PROPOSAL_SENT', 'AWAITING_APPROVAL', 'FIXED', 'REOPENED']) {
      expect((await admin.put(`/tickets/${t.id}/status`, { status })).status, status).toBe(200);
      seen.add(status);
    }
    expect((await admin.put(`/tickets/${t.id}/status`, { status: 'NEW' })).status).toBe(409);
    expect((await admin.put(`/tickets/${t.id}/status`, { status: 'COMPLETED' })).body.error.code).toBe('RESOLUTION_REQUIRED');
    expect((await admin.put(`/tickets/${t.id}/status`, { status: 'COMPLETED', resolution: 'Fixed' })).status).toBe(200);
    let d = (await admin.get(`/tickets/${t.id}`)).body;
    expect([d.status, d.resolution, !!d.resolvedAt]).toEqual(['COMPLETED', 'Fixed', true]);
    expect((await admin.put(`/tickets/${t.id}/status`, { status: 'IN_PROGRESS' })).status).toBe(409);
    expect((await admin.put(`/tickets/${t.id}/status`, { status: 'CLOSED' })).status).toBe(200);
    expect((await admin.post(`/tickets/${t.id}/replies`, { body: 'x' })).body.error.code).toBe('TICKET_CLOSED');
    expect((await admin.post(`/tickets/${t.id}/reopen`)).status).toBe(200);
    d = (await admin.get(`/tickets/${t.id}`)).body;
    expect([d.status, d.resolvedAt, d.closedAt, d.reopenCount]).toEqual(['REOPENED', null, null, 1]); // SocialSell still sees In Progress (outbound.test)
    expect((await admin.put(`/tickets/${t.id}/status`, { status: 'REJECTED' })).status).toBe(200);
    for (const s of ['COMPLETED', 'CLOSED', 'REJECTED']) seen.add(s);
    expect(seen.size).toBe(TICKET_STATUSES.length);
  });
  it('searches by ticket ID and customer, filters and sorts', async () => {
    const t = await newTicket(admin, { subject: 'Findable', assigneeId: U.other.id });
    const find = async (qs: string) => (await admin.get(`/tickets?pageSize=100&${qs}`)).body.items.map((x: { id: string }) => x.id) as string[];
    expect(await find(`q=${t.number}`)).toEqual([t.id]);
    expect(await find('q=acme')).toContain(t.id);
    expect(await find(`assignee=${U.other.id}`)).toEqual([t.id]);
    expect(await find('assignee=none')).not.toContain(t.id);
    expect(await find('status=ASSIGNED&priority=NORMAL')).toContain(t.id);
    expect(await find('from=2000-01-01&to=2000-12-31')).toEqual([]);
    expect(await find(`from=${new Date().toISOString().slice(0, 10)}`)).toContain(t.id);
    expect((await find('sort=newest'))[0]).toBe(t.id);
    expect((await find('sort=oldest')).at(-1)).toBe(t.id);
    expect((await admin.get('/tickets?pageSize=2&page=2')).body.items.length).toBe(2);
  });
  it('assigns, reassigns, and tracks it', async () => {
    const t = await newTicket(admin);
    expect((await manager.get(`/tickets/${t.id}`)).status).toBe(404);
    await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: U.manager.id });
    expect((await manager.get(`/tickets/${t.id}`)).body.status).toBe('ASSIGNED');
    expect((await manager.put(`/tickets/${t.id}/assignee`, { assigneeId: U.other.id })).status).toBe(403);
    await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: U.other.id });
    expect((await manager.get(`/tickets/${t.id}`)).status).toBe(404);
    const log = (await other.get(`/tickets/${t.id}`)).body.activity.map((x: { summary: string }) => x.summary).join('\n');
    expect(log).toContain('assigned to Max Manager');
    expect(log).toContain('reassigned from Max Manager to Olga Other');
    const noAccess = await makeUser('Clerk', (await makeRole('Clerk', ['customers.view'])).id);
    expect((await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: noAccess.id })).status).toBe(400);
  });
  it('resumes work when the customer answers', async () => {
    const t = await newTicket(admin, { assigneeId: U.manager.id });
    await manager.post(`/tickets/${t.id}/replies`, { body: 'Which browser?' });
    await manager.put(`/tickets/${t.id}/status`, { status: 'WAITING_FOR_CUSTOMER' });
    await manager.post(`/tickets/${t.id}/replies`, { body: 'Chrome', fromCustomer: true });
    const d = (await manager.get(`/tickets/${t.id}`)).body;
    expect(d.status).toBe('IN_PROGRESS');
    expect(d.replies.map((r: { authorType: string }) => r.authorType)).toEqual(['USER', 'CUSTOMER']);
    expect(d.firstResponseAt).toBeTruthy();
  });
});

describe('customer messages recorded by staff', () => {
  type R = { id: string; body: string; authorType: string; authorName: string; createdAt: string; delivery: string | null; recordedBy: { id: string | null; name: string } | null };
  const log = async (c: Client, id: string, body: string) => { const r = await c.post(`/tickets/${id}/replies`, { body, fromCustomer: true }); expect(r.status, r.text).toBe(201); return r.body.id as string; };
  const open = async (c: Client, id: string) => (await c.get(`/tickets/${id}`)).body as { status: string; reopenCount: number; replies: R[]; activity: { summary: string }[] };

  it('name who recorded them, apart from staff replies, and keep their time', async () => {
    const t = await newTicket(admin, { assigneeId: U.manager.id });
    const start = Date.now();
    await manager.post(`/tickets/${t.id}/replies`, { body: 'Hello' });
    await log(manager, t.id, 'They called');
    await log(admin, t.id, 'They called again');
    const d = await open(manager, t.id);
    expect(d.replies.map((r) => [r.body, r.authorType, r.authorName, r.recordedBy, r.body === 'Hello' ? 'any' : r.delivery])).toEqual([
      ['Hello', 'USER', 'Max Manager', null, 'any'],
      ['They called', 'CUSTOMER', 'Acme Owner', { id: U.manager.id, name: 'Max Manager' }, null],
      ['They called again', 'CUSTOMER', 'Acme Owner', { id: U.admin.id, name: 'Ada Admin' }, null],
    ]);
    for (const r of d.replies) expect(Date.parse(r.createdAt)).toBeGreaterThanOrEqual(start - 1000);
    expect(d.status).toBe('ASSIGNED'); // nothing to resume or reopen
    expect(d.activity.map((a) => a.summary)).toContain(`Customer message on ${t.number} recorded by Max Manager`);
    expect((await prisma.notification.findMany({ where: { ticketId: t.id, type: 'CUSTOMER_REPLIED' } })).map((n) => [n.userId, n.title])).toEqual([[U.manager.id, 'Ada Admin recorded a customer message']]);
  });

  it('are recognised when recorded before the name was kept with them, without changing them', async () => {
    const t = await newTicket(admin, { assigneeId: U.manager.id });
    const mine = await log(manager, t.id, 'Old one'), hers = await log(admin, t.id, 'Old two');
    // As older versions stored them. And one the customer sent through the older API, which gives no message ID.
    await prisma.ticketReply.updateMany({ where: { ticketId: t.id }, data: { authorId: null } });
    await transaction((tx) => addReply(tx, { type: 'CUSTOMER', id: null, name: 'Acme Owner' }, t.id, { body: 'Really mine', fromCustomer: true }));
    const stored = () => prisma.ticketReply.findMany({ where: { ticketId: t.id }, orderBy: { createdAt: 'asc' } }), was = await stored();
    const d = await open(admin, t.id);
    expect(d.replies.map((r) => [r.body, r.recordedBy?.name ?? null])).toEqual([['Old one', 'Max Manager'], ['Old two', 'Ada Admin'], ['Really mine', null]]);
    expect(d.replies.slice(0, 2).map((r) => r.id)).toEqual([mine, hers]);
    expect(await stored()).toEqual(was);
    // Without a record of who entered it, nothing is claimed.
    await prisma.auditLog.deleteMany({ where: { entityId: t.id, action: 'ticket.customer_reply' } });
    expect((await open(admin, t.id)).replies.map((r) => r.recordedBy)).toEqual([null, null, null]);
  });

  it('reopen a completed ticket and tell the others; a staff reply does not', async () => {
    const t = await newTicket(admin, { assigneeId: U.manager.id });
    await manager.put(`/tickets/${t.id}/status`, { status: 'IN_PROGRESS' });
    await manager.put(`/tickets/${t.id}/status`, { status: 'COMPLETED', resolution: 'Done' });
    await manager.post(`/tickets/${t.id}/replies`, { body: 'Anything else?' });
    expect((await open(admin, t.id)).status).toBe('COMPLETED');
    await prisma.notification.deleteMany({ where: { ticketId: t.id } });
    await log(manager, t.id, 'Still broken');
    expect(await open(admin, t.id)).toMatchObject({ status: 'REOPENED', reopenCount: 1 });
    expect((await prisma.notification.findMany({ where: { ticketId: t.id } })).map((n) => [n.userId, n.title])).toEqual([[U.admin.id, 'Ticket reopened']]);
    await admin.put(`/tickets/${t.id}/status`, { status: 'CLOSED', resolution: 'Done' });
    expect((await manager.post(`/tickets/${t.id}/replies`, { body: 'x', fromCustomer: true })).body.error.code).toBe('TICKET_CLOSED');
  });
});

describe('internal notes and files', () => {
  it('shows notes only to people with the permission', async () => {
    const t = await newTicket(admin);
    await admin.post(`/tickets/${t.id}/notes`, { body: 'TOP-SECRET-NOTE' });
    expect((await admin.get(`/tickets/${t.id}`)).body.notes[0].body).toBe('TOP-SECRET-NOTE');
    const c = await signIn(await makeUser('No Notes', (await makeRole('No notes', ['tickets.view', 'tickets.view_all', 'tickets.reply', 'customers.view', 'customers.view_all'])).id));
    const r = await c.get(`/tickets/${t.id}`);
    expect(r.body.notes).toBeNull();
    expect(r.text).not.toContain('SECRET');
    expect(r.text).not.toContain('Internal note');
    expect((await c.get(`/customers/${customerId}/timeline?pageSize=100`)).text).not.toContain('Internal note');
  });
  it('accepts real files and serves them as downloads, privately', async () => {
    const t = await newTicket(admin);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    expect((await admin.upload(`/tickets/${t.id}/replies`).field('body', 'See file').attach('files', png, 'shot.png')).status).toBe(201);
    expect((await admin.upload(`/tickets/${t.id}/notes`).field('body', 'private').attach('files', Buffer.from('hush'), 'note.txt')).status).toBe(201);
    const d = (await admin.get(`/tickets/${t.id}`)).body;
    const pub = d.replies[0].attachments[0].id, priv = d.notes[0].attachments[0].id;
    const dl = await admin.get(`/tickets/${t.id}/attachments/${pub}`);
    expect(dl.status).toBe(200);
    expect(dl.headers['content-disposition']).toContain('attachment');
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(dl.body, png)).toBe(0);
    const c = await signIn(await makeUser('No Notes 2', (await makeRole('No notes 2', ['tickets.view', 'tickets.view_all'])).id));
    expect((await c.get(`/tickets/${t.id}/attachments/${pub}`)).status).toBe(200);
    expect((await c.get(`/tickets/${t.id}/attachments/${priv}`)).status).toBe(404);
    expect((await manager.get(`/tickets/${t.id}/attachments/${pub}`)).status).toBe(404);
    const elsewhere = await newTicket(admin);
    expect((await admin.get(`/tickets/${elsewhere.id}/attachments/${pub}`)).status).toBe(404);
  });
  it('stores each file once: no duplicate uploads, and nothing left on disk for a skipped one', async () => {
    const t = await newTicket(admin);
    const dir = process.env.UPLOAD_DIR!;
    const before = readdirSync(dir).length;
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const first = await admin.upload(`/tickets/${t.id}/attachments`).attach('files', png, 'shot.png').attach('files', png, 'shot-copy.png').attach('files', Buffer.from('steps'), 'steps.txt');
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ added: ['shot.png', 'steps.txt'], skipped: ['shot-copy.png'] });
    // The same content again, under any name: refused, nothing added.
    const again = await admin.upload(`/tickets/${t.id}/attachments`).attach('files', png, 'renamed.png');
    expect([again.status, again.body.error.code]).toEqual([409, 'ALREADY_ATTACHED']);
    const mixed = await admin.upload(`/tickets/${t.id}/attachments`).attach('files', png, 'shot.png').attach('files', Buffer.from('%PDF-1.4 x'), 'log.pdf');
    expect(mixed.body).toMatchObject({ added: ['log.pdf'], skipped: ['shot.png'] });
    const d = (await admin.get(`/tickets/${t.id}`)).body;
    expect(d.attachments.map((x: { fileName: string; mimeType: string }) => [x.fileName, x.mimeType])).toEqual([['shot.png', 'image/png'], ['steps.txt', 'text/plain'], ['log.pdf', 'application/pdf']]);
    expect(readdirSync(dir).length - before).toBe(3);
    // A reply may carry a file already on the request: it is a separate message.
    expect((await admin.upload(`/tickets/${t.id}/replies`).field('body', 'Same screenshot').attach('files', png, 'shot.png')).status).toBe(201);
    expect((await prisma.activity.count({ where: { ticketId: t.id, type: 'ATTACHMENT_ADDED' } }))).toBe(2);
  });
  it('raises a ticket with several images and documents, for Admin and the Developer who works it', async () => {
    const dir = process.env.UPLOAD_DIR!, before = readdirSync(dir).length;
    const dana = await makeUser('Dana Developer', (await prisma.role.create({ data: { name: 'Files Developer', type: 'DEVELOPER', permissions: { create: ['tickets.view', 'tickets.edit', 'tickets.reply', 'tickets.change_status'].map((permission) => ({ permission })) } } })).id);
    const sent = [['z-first.png', Buffer.from('89504e470d0a1a0a01', 'hex'), 'image/png'], ['photo.jpg', Buffer.from('ffd8ffe000104a4649', 'hex'), 'image/jpeg'], ['invoice.pdf', Buffer.from('%PDF-1.4 invoice'), 'application/pdf'], ['steps.txt', Buffer.from('steps'), 'text/plain'], ['a-last.csv', Buffer.from('a,b'), 'text/csv']] as const;
    const clientRequestId = randomUUID();
    const raise = (files: readonly (readonly [string, Buffer, ...unknown[]])[], id = clientRequestId) => files.reduce((r, [name, content]) => r.attach('files', content, name),
      admin.upload('/tickets').field('customerId', customerId).field('subject', 'Several files').field('description', 'See files').field('assigneeId', dana.id).field('clientRequestId', id));
    const made = await raise(sent);
    expect(made.status, made.text).toBe(201);
    // Sending the form twice makes neither a second ticket nor second files.
    expect((await raise(sent)).body).toEqual(made.body);
    expect(readdirSync(dir).length - before).toBe(sent.length);

    const c = await signIn(dana), names = sent.map(([n]) => n);
    const shows = async (who: Client) => ((await who.get(`/tickets/${made.body.number}`)).body.attachments as { id: string; fileName: string; mimeType: string }[]);
    for (const who of [admin, c]) {
      const list = await shows(who);
      expect(list.map((x) => [x.fileName, x.mimeType])).toEqual(sent.map(([n, , m]) => [n, m])); // all, in the order chosen
      for (const [i, x] of list.entries()) {
        const dl = await who.get(`/tickets/${made.body.id}/attachments/${x.id}`).buffer(true).parse((res, done) => { const b: Buffer[] = []; res.on('data', (d: Buffer) => b.push(d)); res.on('end', () => done(null, Buffer.concat(b))); });
        expect([dl.status, Buffer.compare(dl.body as Buffer, sent[i]![1])], x.fileName).toEqual([200, 0]);
      }
    }
    // Working on the ticket leaves them all in place.
    expect((await c.patch(`/tickets/${made.body.id}`, { subject: 'Several files, edited' })).status).toBe(200);
    expect((await c.upload(`/tickets/${made.body.id}/replies`).field('body', 'Two more').attach('files', Buffer.from('one'), 'one.txt').attach('files', Buffer.from('two'), 'two.txt')).status).toBe(201);
    for (const who of [admin, c]) expect((await shows(who)).map((x) => x.fileName)).toEqual(names);
    expect((await admin.get(`/tickets/${made.body.id}`)).body.replies[0].attachments.map((x: { fileName: string }) => x.fileName)).toEqual(['one.txt', 'two.txt']);
    // One refused file, or one too many, refuses the whole form and leaves nothing behind.
    const [tickets, stored] = [await prisma.ticket.count(), readdirSync(dir).length];
    const bad = await raise([...sent.slice(0, 2), ['fake.png', Buffer.from('MZ')]], randomUUID());
    expect([bad.status, bad.body.error.code, bad.body.error.message]).toEqual([400, 'UPLOAD', '"fake.png" is empty or its content does not match its file type.']);
    const many = await raise([...sent, ['sixth.txt', Buffer.from('6')]], randomUUID());
    expect([many.status, many.body.error.message]).toEqual([400, 'Attach at most 5 files.']);
    expect([await prisma.ticket.count(), readdirSync(dir).length]).toEqual([tickets, stored]);
  });
  it('refuses dangerous or disguised files', async () => {
    const t = await newTicket(admin);
    for (const [content, name] of [['<script>', 'x.html'], ['MZ', 'x.exe'], ['<svg/>', 'x.svg'], ['not a png', 'x.png'], ['', 'empty.txt']] as const) {
      expect((await admin.upload(`/tickets/${t.id}/attachments`).attach('files', Buffer.from(content), name)).status, name).toBe(400);
    }
    expect((await admin.upload(`/tickets/${t.id}/attachments`).attach('files', Buffer.alloc(11 * 1024 * 1024, 65), 'big.txt')).status).toBe(400);
  });
});

describe('notifications', () => {
  it('reach the right people for every kind of event, never the person who acted', async () => {
    await prisma.notification.deleteMany();
    const t = await newTicket(admin, { priority: 'URGENT' });
    await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: U.manager.id });
    await admin.put(`/tickets/${t.id}/priority`, { priority: 'HIGH' });
    await manager.post(`/tickets/${t.id}/replies`, { body: 'Hello' });
    await manager.post(`/tickets/${t.id}/replies`, { body: 'Hi', fromCustomer: true });
    await manager.put(`/tickets/${t.id}/status`, { status: 'IN_PROGRESS' });
    await manager.put(`/tickets/${t.id}/status`, { status: 'COMPLETED', resolution: 'Done' });
    await admin.post(`/tickets/${t.id}/reopen`);
    await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: U.other.id });
    const types = async (id: string) => new Set((await prisma.notification.findMany({ where: { userId: id } })).map((n) => n.type));
    expect(await types(U.manager.id)).toEqual(new Set(['TICKET_ASSIGNED', 'PRIORITY_CHANGED', 'STATUS_CHANGED'])); // not that it went to someone else: they can no longer open it
    expect(await types(U.admin.id)).toEqual(new Set(['MANAGER_REPLIED', 'STATUS_CHANGED', 'TICKET_COMPLETED']));
    expect(await types(U.other.id)).toEqual(new Set(['TICKET_REASSIGNED']));
  });
  it('can be read, unread and counted, but only your own', async () => {
    const l = (await manager.get('/notifications')).body;
    const n = l.items[0];
    expect(n.ticket).toBeNull(); // it is Olga's now
    const hers = (await other.get('/notifications')).body.items[0];
    expect(hers.ticket.number).toMatch(/^SS-/);
    expect(hers.customer.id).toBe(customerId);
    await other.patch(`/notifications/${n.id}`, { read: true });
    expect((await manager.get('/notifications/unread-count')).body.count).toBe(l.total);
    await manager.patch(`/notifications/${n.id}`, { read: true });
    expect((await manager.get('/notifications/unread-count')).body.count).toBe(l.total - 1);
    await manager.post('/notifications/read-all');
    expect((await manager.get('/notifications?unread=1')).body.total).toBe(0);
  });
});

describe('services and proposals', () => {
  it('runs a proposal from draft to delivered and moves the ticket along', async () => {
    const s = await admin.post('/services', { name: 'WhatsApp integration', basePrice: 25000, estimatedDays: 10 });
    const t = await newTicket(admin, { assigneeId: U.manager.id });
    const p = await manager.post('/proposals', { customerId, ticketId: t.id, serviceId: s.body.id, title: 'Add WhatsApp', description: 'Scope', estimatedPrice: 25000.5, estimatedDays: 10, internalNotes: 'Margin 40%' });
    expect(p.status, p.text).toBe(201);
    expect(p.body.number).toMatch(/^SP-\d{4}-\d{5}$/);
    const set = (status: string, c = manager) => c.put(`/proposals/${p.body.id}/status`, { status });
    expect((await set('DELIVERED')).body.error.code).toBe('INVALID_TRANSITION');
    expect((await set('SENT')).status).toBe(200);
    expect((await manager.get(`/tickets/${t.id}`)).body.status).toBe('PROPOSAL_SENT');
    expect((await manager.patch(`/proposals/${p.body.id}`, { estimatedPrice: 1 })).status).toBe(409);
    expect((await manager.patch(`/proposals/${p.body.id}`, { internalNotes: 'Call Tuesday' })).status).toBe(200);
    await set('ACCEPTED', admin);
    expect((await manager.get(`/tickets/${t.id}`)).body.status).toBe('IN_PROGRESS');
    expect(await prisma.notification.count({ where: { userId: U.manager.id, type: 'PROPOSAL_ACCEPTED' } })).toBe(1);
    await set('IN_PROGRESS');
    await set('DELIVERED');
    const d = (await manager.get(`/proposals/${p.body.id}`)).body;
    expect([d.status, Number(d.estimatedPrice)]).toEqual(['DELIVERED', 25000.5]);
    const tl = (await admin.get(`/customers/${customerId}/timeline?pageSize=100`)).body.items.map((x: { type: string }) => x.type);
    for (const type of ['TICKET_ASSIGNED', 'STATUS_CHANGED', 'PROPOSAL_CREATED', 'PROPOSAL_ACCEPTED', 'MANAGER_REPLIED']) expect(tl).toContain(type);
  });
  it('limits managers to their own proposals and matching tickets', async () => {
    const theirs = await admin.post('/proposals', { customerId, title: 'Admin proposal' });
    expect((await manager.put(`/proposals/${theirs.body.id}/status`, { status: 'SENT' })).status).toBe(403);
    const t = await newTicket(admin, { customerId: secondCustomerId });
    expect((await admin.post('/proposals', { customerId, ticketId: t.id, title: 'Mismatch' })).status).toBe(400);
    expect((await manager.post('/services', { name: 'Nope' })).status).toBe(403);
  });
});

describe('dashboard, reports and audit', () => {
  it('matches the database', async () => {
    const d = (await admin.get('/dashboard')).body;
    const count = (where: object) => prisma.ticket.count({ where });
    expect(d.tickets.totals).toEqual({
      total: await count({}), new: await count({ status: 'NEW' }), inProgress: await count({ status: { in: ['IN_PROGRESS', 'REOPENED'] } }), completed: await count({ status: { in: ['COMPLETED', 'CLOSED'] } }),
      pending: await count({ status: { in: ['UNDER_REVIEW', 'ASSIGNED', 'WAITING_FOR_CUSTOMER', 'PROPOSAL_SENT', 'AWAITING_APPROVAL', 'FIXED'] } }),
      urgent: await count({ priority: 'URGENT', status: { notIn: ['COMPLETED', 'REJECTED', 'CLOSED'] } }),
    });
    expect(d.customers).toEqual({ total: await prisma.customer.count(), active: await prisma.customer.count({ where: { status: 'ACTIVE' } }), inactive: await prisma.customer.count({ where: { status: 'INACTIVE' } }) });
    expect(d.managers.length).toBeGreaterThan(1);
    expect(d.activity.some((x: { ticket: unknown }) => x.ticket)).toBe(true);
    const before = d.tickets.totals.new;
    await newTicket(admin);
    expect((await admin.get('/dashboard')).body.tickets.totals.new).toBe(before + 1);
  });
  it('shows a manager only their own figures', async () => {
    const d = (await manager.get('/dashboard')).body;
    expect(d.activity.length).toBeGreaterThan(0);
    expect(d.tickets.totals.total).toBe(await prisma.ticket.count({ where: { OR: [{ assigneeId: U.manager.id }, { createdById: U.manager.id }] } }));
    expect(d.managers.map((m: { id: string }) => m.id)).toEqual([U.manager.id]);
  });
  it('reports by date and averages resolution time correctly', async () => {
    const t = await newTicket(admin);
    await prisma.ticket.updateMany({ data: { resolvedAt: null } });
    await prisma.ticket.update({ where: { id: t.id }, data: { createdAt: new Date('2020-03-01T20:00:00Z'), resolvedAt: new Date('2020-03-02T02:00:00Z'), status: 'COMPLETED' } });
    const r = (await admin.get('/reports?from=2020-03-01&to=2020-03-31&tz=Asia/Kolkata')).body;
    expect(r.tickets.totals.total).toBe(1);
    expect(r.tickets.avgResolutionHours).toBeCloseTo(6);
    expect(r.createdPerDay).toEqual([{ day: '2020-03-02', count: 1 }]); // 01:30 local time on the 2nd
    expect(r.byCustomer[0].total).toBe(1);
    const after = (await admin.get('/reports?from=2020-03-01T20:00:01Z&to=2020-03-31')).body;
    expect(after.tickets.totals.total).toBe(0);
    expect(after.createdPerDay).toEqual([]); // raw SQL and ORM agree on time zones
    expect((await admin.get('/reports?from=garbage')).status).toBe(400);
  });
  it('exports CSV that cannot run spreadsheet formulas', async () => {
    await newTicket(admin, { subject: '=HYPERLINK("http://evil")' });
    const r = await admin.get('/reports/export?kind=tickets');
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.text).toContain(`"'=HYPERLINK`);
    for (const k of ['customers', 'managers', 'customer-requests']) expect((await admin.get(`/reports/export?kind=${k}`)).status).toBe(200);
  });
  it('records changes in the audit log without secrets', async () => {
    expect((await admin.get('/audit?pageSize=100')).body.total).toBeGreaterThan(50);
    const logs = await prisma.auditLog.findMany();
    const actions = new Set(logs.map((x) => x.action));
    for (const a of ['auth.login', 'ticket.create', 'ticket.assign', 'ticket.priority', 'ticket.status', 'customer.create', 'proposal.status']) expect(actions).toContain(a);
    expect(JSON.stringify(logs)).not.toMatch(/scrypt|passw0rd/i);
    expect((await manager.get('/audit')).status).toBe(403);
  });
});
