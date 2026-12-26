// Bulk assignment: an Admin for any ticket, a Developer for their own; enforced by the API for every other role, including one that may assign tickets.
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

let admin: Client, manager: Client, lead: Client;
let roles: { admin: { id: string }; manager: { id: string } };
type U = { id: string; email: string };
let ada: U, mia: U, max: U, leo: U, gone: U;
let customerId: string;

async function ticket(subject: string, assigneeId: string | null = null) {
  const r = await admin.post('/tickets', { customerId, subject, description: 'Details', ...(assigneeId && { assigneeId }) });
  expect(r.status, r.text).toBe(201);
  return prisma.ticket.findUniqueOrThrow({ where: { id: r.body.id }, select: { id: true, number: true } });
}
const assigneeOf = async (id: string) => (await prisma.ticket.findUniqueOrThrow({ where: { id }, select: { assigneeId: true } })).assigneeId;

beforeAll(async () => {
  roles = await reset();
  ada = await makeUser('Ada Admin', roles.admin.id);
  mia = await makeUser('Mia Manager', roles.manager.id);
  max = await makeUser('Max Manager', roles.manager.id);
  // A custom role that may assign tickets one at a time, but is not Admin.
  const leadRole = await makeRole('Team Lead', ['tickets.view', 'tickets.view_all', 'tickets.assign']);
  leo = await makeUser('Leo Lead', leadRole.id);
  gone = await makeUser('Gone Manager', roles.manager.id);
  await prisma.user.update({ where: { id: gone.id }, data: { isActive: false } });
  admin = await signIn(ada);
  manager = await signIn(mia);
  lead = await signIn(leo);
  customerId = (await admin.post('/customers', { name: 'Acme Owner', company: 'Acme', email: 'owner@acme.test' })).body.id;
});

describe('who may bulk-assign', () => {
  it('tells the web app who is an Admin', async () => {
    expect((await admin.get('/auth/me')).body.isAdmin).toBe(true);
    expect((await manager.get('/auth/me')).body.isAdmin).toBe(false);
    expect((await lead.get('/auth/me')).body.isAdmin).toBe(false);
  });

  it('refuses every non-Admin, even one allowed to assign single tickets, and changes nothing', async () => {
    const t = await ticket('Refused');
    for (const c of [manager, lead]) {
      expect((await c.get('/tickets/bulk-assign/options')).status).toBe(403);
      const r = await c.post('/tickets/bulk-assign', { ticketIds: [t.id], userId: leo.id });
      expect(r.status).toBe(403);
      expect(await assigneeOf(t.id)).toBeNull();
    }
    // The Team Lead can still assign one ticket the usual way.
    expect((await lead.put(`/tickets/${t.number}/assignee`, { assigneeId: leo.id })).status).toBe(200);
    expect(await assigneeOf(t.id)).toBe(leo.id);
  });

  it('refuses a caller who is not signed in', async () => {
    const r = await request(app).post('/api/tickets/bulk-assign').set('x-sscc-request', '1').send({ ticketIds: [], userId: ada.id });
    expect(r.status).toBe(401);
  });
});

describe('bulk assignment by an Admin', () => {
  it('lists people and roles from the database', async () => {
    const o = (await admin.get('/tickets/bulk-assign/options')).body;
    expect(o.people.map((p: { name: string }) => p.name)).toEqual(['Ada Admin', 'Leo Lead', 'Max Manager', 'Mia Manager']);
    expect(o.roles).toEqual(expect.arrayContaining([
      { id: roles.manager.id, name: 'Manager', people: 2 }, // the inactive one is not counted
      expect.objectContaining({ name: 'Team Lead', people: 1 }),
      expect.objectContaining({ name: 'Admin', people: 1 }),
    ]));
  });

  it('assigns every selected ticket to one person, with the usual history and notifications', async () => {
    const a = await ticket('One'), b = await ticket('Two', max.id);
    const r = await admin.post('/tickets/bulk-assign', { ticketIds: [a.id, b.id, a.id], userId: mia.id });
    expect(r.status, r.text).toBe(200);
    expect([r.body.assigned, r.body.unchanged, r.body.failed]).toEqual([2, 0, 0]);
    expect([await assigneeOf(a.id), await assigneeOf(b.id)]).toEqual([mia.id, mia.id]);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('ASSIGNED');
    expect(await prisma.activity.count({ where: { ticketId: b.id, type: 'TICKET_REASSIGNED' } })).toBe(1);
    // Mia hears once for the batch; Max, who had ticket Two, can no longer open it and is not told about it.
    expect(await prisma.notification.count({ where: { userId: mia.id, type: 'TICKETS_BULK_ASSIGNED', title: '2 new tickets have been assigned to you by Ada Admin' } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: max.id, ticketId: b.id, type: 'TICKET_REASSIGNED' } })).toBe(0);
    // The list shows the new assignee.
    const listed = (await admin.get(`/tickets?assignee=${mia.id}&open=1`)).body.items.map((x: { number: string }) => x.number);
    expect(listed).toEqual(expect.arrayContaining([a.number, b.number]));
  });

  it('shares tickets among the active people in a role, fewest open tickets first', async () => {
    await prisma.ticket.updateMany({ data: { assigneeId: null, status: 'NEW' } });
    const already = await ticket('Already with Max', max.id);
    const picked = [await ticket('R1'), await ticket('R2'), await ticket('R3')];
    const r = await admin.post('/tickets/bulk-assign', { ticketIds: [already.id, ...picked.map((t) => t.id)], roleId: roles.manager.id });
    expect(r.status, r.text).toBe(200);
    expect([r.body.assigned, r.body.unchanged, r.body.failed]).toEqual([3, 1, 0]);
    expect(await assigneeOf(already.id)).toBe(max.id); // stays with its manager
    const owners = await Promise.all(picked.map((t) => assigneeOf(t.id)));
    expect(owners.every((o) => o === mia.id || o === max.id)).toBe(true);
    // Max started with one open ticket, so Mia gets two of the three.
    expect(owners.filter((o) => o === mia.id)).toHaveLength(2);
    expect(owners).not.toContain(gone.id);
  });

  it('reports the tickets it could not assign, and assigns the rest', async () => {
    const open = await ticket('Open');
    const done = await ticket('Closed');
    await prisma.ticket.update({ where: { id: done.id }, data: { status: 'CLOSED', closedAt: new Date() } });
    const deleted = await ticket('Deleted');
    await prisma.ticket.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
    const missing = '00000000-0000-4000-8000-000000000000';
    const r = await admin.post('/tickets/bulk-assign', { ticketIds: [open.id, done.id, deleted.id, missing], userId: max.id });
    expect(r.status, r.text).toBe(200);
    expect([r.body.assigned, r.body.failed]).toEqual([1, 3]);
    const failed = Object.fromEntries(r.body.results.filter((x: { outcome: string }) => x.outcome === 'failed').map((x: { ticketId: string; error: string }) => [x.ticketId, x.error]));
    expect(failed[done.id]).toMatch(/Reopen/);
    expect(failed[deleted.id]).toMatch(/deleted/);
    expect(failed[missing]).toBe('Ticket not found.');
    expect(await assigneeOf(open.id)).toBe(max.id);
    expect(await assigneeOf(done.id)).toBeNull();
  });

  it('refuses bad requests', async () => {
    const t = await ticket('Bad');
    const bad = [
      { ticketIds: [], userId: mia.id },
      { ticketIds: [t.id] },
      { ticketIds: [t.id], userId: mia.id, roleId: roles.manager.id },
      { ticketIds: ['not-an-id'], userId: mia.id },
      { ticketIds: Array.from({ length: 101 }, () => t.id), userId: mia.id },
      { ticketIds: [t.id], userId: gone.id },
    ];
    for (const body of bad) expect((await admin.post('/tickets/bulk-assign', body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    const nobody = await makeRole('Empty Role', ['tickets.view']);
    expect((await admin.post('/tickets/bulk-assign', { ticketIds: [t.id], roleId: nobody.id })).status).toBe(400);
    expect((await admin.post('/tickets/bulk-assign', { ticketIds: [t.id], roleId: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
    expect(await assigneeOf(t.id)).toBeNull();
  });

  it('keeps single assignment working for Admins', async () => {
    const t = await ticket('Single');
    expect((await admin.put(`/tickets/${t.number}/assignee`, { assigneeId: max.id })).status).toBe(200);
    expect(await assigneeOf(t.id)).toBe(max.id);
  });
});

describe('bulk assignment notifications', () => {
  const unread = async (c: Client) => (await c.get('/notifications/unread-count')).body.count as number;
  const fresh = async () => { await prisma.notification.deleteMany(); await prisma.ticket.updateMany({ data: { assigneeId: null, status: 'NEW' } }); };

  it.each([1, 2, 6])('sends one notification for %i tickets, with the count, and none per ticket', async (n) => {
    await fresh();
    const picked: { id: string; number: string }[] = [];
    for (let i = 0; i < n; i++) picked.push(await ticket(`Batch of ${n}, #${i + 1}`));
    const before = await unread(manager);
    const r = await admin.post('/tickets/bulk-assign', { ticketIds: picked.map((t) => t.id), userId: mia.id });
    expect(r.body.assigned).toBe(n);
    const mine = await prisma.notification.findMany({ where: { userId: mia.id } });
    expect(mine).toHaveLength(1);
    const [only] = mine;
    expect(only!.type).toBe('TICKETS_BULK_ASSIGNED');
    expect(only!.title).toBe(n === 1 ? '1 new ticket has been assigned to you by Ada Admin' : `${n} new tickets have been assigned to you by Ada Admin`);
    for (const t of picked) expect(only!.body).toContain(t.number);
    // One ticket links to it; several link to the person's own tickets in the app.
    expect(only!.ticketId).toBe(n === 1 ? picked[0]!.id : null);
    // The person sees it, unread, and the unread count goes up by exactly one.
    expect(await unread(manager)).toBe(before + 1);
    const listed = (await manager.get('/notifications?unread=1')).body.items;
    expect(listed.map((x: { title: string }) => x.title)).toEqual([only!.title]);
    expect((await manager.patch(`/notifications/${only!.id}`, { read: true })).status).toBe(200);
    expect(await unread(manager)).toBe(before);
    expect((await manager.patch(`/notifications/${only!.id}`, { read: false })).status).toBe(200);
    expect(await unread(manager)).toBe(before + 1);
  });

  it('tells each person in a role once, with their own count', async () => {
    await fresh();
    const picked: { id: string; number: string }[] = [];
    for (let i = 0; i < 5; i++) picked.push(await ticket(`Role batch #${i + 1}`));
    await admin.post('/tickets/bulk-assign', { ticketIds: picked.map((t) => t.id), roleId: roles.manager.id });
    const got = await prisma.notification.findMany({ where: { type: 'TICKETS_BULK_ASSIGNED' }, select: { userId: true, title: true } });
    const counts = await Promise.all([mia, max].map(async (u) => prisma.ticket.count({ where: { assigneeId: u.id, id: { in: picked.map((t) => t.id) } } })));
    expect(got).toHaveLength(2);
    expect(got.find((g) => g.userId === mia.id)?.title).toBe(`${counts[0]} new tickets have been assigned to you by Ada Admin`);
    expect(got.find((g) => g.userId === max.id)?.title).toBe(`${counts[1]} new ticket${counts[1] === 1 ? ' has' : 's have'} been assigned to you by Ada Admin`);
    expect(await prisma.notification.count({ where: { type: { in: ['TICKET_ASSIGNED', 'TICKET_REASSIGNED'] } } })).toBe(0);
  });

  it('sends nothing when nothing was assigned, or to the Admin assigning to themselves', async () => {
    await fresh();
    const t = await ticket('Self');
    await prisma.notification.deleteMany(); // the usual new-ticket notice
    await admin.post('/tickets/bulk-assign', { ticketIds: [t.id], userId: ada.id });
    await admin.post('/tickets/bulk-assign', { ticketIds: [t.id], userId: ada.id }); // unchanged the second time
    expect(await prisma.notification.count()).toBe(0);
  });

  it('leaves single assignment notifications as they were', async () => {
    await fresh();
    const a = await ticket('Single A'), b = await ticket('Single B');
    await admin.put(`/tickets/${a.number}/assignee`, { assigneeId: mia.id });
    await admin.put(`/tickets/${b.number}/assignee`, { assigneeId: mia.id });
    const mine = await prisma.notification.findMany({ where: { userId: mia.id }, select: { type: true, title: true, ticketId: true } });
    expect(mine).toEqual(expect.arrayContaining([
      { type: 'TICKET_ASSIGNED', title: 'Ticket assigned to you', ticketId: a.id },
      { type: 'TICKET_ASSIGNED', title: 'Ticket assigned to you', ticketId: b.id },
    ]));
    expect(mine).toHaveLength(2);
  });
});

describe('bulk assignment by a Developer', () => {
  type Row = { ticketId: string; outcome: string; error?: string };
  let dana: U, dev2: U, off: U, readOnly: U, dev: Client, dev2Client: Client, roleId: string;
  const perms = ['dashboard.view', 'tickets.view', 'tickets.reply', 'tickets.internal_notes', 'tickets.change_status', 'tickets.assign'] as const;
  const assign = (c: Client, ids: string[], userId: string) => c.post('/tickets/bulk-assign', { ticketIds: ids, userId });
  beforeAll(async () => {
    const role = await makeRole('Developer', [...perms]); roleId = role.id;
    const senior = await makeRole('Senior Developer', [...perms, 'tickets.view_all']);
    const viewer = await makeRole('Developer without assign', ['tickets.view']);
    await prisma.role.updateMany({ where: { id: { in: [role.id, senior.id, viewer.id] } }, data: { type: 'DEVELOPER' } });
    dana = await makeUser('Dev Dana', senior.id); // sees every ticket, still only hands over her own
    dev2 = await makeUser('Dev Eli', role.id);
    readOnly = await makeUser('Dev Ro', viewer.id);
    off = await makeUser('Dev Off', role.id);
    await prisma.user.update({ where: { id: off.id }, data: { isActive: false } });
    dev = await signIn(dana); dev2Client = await signIn(dev2);
  });

  it('offers only the other active Developers, and no roles', async () => {
    const o = (await dev.get('/tickets/bulk-assign/options')).body;
    expect(o.people.map((p: { name: string }) => p.name)).toEqual(['Dev Eli', 'Dev Ro']);
    expect(o.roles).toEqual([]);
  });

  it('hands over their tickets, keeping status, conversation, notes and earlier notifications, and tells the new Developer once', async () => {
    const a = await ticket('Dev one', dana.id), b = await ticket('Dev two', dana.id), c = await ticket('Dev three', dana.id);
    await dev.put(`/tickets/${a.id}/status`, { status: 'IN_PROGRESS' });
    await dev.put(`/tickets/${b.id}/status`, { status: 'WAITING_FOR_CUSTOMER' });
    expect((await dev.post(`/tickets/${a.id}/replies`, { body: 'Looking into it' })).status).toBe(201);
    expect((await dev.post(`/tickets/${a.id}/notes`, { body: 'Null pointer in checkout' })).status).toBe(201);
    const snap = async () => ({
      tickets: await prisma.ticket.findMany({ where: { id: { in: [a.id, b.id, c.id] } }, orderBy: { number: 'asc' }, select: { number: true, status: true, priority: true, subject: true, description: true, createdAt: true, firstResponseAt: true } }),
      replies: await prisma.ticketReply.findMany({ where: { ticketId: a.id } }), notes: await prisma.ticketNote.findMany({ where: { ticketId: a.id } }),
    });
    const before = await snap();
    const history = await prisma.activity.findMany({ where: { ticketId: { in: [a.id, b.id, c.id] } }, select: { id: true } });
    const notices = await prisma.notification.findMany({ orderBy: { id: 'asc' } });
    const r = await assign(dev, [a.id, b.id, c.id], dev2.id);
    expect(r.status, r.text).toBe(200);
    expect([r.body.assigned, r.body.unchanged, r.body.failed]).toEqual([3, 0, 0]);
    for (const t of [a, b, c]) expect(await assigneeOf(t.id)).toBe(dev2.id);
    expect(await snap()).toEqual(before);
    expect(await prisma.activity.count({ where: { id: { in: history.map((x) => x.id) } } })).toBe(history.length);
    expect(await prisma.activity.count({ where: { ticketId: { in: [a.id, b.id, c.id] }, type: 'TICKET_REASSIGNED', actorName: 'Dev Dana', summary: { endsWith: 'reassigned from Dev Dana to Dev Eli' } } })).toBe(3);
    expect(await prisma.auditLog.count({ where: { action: 'ticket.assign', actorId: dana.id } })).toBe(3);
    const now = await prisma.notification.findMany({ orderBy: { id: 'asc' } });
    const added = now.filter((x) => !notices.some((n) => n.id === x.id));
    expect(now.filter((x) => notices.some((n) => n.id === x.id))).toEqual(notices);
    expect(added.map((x) => [x.userId, x.type, x.title])).toEqual([[dev2.id, 'TICKETS_BULK_ASSIGNED', '3 new tickets have been assigned to you by Dev Dana']]);
    for (const t of [a, b, c]) expect((await dev2Client.get(`/tickets/${t.number}`)).body.assignee.id).toBe(dev2.id);
  });

  it('refuses tickets that are not theirs, whether they can see them or not', async () => {
    const mine = await ticket('Mine', dana.id), managers = await ticket('Of a manager', max.id), nobody = await ticket('Of nobody');
    const r = await assign(dev, [mine.id, managers.id, nobody.id], dev2.id);
    expect([r.body.assigned, r.body.failed]).toEqual([1, 2]);
    const why = (id: string) => (r.body.results as Row[]).find((x) => x.ticketId === id)!.error;
    expect([why(managers.id), why(nobody.id)]).toEqual(['This ticket is not assigned to you.', 'This ticket is not assigned to you.']);
    expect([await assigneeOf(managers.id), await assigneeOf(nobody.id)]).toEqual([max.id, null]);
    // Without "View all tickets" such a ticket is not even acknowledged.
    const hidden = await assign(dev2Client, [managers.id], dana.id);
    expect(hidden.body.results[0]).toMatchObject({ outcome: 'failed', number: null, error: 'Ticket not found.' });
    expect(await assigneeOf(managers.id)).toBe(max.id);
  });

  it('refuses anyone but another active Developer, and whole roles', async () => {
    const t = await ticket('Stays', dana.id);
    for (const id of [dana.id, max.id, ada.id, leo.id, off.id, '00000000-0000-4000-8000-000000000000']) expect((await assign(dev, [t.id], id)).status).toBe(400);
    expect((await dev.post('/tickets/bulk-assign', { ticketIds: [t.id], roleId })).status).toBe(403);
    const ro = await signIn(readOnly);
    expect((await ro.get('/tickets/bulk-assign/options')).status).toBe(403);
    expect((await assign(ro, [t.id], dev2.id)).status).toBe(403);
    expect(await assigneeOf(t.id)).toBe(dana.id);
  });

  it('moves a ticket once when it is handed over twice at the same moment', async () => {
    const t = await ticket('Race', dana.id);
    const rs = await Promise.all([assign(dev, [t.id], dev2.id), assign(dev, [t.id], readOnly.id)]);
    expect(rs.map((r) => r.body.assigned).sort()).toEqual([0, 1]);
    expect(await prisma.activity.count({ where: { ticketId: t.id, type: 'TICKET_REASSIGNED' } })).toBe(1);
  });

  it('keeps finished tickets where they are, and single assignment as it was', async () => {
    const done = await ticket('Done', dana.id), one = await ticket('One at a time', dana.id);
    await prisma.ticket.update({ where: { id: done.id }, data: { status: 'COMPLETED' } });
    expect((await assign(dev, [done.id], dev2.id)).body.results[0].error).toMatch(/Reopen/);
    expect(await assigneeOf(done.id)).toBe(dana.id);
    expect((await dev.put(`/tickets/${one.number}/assignee`, { assigneeId: dev2.id })).status).toBe(200);
    expect(await assigneeOf(one.id)).toBe(dev2.id);
    expect(await prisma.notification.count({ where: { userId: dev2.id, ticketId: one.id, type: 'TICKET_REASSIGNED', title: 'Ticket reassigned to you' } })).toBe(1);
    // An Admin can still move anything, to anyone.
    expect((await assign(admin, [one.id], max.id)).body.assigned).toBe(1);
  });
});

describe('who is notified about a ticket', () => {
  type N = { type: string; title: string; ticket: { number: string } | null; customer: { id: string } | null };
  const perms = ['dashboard.view', 'tickets.view', 'tickets.reply', 'tickets.edit', 'tickets.change_status', 'tickets.change_priority', 'tickets.assign'] as const;
  let one: U, two: U, seller: U, c1: Client, c2: Client, account: string;
  const inbox = async (c: Client) => { const r = await c.get('/notifications?pageSize=100'); expect(r.status, r.text).toBe(200); return r.body.items as N[]; };
  const told = async (u: U, ticketId: string) => (await prisma.notification.findMany({ where: { userId: u.id, ticketId }, orderBy: { createdAt: 'asc' } })).map((n) => n.type);
  beforeAll(async () => {
    const role = await makeRole('Developer of tickets', [...perms]);
    const sales = await makeRole('Sales with accounts', ['leads.view']);
    one = await makeUser('Dev One', role.id); two = await makeUser('Dev Two', role.id); seller = await makeUser('Sal Seller', sales.id);
    [c1, c2] = await Promise.all([signIn(one), signIn(two)]);
    account = (await admin.post('/customers', { name: 'Beta Owner', company: 'Beta', email: 'owner@beta.test' })).body.id;
  });

  it('tells no other Developer about replies, logged customer messages, status or priority', async () => {
    const t = await ticket('Only for One', one.id);
    expect((await c1.post(`/tickets/${t.id}/replies`, { body: 'On it' })).status).toBe(201);
    expect((await c1.post(`/tickets/${t.id}/replies`, { body: 'They called', fromCustomer: true })).status).toBe(201);
    expect((await admin.post(`/tickets/${t.id}/replies`, { body: 'They called again', fromCustomer: true })).status).toBe(201);
    expect((await c1.put(`/tickets/${t.id}/priority`, { priority: 'HIGH' })).status).toBe(200);
    expect((await c1.put(`/tickets/${t.id}/status`, { status: 'IN_PROGRESS' })).status).toBe(200);
    expect(await told(two, t.id)).toEqual([]);
    expect(await told(one, t.id)).toEqual(['TICKET_ASSIGNED', 'CUSTOMER_REPLIED']);
    expect(await told(ada, t.id)).toEqual(expect.arrayContaining(['MANAGER_REPLIED', 'PRIORITY_CHANGED', 'STATUS_CHANGED']));
  });

  it('leaves nobody with a link to a ticket that was handed to someone else', async () => {
    const t = await ticket('Moves on', two.id);
    expect((await inbox(c2)).find((n) => n.ticket?.number === t.number)).toMatchObject({ type: 'TICKET_ASSIGNED' });
    expect((await c2.get(`/tickets/${t.number}`)).status).toBe(200); // the link works while it is theirs
    expect((await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: one.id })).status).toBe(200);
    expect(await told(two, t.id)).toEqual(['TICKET_ASSIGNED']); // nothing new about a ticket they can no longer open
    expect((await c1.post(`/tickets/${t.id}/replies`, { body: 'Mine now', fromCustomer: true })).status).toBe(201);
    expect(await told(two, t.id)).toEqual(['TICKET_ASSIGNED']);

    // The ticket itself stays closed to them; the earlier notice is kept, but no longer leads there.
    expect((await c2.get(`/tickets/${t.number}`)).body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Ticket not found.' });
    const mine = await inbox(c2);
    expect(mine.length).toBeGreaterThan(0);
    for (const n of mine) if (n.ticket) expect((await c2.get(`/tickets/${n.ticket.number}`)).status, n.title).toBe(200);
    expect(mine.some((n) => n.ticket?.number === t.number)).toBe(false);
    expect(mine.every((n) => n.customer === null)).toBe(true); // nor to a customer they cannot open
    // Everyone who may open it has the right link, and it returns with the ticket.
    for (const c of [c1, admin]) for (const n of await inbox(c)) if (n.ticket) expect((await c.get(`/tickets/${n.ticket.number}`)).status, n.title).toBe(200);
    expect((await inbox(c1)).find((n) => n.ticket?.number === t.number)).toMatchObject({ type: 'TICKET_REASSIGNED', title: 'Ticket reassigned to you' });
    expect((await admin.put(`/tickets/${t.id}/assignee`, { assigneeId: two.id })).status).toBe(200);
    expect((await inbox(c2)).filter((n) => n.ticket?.number === t.number)).toHaveLength(2);
  });

  it('still tells a former assignee who may open the ticket anyway, and skips an account manager who may not', async () => {
    await prisma.customer.update({ where: { id: account }, data: { accountManagerId: seller.id } });
    const r = await admin.post('/tickets', { customerId: account, subject: 'For Beta', description: 'Details', assigneeId: leo.id });
    expect(r.status, r.text).toBe(201);
    expect((await admin.put(`/tickets/${r.body.id}/assignee`, { assigneeId: one.id })).status).toBe(200);
    expect(await told(leo, r.body.id)).toEqual(['TICKET_ASSIGNED', 'TICKET_REASSIGNED']); // sees every ticket
    expect((await c1.post(`/tickets/${r.body.id}/replies`, { body: 'Hi', fromCustomer: true })).status).toBe(201);
    expect(await told(seller, r.body.id)).toEqual([]); // their role opens no tickets
    // An account manager whose role opens tickets is told, as before.
    await prisma.customer.update({ where: { id: account }, data: { accountManagerId: mia.id } });
    expect((await c1.post(`/tickets/${r.body.id}/replies`, { body: 'Hi again', fromCustomer: true })).status).toBe(201);
    expect(await told(mia, r.body.id)).toEqual(['CUSTOMER_REPLIED']);
  });
});
