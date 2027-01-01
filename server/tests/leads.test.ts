// Lead Management, the Developer and Sales Executive roles, and the role-appropriate dashboards.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MANAGER_PERMISSIONS, type Permission } from '@sscc/shared';
import { sendDueFollowUps } from '../src/services/leads.ts';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

// The role part of the lead migration, run again here because reset() empties the Role table.
const migration = readFileSync(path.join(import.meta.dirname, '../prisma/migrations/20261220090000_leads/migration.sql'), 'utf8');
const roleSql = migration.slice(migration.indexOf('-- Developer:')).split(/;\s*\n/).map((s) => s.trim()).filter((s) => s.replace(/--.*$/gm, '').trim());
const runRoleSql = async () => { for (const s of roleSql) await prisma.$executeRawUnsafe(s); };
const permsOf = async (name: string) => (await prisma.role.findFirstOrThrow({ where: { name }, include: { permissions: true } })).permissions.map((p) => p.permission).sort();

const DEVELOPER: Permission[] = ['dashboard.view', 'customers.view', 'tickets.view', 'tickets.change_status', 'tickets.change_priority', 'tickets.reply', 'tickets.internal_notes'];
const SALES_BEFORE: Permission[] = ['customers.view', 'customers.view_all', 'dashboard.view', 'reports.view', 'services.view', 'tickets.view'];
const LEAD_PERMS: Permission[] = ['leads.view', 'leads.create', 'leads.edit', 'leads.convert'];

let admin: Client, manager: Client, sam: Client, sara: Client, dev: Client, otherDev: Client;
let adminId = '', managerId = '', samId = '', saraId = '', devId = '';
const lead = (c: Client, body: object) => c.post('/leads', { businessName: 'Bright Bakes', contactName: 'Priya Rao', email: 'priya@brightbakes.test', phone: '9845012345', source: 'REFERRAL', ...body });

beforeAll(async () => {
  const R = await reset();
  // The Sales Executive role as it exists in the user's database, before the migration.
  await makeRole('Sales Executive', ['customers.view', 'customers.view_all', 'dashboard.view', 'reports.view', 'services.view', 'tickets.view']);
  await runRoleSql();
  const salesRole = await prisma.role.findFirstOrThrow({ where: { name: 'Sales Executive' } });
  const devRole = await prisma.role.findFirstOrThrow({ where: { name: 'Developer' } });
  const a = await makeUser('Ada Admin', R.admin.id); adminId = a.id; admin = await signIn(a);
  const m = await makeUser('Mo Manager', R.manager.id); managerId = m.id; manager = await signIn(m);
  // Sales people as the team would set them up: the reused role, without seeing every customer.
  const ownRole = await makeRole('Sales (own customers)', [...LEAD_PERMS, 'dashboard.view', 'customers.view']);
  const s1 = await makeUser('Sam Sales', ownRole.id); samId = s1.id; sam = await signIn(s1);
  const s2 = await makeUser('Sara Sales', salesRole.id); saraId = s2.id; sara = await signIn(s2);
  const d1 = await makeUser('Dev Dana', devRole.id); devId = d1.id; dev = await signIn(d1);
  otherDev = await signIn(await makeUser('Dev Omar', devRole.id));
});

describe('roles', () => {
  it('adds a Developer role and reuses the existing Sales Executive role', async () => {
    expect(await prisma.role.count({ where: { name: 'Sales Executive' } })).toBe(1);
    expect(await permsOf('Sales Executive')).toEqual([...SALES_BEFORE, ...LEAD_PERMS].sort());
    expect(await permsOf('Developer')).toEqual([...DEVELOPER].sort());
    expect((await prisma.role.findFirstOrThrow({ where: { name: 'Developer' } })).isSystem).toBe(false);
  });

  it('leaves Admin and Manager alone, and running it again changes nothing', async () => {
    await prisma.rolePermission.deleteMany({ where: { role: { name: 'Developer' }, permission: 'tickets.internal_notes' } }); // an admin's own change
    await runRoleSql();
    expect(await prisma.role.count({ where: { name: { in: ['Developer', 'Sales Executive'] } } })).toBe(2);
    expect(await permsOf('Developer')).not.toContain('tickets.internal_notes');
    expect(await permsOf('Manager')).toEqual([...DEFAULT_MANAGER_PERMISSIONS].sort());
    expect(await prisma.rolePermission.count({ where: { role: { key: 'ADMIN' } } })).toBe(0); // Admin holds everything implicitly
    await prisma.rolePermission.create({ data: { roleId: (await prisma.role.findFirstOrThrow({ where: { name: 'Developer' } })).id, permission: 'tickets.internal_notes' } });
  });

  it('gives the Admin every lead permission, and lists the lead permissions for custom roles', async () => {
    const me = (await admin.get('/auth/me')).body;
    for (const p of ['leads.view_all', 'leads.assign', 'leads.convert']) expect(me.permissions).toContain(p);
    const roles = (await admin.get('/roles')).body as { name: string; permissions: string[] }[];
    expect(roles.find((r) => r.name === 'Manager')!.permissions).not.toContain('leads.view');
  });
});

describe('leads', () => {
  let ld = '';
  it('a sales person registers a lead they own, with a number and a history', async () => {
    const r = await lead(sam, { businessType: 'Bakery', requirements: 'WhatsApp ordering', nextFollowUpAt: new Date(Date.now() + 86_400_000).toISOString(), followUpNote: 'Send the brochure' });
    expect(r.status, r.text).toBe(201);
    expect(r.body.number).toMatch(/^LD-\d{4}-00001$/);
    ld = r.body.number;
    const d = (await sam.get(`/leads/${ld}`)).body;
    expect(d).toMatchObject({ businessName: 'Bright Bakes', contactName: 'Priya Rao', email: 'priya@brightbakes.test', businessType: 'Bakery', source: 'REFERRAL', stage: 'NEW', owner: { id: samId }, customer: null });
    expect(d.history.map((h: { type: string }) => h.type).sort()).toEqual(['CREATED', 'FOLLOW_UP']);
  });

  it('needs an email or a phone, and refuses the same contact twice', async () => {
    const none = await lead(sam, { email: '', phone: '' });
    expect(none.status).toBe(400);
    expect(none.body.error.details.email).toMatch(/email address or a phone/);
    const again = await lead(sam, { businessName: 'Bright Bakes 2', phone: '' });
    expect(again.status, again.text).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'DUPLICATE_LEAD', message: expect.stringContaining(ld) });
    // Another sales person learns only that someone has it.
    const other = await lead(sara, { email: '', phone: '9845012345' });
    expect(other.status).toBe(409);
    expect(other.body.error.message).not.toContain(ld);
  });

  it('keeps sales people to their own leads; the Admin sees and assigns all of them', async () => {
    const s = await lead(sara, { businessName: 'Sunrise Salon', contactName: 'Kavya', email: 'kavya@sunrise.test', phone: '' });
    expect(s.status, s.text).toBe(201);
    expect((await sam.get(`/leads/${s.body.number}`)).status).toBe(404);
    expect((await sam.patch(`/leads/${s.body.number}`, { stage: 'CONTACTED' })).status).toBe(404);
    expect((await sam.get('/leads')).body.items.map((l: { number: string }) => l.number)).toEqual([ld]);
    expect((await admin.get('/leads')).body.total).toBe(2);
    // Only someone with leads.assign moves a lead to another person.
    expect((await sara.patch(`/leads/${s.body.number}`, { ownerId: samId })).status).toBe(403);
    expect((await sara.post('/leads', { businessName: 'X', contactName: 'Y', email: 'y@x.test', ownerId: samId })).status).toBe(403);
    expect((await admin.patch(`/leads/${s.body.number}`, { ownerId: samId })).status).toBe(200);
    expect((await sam.get(`/leads/${s.body.number}`)).status).toBe(200);
    const notice = await prisma.notification.findFirstOrThrow({ where: { userId: samId, type: 'LEAD_ASSIGNED' } });
    expect(notice.leadId).toBe(s.body.id);
    expect((await sam.get('/notifications')).body.items[0]).toMatchObject({ type: 'LEAD_ASSIGNED', lead: { number: s.body.number } });
    // Sara registered it, so she can still open it; owners must be able to work leads.
    expect((await sara.get(`/leads/${s.body.number}`)).status).toBe(200);
    expect((await admin.patch(`/leads/${s.body.number}`, { ownerId: managerId })).status).toBe(400);
    expect((await admin.patch(`/leads/${s.body.number}`, { ownerId: saraId })).status).toBe(200);
  });

  it('refuses people without lead permissions, on the server', async () => {
    for (const c of [manager, dev]) {
      expect((await c.get('/leads')).status).toBe(403);
      expect((await lead(c, { email: 'z@z.test' })).status).toBe(403);
    }
    const viewOnly = await signIn(await makeUser('Vic Viewer', (await makeRole('Lead viewer', ['leads.view'])).id));
    expect((await viewOnly.get('/leads')).status).toBe(200);
    expect((await lead(viewOnly, { email: 'v@v.test' })).status).toBe(403);
    expect((await viewOnly.post(`/leads/${ld}/convert`)).status).toBe(403);
  });

  it('a first call that connects moves a new lead to Contacted; the other stages are chosen by hand', async () => {
    const r = await sam.post(`/leads/${ld}/interactions`, { kind: 'CALL', outcome: 'CONNECTED', body: 'Spoke to Priya; wants a demo next week', requestId: randomUUID() });
    expect(r.status, r.text).toBe(201);
    let d = (await sam.get(`/leads/${ld}`)).body;
    expect(d.stage).toBe('CONTACTED');
    expect(d.lastContactedAt).toBeTruthy();
    expect(d.history[0]).toMatchObject({ type: 'STAGE_CHANGED', summary: 'Stage changed from New to Contacted' });
    expect(d.history[1]).toMatchObject({ type: 'CALL', body: 'Spoke to Priya; wants a demo next week', actorName: 'Sam Sales' });
    for (const stage of ['INTERESTED', 'FOLLOW_UP']) expect((await sam.patch(`/leads/${ld}`, { stage })).status).toBe(200);
    d = (await sam.get(`/leads/${ld}`)).body;
    expect(d.stage).toBe('FOLLOW_UP');
    expect(d.history[0].summary).toBe('Stage changed from Interested to Follow-up');
  });

  it('no longer takes interactions typed in by hand, and keeps those there are', async () => {
    await prisma.leadActivity.create({ data: { leadId: (await prisma.lead.findUniqueOrThrow({ where: { number: ld } })).id, type: 'MEETING', summary: 'Meeting or demo', body: 'Demo went well', actorName: 'Sam Sales' } });
    const before = (await sam.get(`/leads/${ld}`)).body.history;
    for (const kind of ['CALL', 'EMAIL', 'MEETING', 'MESSAGE', 'NOTE']) expect((await sam.post(`/leads/${ld}/interactions`, { kind, body: 'Typed in' })).status).toBe(400);
    const after = (await sam.get(`/leads/${ld}`)).body.history;
    expect(after).toEqual(before);
    expect(after[0]).toMatchObject({ type: 'MEETING', summary: 'Meeting or demo', body: 'Demo went well' });
  });

  it('completes a planned follow-up, once, and can plan the next one with it', async () => {
    const n = (await lead(sam, { businessName: 'Done Ltd', contactName: 'D', email: 'd@done.test', phone: '', nextFollowUpAt: new Date(Date.now() - 60_000).toISOString(), followUpNote: 'Send the price list' })).body.number;
    const [a, b] = await Promise.all([sam.patch(`/leads/${n}`, { followUpDone: true }), sam.patch(`/leads/${n}`, { followUpDone: true })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    let d = (await sam.get(`/leads/${n}`)).body;
    expect(d).toMatchObject({ nextFollowUpAt: null, followUpNote: '', stage: 'NEW' });
    const done = () => d.history.filter((h: { type: string }) => h.type === 'FOLLOW_UP_DONE');
    expect(done()).toHaveLength(1);
    expect(done()[0]).toMatchObject({ summary: expect.stringContaining('Follow-up done (planned for'), body: 'Send the price list' });
    expect(d.history.some((h: { summary: string }) => h.summary === 'Follow-up cleared')).toBe(false);
    const next = new Date(Date.now() + 86_400_000).toISOString();
    await sam.patch(`/leads/${n}`, { nextFollowUpAt: new Date(Date.now() + 3_600_000).toISOString() });
    await sam.patch(`/leads/${n}`, { followUpDone: true, nextFollowUpAt: next, followUpNote: 'Ring again' });
    d = (await sam.get(`/leads/${n}`)).body;
    expect(d).toMatchObject({ nextFollowUpAt: next, followUpNote: 'Ring again' });
    expect(done()).toHaveLength(2);
    expect((await sara.patch(`/leads/${n}`, { followUpDone: true })).status).toBe(404);
    await prisma.lead.deleteMany({ where: { number: n } });
  });

  it('shows leads at the stages there were before as Follow-up, without changing them', async () => {
    const old: string[] = [];
    for (const stage of ['MEETING', 'NEGOTIATION', 'PROPOSAL_SENT'] as const) {
      const n = (await lead(sam, { businessName: `Old ${stage}`, contactName: 'O', email: `${stage.toLowerCase()}@old.test`, phone: '' })).body.number as string;
      await prisma.lead.update({ where: { number: n }, data: { stage } }); old.push(n);
    }
    for (const n of old) expect((await sam.get(`/leads/${n}`)).body.stage).toBe('FOLLOW_UP');
    const numbers = (b: { items: { number: string; stage: string }[] }) => b.items.filter((l) => old.includes(l.number)).map((l) => l.stage);
    for (const q of ['stage=FOLLOW_UP', 'stage=NEW,CONTACTED,INTERESTED,FOLLOW_UP', 'stage=PROPOSAL_SENT', 'sort=stage&dir=asc']) expect(numbers((await sam.get(`/leads?pageSize=100&${q}`)).body), q).toEqual(['FOLLOW_UP', 'FOLLOW_UP', 'FOLLOW_UP']);
    expect(numbers((await sam.get('/leads?pageSize=100&stage=INTERESTED')).body)).toEqual([]);
    const column = (await sam.get('/leads/board')).body.columns.find((c: { stage: string }) => c.stage === 'FOLLOW_UP');
    expect(numbers(column)).toHaveLength(3);
    expect(column.total).toBe((await sam.get('/leads?stage=FOLLOW_UP')).body.total);
    expect((await sam.get('/dashboard/sales')).body.leads.followUp).toBe(column.total);
    // Choosing Follow-up changes nothing for them, and the older stages cannot be given any more.
    expect((await sam.patch(`/leads/${old[0]}`, { stage: 'FOLLOW_UP' })).status).toBe(200);
    expect((await prisma.lead.findUniqueOrThrow({ where: { number: old[0]! } })).stage).toBe('MEETING');
    for (const stage of ['MEETING', 'NEGOTIATION', 'PROPOSAL_SENT']) expect((await sam.patch(`/leads/${old[0]}`, { stage })).status).toBe(400);
    expect((await sam.patch(`/leads/${old[0]}`, { stage: 'INTERESTED' })).status).toBe(200);
    expect((await sam.get(`/leads/${old[0]}`)).body.history[0].summary).toBe('Stage changed from Follow-up to Interested');
    expect((await sam.post(`/leads/${old[1]}/convert`)).status).toBe(200);
    expect((await sam.get(`/leads/${old[1]}`)).body.stage).toBe('WON');
    await prisma.lead.deleteMany({ where: { number: { in: old } } }); await prisma.customer.deleteMany({ where: { email: { endsWith: '@old.test' } } });
  });

  it('marks a lead lost only with a reason, reopens it, and never marks it won by hand', async () => {
    expect((await sam.patch(`/leads/${ld}`, { stage: 'LOST' })).body.error.details.lostReason).toBeTruthy();
    expect((await sam.patch(`/leads/${ld}`, { stage: 'LOST', lostReason: 'Went with a competitor' })).status).toBe(200);
    expect((await sam.get(`/leads/${ld}`)).body).toMatchObject({ stage: 'LOST', lostReason: 'Went with a competitor' });
    expect((await sam.post(`/leads/${ld}/convert`)).body.error.code).toBe('LEAD_LOST');
    expect((await sam.patch(`/leads/${ld}`, { stage: 'FOLLOW_UP' })).status).toBe(200);
    expect((await sam.get(`/leads/${ld}`)).body.lostReason).toBe('');
    const won = await sam.patch(`/leads/${ld}`, { stage: 'WON' });
    expect(won.status).toBe(422);
    expect(won.body.error.code).toBe('CONVERT_TO_WIN');
  });
});

describe('follow-up reminders', () => {
  it('remind the owner once when the date arrives, and again for a new date', async () => {
    const r = await lead(sam, { businessName: 'Corner Cafe', contactName: 'Arun', email: 'arun@corner.test', phone: '', nextFollowUpAt: new Date(Date.now() - 60_000).toISOString(), followUpNote: 'Call about pricing' });
    expect(r.status, r.text).toBe(201);
    const lost = await lead(sam, { businessName: 'Gone Ltd', contactName: 'G', email: 'g@gone.test', phone: '', nextFollowUpAt: new Date(Date.now() - 60_000).toISOString() });
    await sam.patch(`/leads/${lost.body.number}`, { stage: 'LOST', lostReason: 'No budget' });
    const due = (await sam.get('/leads?followUp=due')).body.items.map((l: { number: string }) => l.number);
    expect(due).toEqual([r.body.number]);
    expect((await sam.get('/dashboard')).body.leads.followUpsDue).toBe(1);

    expect(await sendDueFollowUps()).toBe(1);
    expect(await sendDueFollowUps()).toBe(0);
    const n = await prisma.notification.findMany({ where: { userId: samId, type: 'LEAD_FOLLOW_UP_DUE' } });
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ leadId: r.body.id, title: 'Follow up with Arun (Corner Cafe)', body: 'Call about pricing' });

    await sam.patch(`/leads/${r.body.number}`, { followUpDone: true, nextFollowUpAt: new Date(Date.now() - 1000).toISOString(), followUpNote: 'Send quote' });
    expect(await sendDueFollowUps()).toBe(1);
    const history = (await sam.get(`/leads/${r.body.number}`)).body.history.map((h: { summary: string }) => h.summary);
    expect(history.filter((s: string) => s.startsWith('Follow-up set'))).toHaveLength(2);
  });
});

describe('converting a lead', () => {
  it('creates the customer once, keeps the lead history and owner, and links them both ways', async () => {
    const before = await prisma.customer.count();
    const r = await lead(sam, { businessName: 'Lotus Yoga', contactName: 'Meera Iyer', email: 'Meera@LotusYoga.test', phone: '9000011111' });
    expect(r.status, r.text).toBe(201);
    const m = (await sam.get(`/leads/${r.body.number}/matches`)).body;
    expect(m).toEqual({ email: null, others: [] });
    const c = await sam.post(`/leads/${r.body.number}/convert`);
    expect(c.status, c.text).toBe(200);
    expect(c.body).toMatchObject({ reused: false, visible: true, customerName: 'Meera Iyer' });
    expect(await prisma.customer.count()).toBe(before + 1);
    const customer = await prisma.customer.findUniqueOrThrow({ where: { id: c.body.customerId } });
    expect(customer).toMatchObject({ name: 'Meera Iyer', company: 'Lotus Yoga', email: 'meera@lotusyoga.test', phone: '9000011111', accountManagerId: samId, source: 'MANUAL' });

    const d = (await sam.get(`/leads/${r.body.number}`)).body;
    expect(d).toMatchObject({ stage: 'WON', owner: { id: samId }, customer: { id: customer.id, visible: true, tickets: null, openTickets: null } }); // Sam's role has no ticket access
    expect(d.convertedAt).toBeTruthy();
    expect(d.history.map((h: { type: string }) => h.type)).toEqual(['CONVERTED', 'CREATED']);
    // The sales person manages the relationship: the customer is theirs to open, and it points back at the lead.
    const page = (await sam.get(`/customers/${customer.id}`)).body;
    expect(page.leads).toEqual([expect.objectContaining({ number: r.body.number, stage: 'WON', owner: { id: samId, name: 'Sam Sales' } })]);
    expect((await sam.get(`/customers/${customer.id}/timeline`)).body.items.map((x: { summary: string }) => x.summary)).toContain(`Converted from lead ${r.body.number} (Lotus Yoga)`);
    // Once only, and the stage stays Won.
    expect((await sam.post(`/leads/${r.body.number}/convert`)).body.error.code).toBe('ALREADY_CONVERTED');
    expect((await sam.patch(`/leads/${r.body.number}`, { stage: 'FOLLOW_UP' })).body.error.code).toBe('LEAD_CONVERTED');
    // Calls are still recorded after conversion, for the relationship.
    expect((await sam.post(`/leads/${r.body.number}/interactions`, { kind: 'CALL', outcome: 'CONNECTED', body: 'Onboarding call', requestId: randomUUID() })).status).toBe(201);
  });

  it('reuses the existing customer with the same email instead of making a duplicate', async () => {
    const existing = (await admin.post('/customers', { name: 'Ravi Kumar', company: 'Kumar Traders', email: 'ravi@kumar.test', accountManagerId: adminId })).body.id;
    const count = await prisma.customer.count();
    const r = await lead(sara, { businessName: 'Kumar Traders', contactName: 'Ravi', email: 'RAVI@kumar.test', phone: '' });
    const m = (await sara.get(`/leads/${r.body.number}/matches`)).body;
    expect(m.email).toMatchObject({ id: existing, visible: true }); // Sara's role can see every customer
    const c = await sara.post(`/leads/${r.body.number}/convert`);
    expect(c.body).toMatchObject({ customerId: existing, reused: true });
    expect(await prisma.customer.count()).toBe(count);
    // The existing account manager is kept.
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: existing } })).accountManagerId).toBe(adminId);
    expect((await sara.get(`/leads/${r.body.number}`)).body.history[0].summary).toBe('Converted: linked to existing customer Ravi Kumar');
  });

  it('does not reveal or let anyone pick a customer they cannot open', async () => {
    const hidden = (await admin.post('/customers', { name: 'Hidden Co', email: 'owner@hidden.test' })).body.id;
    const r = await lead(sam, { businessName: 'Hidden Co', contactName: 'Owner', email: 'owner@hidden.test', phone: '' });
    expect((await sam.get(`/leads/${r.body.number}/matches`)).body).toEqual({ email: { visible: false }, others: [] });
    expect((await sam.post(`/leads/${r.body.number}/convert`, { customerId: hidden })).status).toBe(404);
    // Converting still reuses it rather than making a second record, but does not hand it to Sam: it stays without an
    // account manager, and Sam still cannot open it, its tickets or its name.
    const count = await prisma.customer.count();
    const c = await sam.post(`/leads/${r.body.number}/convert`);
    expect(c.body).toEqual({ customerId: hidden, customerName: null, reused: true, visible: false });
    expect(await prisma.customer.count()).toBe(count);
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: hidden } })).accountManagerId).toBeNull();
    expect((await sam.get(`/customers/${hidden}`)).status).toBe(404);
    expect((await sam.get('/customers')).body.items.map((x: { id: string }) => x.id)).not.toContain(hidden);
    const d = (await sam.get(`/leads/${r.body.number}`)).body;
    expect(d.stage).toBe('WON');
    expect(d.customer).toEqual({ id: hidden, name: null, company: '', email: '', accountManager: null, visible: false, tickets: null, openTickets: null, proposals: null, payments: null });
    expect(d.history[0].summary).toBe('Converted: linked to an existing customer');
    expect((await sam.get('/leads')).body.items.find((x: { number: string }) => x.number === r.body.number).customer).toEqual({ id: hidden });
  });

  it('keeps an existing customer\'s account manager when someone who cannot see it converts a lead with its email', async () => {
    const owned = (await admin.post('/customers', { name: 'Owned Co', email: 'boss@owned.test', accountManagerId: managerId })).body.id;
    const t = (await admin.post('/tickets', { customerId: owned, subject: 'Private issue', description: 'Details only the team may see', category: 'BUG' })).body.number;
    const r = await lead(sam, { businessName: 'Owned Co', contactName: 'Boss', email: 'BOSS@owned.test', phone: '' });
    const c = await sam.post(`/leads/${r.body.number}/convert`);
    expect(c.body).toMatchObject({ customerId: owned, reused: true, visible: false, customerName: null });
    const after = await prisma.customer.findUniqueOrThrow({ where: { id: owned } });
    expect(after.accountManagerId).toBe(managerId);
    expect((await sam.get(`/customers/${owned}`)).status).toBe(404);
    expect((await sam.get(`/customers/${owned}/timeline`)).status).toBe(404);
    expect((await sam.get(`/tickets/${t}`)).status).toBe(403); // Sam's role has no ticket access at all
    await prisma.ticket.updateMany({ where: { number: t }, data: { deletedAt: new Date() } }); // out of later counts
  });

  it('never opens an existing customer\'s tickets to a converter who can see tickets', async () => {
    // A role that works tickets (its own) and converts leads, but does not see every customer or ticket.
    const role = await makeRole('Tickets and leads', [...LEAD_PERMS, 'dashboard.view', 'customers.view', 'tickets.view']);
    const u = await makeUser('Tia Tickets', role.id), tia = await signIn(u);
    const quiet = (await admin.post('/customers', { name: 'Quiet Co', email: 'hello@quiet.test' })).body.id;
    const t = (await admin.post('/tickets', { customerId: quiet, subject: 'Their ticket', description: 'Not for Tia', category: 'BUG' })).body.number;
    const r = await lead(tia, { businessName: 'Quiet Co', contactName: 'Q', email: 'hello@quiet.test', phone: '' });
    expect((await tia.post(`/leads/${r.body.number}/convert`)).body).toMatchObject({ customerId: quiet, reused: true, visible: false });
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: quiet } })).accountManagerId).toBeNull();
    expect((await tia.get(`/tickets/${t}`)).status).toBe(404);
    expect((await tia.get('/tickets')).body.items).toEqual([]);
    expect((await tia.get(`/customers/${quiet}`)).status).toBe(404);
    await prisma.ticket.updateMany({ where: { number: t }, data: { deletedAt: new Date() } }); // out of later counts
  });

  it('only an Admin chooses or changes a customer\'s account manager', async () => {
    const id = (await prisma.customer.findFirstOrThrow({ where: { email: 'hello@quiet.test' } })).id;
    // Someone who sees, creates and edits every customer, but is not an Admin.
    const ed = await signIn(await makeUser('Eda Editor', (await makeRole('Customer editor', ['customers.view', 'customers.view_all', 'customers.create', 'customers.edit'])).id));
    for (const [who, c] of [['editor', ed], ['manager', manager], ['sara', sara], ['sam', sam]] as const) {
      expect([403, 404], who).toContain((await c.patch(`/customers/${id}`, { accountManagerId: managerId })).status);
    }
    expect((await ed.patch(`/customers/${id}`, { accountManagerId: managerId })).body.error.message).toBe('Only an administrator can choose or change a customer\'s account manager.');
    expect((await ed.post('/customers', { name: 'New Co', email: 'new@co.test', accountManagerId: managerId })).status).toBe(403);
    expect((await ed.post('/customers', { name: 'New Co', email: 'new@co.test' })).status).toBe(201); // without one is fine
    expect((await ed.get('/customers/managers')).status).toBe(403);
    expect((await prisma.customer.findUniqueOrThrow({ where: { id } })).accountManagerId).toBeNull();
    // Other edits still work for them; the Admin assigns.
    expect((await ed.patch(`/customers/${id}`, { phone: '9000022222' })).status).toBe(200);
    expect((await admin.patch(`/customers/${id}`, { accountManagerId: samId })).status).toBe(200);
    expect((await sam.get(`/customers/${id}`)).status).toBe(200); // now Sam's to manage
    expect((await admin.get('/customers/managers')).body.map((x: { id: string }) => x.id)).toContain(samId);
  });

  it('needs an email, links a chosen visible customer, and never creates two customers at once', async () => {
    const noEmail = await lead(sam, { businessName: 'Phone Only', contactName: 'P', email: '', phone: '9111122222' });
    expect((await sam.post(`/leads/${noEmail.body.number}/convert`)).body.error.code).toBe('EMAIL_REQUIRED');
    const mine = (await prisma.customer.findFirstOrThrow({ where: { email: 'meera@lotusyoga.test' } })).id;
    const linked = await sam.post(`/leads/${noEmail.body.number}/convert`, { customerId: mine });
    expect(linked.body).toMatchObject({ customerId: mine, reused: true });

    const count = await prisma.customer.count();
    const a = await lead(admin, { businessName: 'Twin A', contactName: 'T', email: 'twin@same.test', phone: '' });
    await prisma.lead.create({ data: { number: 'LD-TEST-TWIN', businessName: 'Twin B', contactName: 'T', email: 'twin@same.test', ownerId: adminId } });
    const [x, y] = await Promise.all([admin.post(`/leads/${a.body.number}/convert`), admin.post('/leads/LD-TEST-TWIN/convert')]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(await prisma.customer.count()).toBe(count + 1);
    expect(x.body.customerId).toBe(y.body.customerId);
  });
});

describe('developers', () => {
  let mineRef = '', theirs = '';
  beforeAll(async () => {
    const cust = (await admin.post('/customers', { name: 'Shop Owner', email: 'shop@owner.test' })).body.id;
    const t1 = await admin.post('/tickets', { customerId: cust, subject: 'Checkout broken', description: 'Steps…', category: 'BUG', priority: 'URGENT', assigneeId: devId });
    const t2 = await admin.post('/tickets', { customerId: cust, subject: 'Someone else\'s', description: 'x' });
    expect([t1.status, t2.status]).toEqual([201, 201]);
    mineRef = t1.body.number; theirs = t2.body.number;
  });

  it('work on the tickets assigned to them: status, priority, replies and internal notes', async () => {
    expect((await dev.get('/tickets')).body.items.map((t: { number: string }) => t.number)).toEqual([mineRef]);
    expect((await dev.put(`/tickets/${mineRef}/status`, { status: 'IN_PROGRESS' })).status).toBe(200);
    expect((await dev.put(`/tickets/${mineRef}/priority`, { priority: 'HIGH' })).status).toBe(200);
    expect((await dev.post(`/tickets/${mineRef}/replies`, { body: 'Fixed in the next release' })).status).toBe(201);
    expect((await dev.post(`/tickets/${mineRef}/notes`, { body: 'Root cause: stale cart cache' })).status).toBe(201);
    const t = (await dev.get(`/tickets/${mineRef}`)).body;
    expect(t).toMatchObject({ status: 'IN_PROGRESS', priority: 'HIGH' });
  });

  it('cannot open, assign or bypass to tickets that are not theirs', async () => {
    expect((await dev.get(`/tickets/${theirs}`)).status).toBe(404);
    expect((await dev.put(`/tickets/${theirs}/status`, { status: 'IN_PROGRESS' })).status).toBe(404);
    expect((await dev.post(`/tickets/${theirs}/replies`, { body: 'x' })).status).toBe(404);
    expect((await dev.put(`/tickets/${mineRef}/assignee`, { assigneeId: devId })).status).toBe(403);
    expect((await dev.patch(`/tickets/${mineRef}`, { subject: 'x' })).status).toBe(403);
    expect((await otherDev.get(`/tickets/${mineRef}`)).status).toBe(404);
  });

  it('see their own queue on the dashboard; the Admin still sees and manages everything', async () => {
    const d = (await dev.get('/dashboard')).body;
    expect(d.mine).toMatchObject({ assigned: 1, open: 1, urgent: 0, updated: 1 });
    expect(d.mine.recent[0]).toMatchObject({ number: mineRef, priority: 'HIGH' });
    expect(d.leads).toBeNull();
    expect(d.proposals).toBeNull();
    const a = (await admin.get('/dashboard')).body;
    expect(a.mine).toBeNull();
    expect(a.tickets.totals.total).toBe(2);
    expect((await admin.put(`/tickets/${theirs}/assignee`, { assigneeId: devId })).status).toBe(200);
    expect((await dev.get(`/tickets/${theirs}`)).status).toBe(200);
  });
});

describe('dashboards', () => {
  it('show a sales person their own lead figures from the records', async () => {
    const d = (await sam.get('/dashboard')).body;
    const mine = await prisma.lead.groupBy({ by: ['stage'], where: { OR: [{ ownerId: samId }, { createdById: samId }] }, _count: { _all: true } });
    const n = (s: string) => mine.find((x) => x.stage === s)?._count._all ?? 0;
    expect(d.leads).toMatchObject({ all: false, total: mine.reduce((t, x) => t + x._count._all, 0), new: n('NEW'), converted: n('WON'), lost: n('LOST'), followUp: n('FOLLOW_UP'), unassigned: null });
    expect(d.leads.conversions.length).toBeGreaterThan(0);
    expect(d.sales).toBeNull();
  });

  it('give the Admin every lead and the sales team', async () => {
    const d = (await admin.get('/dashboard')).body;
    expect(d.leads.all).toBe(true);
    expect(d.leads.total).toBe(await prisma.lead.count());
    expect(d.leads.unassigned).toBe(await prisma.lead.count({ where: { ownerId: null, stage: { notIn: ['WON', 'LOST'] } } }));
    const sam = d.sales.find((r: { id: string }) => r.id === samId);
    expect(sam.leads).toBe(await prisma.lead.count({ where: { ownerId: samId } }));
    expect(sam.won).toBe(await prisma.lead.count({ where: { ownerId: samId, stage: 'WON' } }));
    expect(d.customers.total).toBe(await prisma.customer.count());
    expect(d.proposals).not.toBeNull();
  });

  it('keep the Manager dashboard as it was, without lead figures', async () => {
    const d = (await manager.get('/dashboard')).body;
    expect(d.leads).toBeNull();
    expect(d.sales).toBeNull();
    expect(d.tickets).not.toBeNull();
  });
});
