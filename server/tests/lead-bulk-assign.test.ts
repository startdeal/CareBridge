// Admin bulk lead assignment: one action, the same per-lead rules, readable audit entries, one notice per person.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Permission } from '@sscc/shared';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

const SALES: Permission[] = ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert'];
let admin: Client, rahul: Client, manager: Client;
let rahulId = '', ashaId = '', viewerId = '';
const L: Record<string, { id: string; number: string }> = {};

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  const sales = await makeRole('Sales Executive', SALES);
  const r = await makeUser('Rahul Menon', sales.id); rahulId = r.id; rahul = await signIn(r);
  ashaId = (await makeUser('Asha Pillai', sales.id)).id;
  // Not an Admin, though allowed to see and assign every lead one by one.
  manager = await signIn(await makeUser('Max Manager', (await makeRole('Sales manager', [...SALES, 'leads.view_all', 'leads.assign'])).id));
  // Can see leads but not work on them, so cannot own one.
  viewerId = (await makeUser('Vic Viewer', (await makeRole('Lead viewer', ['leads.view'])).id)).id;
  const add = async (key: string, ownerId: string | null, source = 'WEBSITE') => {
    const res = await admin.post('/leads', { businessName: `Shop ${key}`, contactName: key, email: `${key.toLowerCase()}@shop.test`, source, ownerId });
    expect(res.status, res.text).toBe(201);
    L[key] = { id: res.body.id, number: res.body.number };
  };
  await add('Unowned', null);
  await add('Rahuls', rahulId);
  await add('Ashas', ashaId, 'REFERRAL');
  await add('Converted', rahulId);
  // Converted by Rahul: the lead is his conversion.
  const c = await prisma.customer.create({ data: { name: 'Shop Converted', email: 'converted@shop.test' } });
  await prisma.lead.update({ where: { id: L.Converted!.id }, data: { stage: 'WON', customerId: c.id, convertedAt: new Date(), convertedById: rahulId } });
  await prisma.notification.deleteMany({}); // only what the bulk action sends is checked below
});

const history = async (n: string) => ((await admin.get(`/leads/${n}`)).body.history as { summary: string }[]).map((h) => h.summary);

describe('bulk lead assignment', () => {
  it('gives the chosen leads to one sales person: assigns, reassigns, leaves converted leads alone', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    const r = await admin.post('/leads/bulk-assign', { leadIds: [L.Unowned!.id, L.Rahuls!.id, L.Ashas!.id, L.Converted!.id, unknown, L.Unowned!.id], ownerId: ashaId });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ owner: { id: ashaId, name: 'Asha Pillai' }, assigned: 2, unchanged: 1, skipped: 1, failed: 1 });
    const by = (id: string) => r.body.results.find((x: { leadId: string }) => x.leadId === id);
    expect(by(L.Unowned!.id)).toMatchObject({ outcome: 'assigned', from: null });
    expect(by(L.Rahuls!.id)).toMatchObject({ outcome: 'assigned', from: 'Rahul Menon' });
    expect(by(L.Ashas!.id)).toMatchObject({ outcome: 'unchanged' });
    expect(by(L.Converted!.id)).toMatchObject({ outcome: 'skipped', error: 'Converted leads keep the sales person who converted them.' });
    expect(by(unknown)).toMatchObject({ outcome: 'failed', error: 'Lead not found.' });

    const owner = async (k: string) => (await prisma.lead.findUniqueOrThrow({ where: { id: L[k]!.id } })).ownerId;
    expect(await owner('Unowned')).toBe(ashaId);
    expect(await owner('Rahuls')).toBe(ashaId);
    expect(await owner('Converted')).toBe(rahulId); // conversion credit unchanged
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: L.Converted!.id } })).convertedById).toBe(rahulId);

    // Lead history, in names, as for a single assignment.
    expect((await history(L.Unowned!.number))[0]).toBe('Assigned to Asha Pillai (previously Unassigned)');
    expect((await history(L.Rahuls!.number))[0]).toBe('Reassigned from Rahul Menon to Asha Pillai');
    expect((await history(L.Converted!.number)).some((h) => h.includes('Asha'))).toBe(false);
  });

  it('records the action and each change in the audit log with names, keeping IDs in the stored records', async () => {
    const log = (await admin.get('/audit?entityType=Lead&pageSize=50')).body.items as { action: string; summary: string | null; details: Record<string, unknown> }[];
    const bulk = log.filter((x) => x.action === 'lead.bulk_assign');
    expect(bulk).toHaveLength(1);
    expect(bulk[0]!.summary).toBe(`Ada Admin assigned 2 leads to Asha Pillai in one action: ${L.Unowned!.number}, ${L.Rahuls!.number}.`);
    expect(bulk[0]!.details).toEqual({ ownerId: ashaId, leads: [L.Unowned!.number, L.Rahuls!.number], count: 2 });
    const each = log.filter((x) => x.action === 'lead.assign').map((x) => x.summary);
    expect(each).toContain(`Ada Admin assigned lead ${L.Unowned!.number} (Shop Unowned) to Asha Pillai (previously Unassigned).`);
    expect(each).toContain(`Ada Admin reassigned lead ${L.Rahuls!.number} (Shop Rahuls) from Rahul Menon to Asha Pillai.`);
    expect(JSON.stringify(await prisma.auditLog.findMany({ where: { action: { in: ['lead.assign', 'lead.bulk_assign'] } } }))).not.toContain('Asha Pillai');
  });

  it('sends the sales person one notification for the whole action, and none per lead', async () => {
    const got = await prisma.notification.findMany({ select: { userId: true, type: true, title: true, body: true, leadId: true } });
    expect(got).toEqual([{ userId: ashaId, type: 'LEADS_BULK_ASSIGNED', title: '2 leads have been assigned to you by Ada Admin', body: `${L.Unowned!.number}, ${L.Rahuls!.number}`, leadId: null }]);
    // A single lead links to it.
    await admin.post('/leads/bulk-assign', { leadIds: [L.Unowned!.id], ownerId: rahulId });
    expect(await prisma.notification.findFirst({ where: { userId: rahulId }, select: { type: true, title: true, leadId: true } })).toEqual({ type: 'LEADS_BULK_ASSIGNED', title: '1 lead has been assigned to you by Ada Admin', leadId: L.Unowned!.id });
  });

  it('is for Admins only, checks the sales person, and limits the selection', async () => {
    expect((await manager.post('/leads/bulk-assign', { leadIds: [L.Rahuls!.id], ownerId: rahulId })).status).toBe(403);
    expect((await rahul.post('/leads/bulk-assign', { leadIds: [L.Rahuls!.id], ownerId: rahulId })).status).toBe(403);
    const notOwner = await admin.post('/leads/bulk-assign', { leadIds: [L.Rahuls!.id], ownerId: viewerId });
    expect(notOwner.status).toBe(400);
    expect(notOwner.body.error.details).toEqual({ ownerId: 'Choose an active sales person' });
    expect((await admin.post('/leads/bulk-assign', { leadIds: [], ownerId: rahulId })).status).toBe(400);
    expect((await admin.post('/leads/bulk-assign', { leadIds: Array.from({ length: 101 }, () => crypto.randomUUID()), ownerId: rahulId })).status).toBe(400);
    expect((await admin.post('/leads/bulk-assign', { leadIds: [L.Rahuls!.id], ownerId: rahulId, stage: 'LOST' })).status).toBe(400);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: L.Rahuls!.id } })).ownerId).toBe(ashaId);
  });

  it('keeps single assignment and what each Sales Executive can see unchanged', async () => {
    // One lead at a time, as before: its own notice.
    expect((await manager.patch(`/leads/${L.Rahuls!.number}`, { ownerId: rahulId })).status).toBe(200);
    expect(await prisma.notification.count({ where: { userId: rahulId, type: 'LEAD_ASSIGNED', leadId: L.Rahuls!.id } })).toBe(1);
    // Rahul sees only his own leads, and cannot open Asha's.
    const mine = (await rahul.get('/leads?pageSize=100')).body.items.map((x: { number: string }) => x.number).sort();
    expect(mine).toEqual([L.Unowned!.number, L.Rahuls!.number, L.Converted!.number].sort());
    expect((await rahul.get(`/leads/${L.Ashas!.number}`)).status).toBe(404);
    expect((await rahul.patch(`/leads/${L.Rahuls!.number}`, { ownerId: ashaId })).status).toBe(403);
    // The Admin's filters: sales person, stage and source together.
    const f = (await admin.get(`/leads?owner=${ashaId}&stage=NEW&source=REFERRAL`)).body.items.map((x: { number: string }) => x.number);
    expect(f).toEqual([L.Ashas!.number]);
    expect((await admin.get('/leads?owner=none')).body.items).toEqual([]);
  });
});
