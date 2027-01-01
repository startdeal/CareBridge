// Deleting leads: one's own (any for Admin), one or many at once, and every way around that which must not work.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Permission } from '@sscc/shared';
import { monthNow } from '../src/services/sales.ts';
import { Client, makeUser, prisma, reset, signIn } from './helpers.ts';

const SALES: Permission[] = ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert', 'leads.delete'];
let admin: Client, sam: Client, sara: Client, lead: Client, keeper: Client, manager: Client, dev: Client;
let adminId = '', samId = '', saraId = '', leadId = '', keeperId = '', n = 0;
type L = { id: string; number: string };

const role = (name: string, type: 'SALES' | 'DEVELOPER' | 'GENERAL', perms: string[]) => prisma.role.create({ data: { name, type, permissions: { create: perms.map((permission) => ({ permission })) } } });
beforeAll(async () => {
  const R = await reset(), who = async (name: string, roleId: string) => { const u = await makeUser(name, roleId); return [u.id, await signIn(u)] as const; };
  const sales = await role('Sales Executive', 'SALES', SALES);
  [adminId, admin] = await who('Ada Admin', R.admin.id); [, manager] = await who('Mo Manager', R.manager.id);
  [samId, sam] = await who('Sam Sales', sales.id); [saraId, sara] = await who('Sara Sales', sales.id);
  [leadId, lead] = await who('Lee Lead', (await role('Sales lead', 'SALES', [...SALES, 'leads.view_all', 'leads.assign'])).id); // opens and assigns every lead
  [keeperId, keeper] = await who('Kim Keeper', (await role('Sales, no deleting', 'SALES', SALES.filter((p) => p !== 'leads.delete'))).id);
  [, dev] = await who('Dev Dana', (await role('Developer', 'DEVELOPER', ['dashboard.view', 'tickets.view'])).id);
});
beforeEach(async () => { await prisma.notification.deleteMany(); await prisma.lead.deleteMany(); await prisma.leadImport.deleteMany(); await prisma.auditLog.deleteMany(); });

const add = async (c: Client, body: object = {}): Promise<L> => { n++; const r = await c.post('/leads', { businessName: `Shop ${n}`, contactName: `Owner ${n}`, email: `owner${n}@shop.test`, ...body }); expect(r.status, r.text).toBe(201); return r.body; };
const bulk = (c: Client, leads: L[], more: object = {}) => c.post('/leads/bulk-delete', { leadIds: leads.map((l) => l.id), ...more });
const left = async () => (await prisma.lead.findMany({ select: { id: true } })).map((l) => l.id).sort();
const ids = (...l: L[]) => l.map((x) => x.id).sort();

describe('one lead', () => {
  it('its owner deletes it, with its history and notices; what was deleted stays in the audit log', async () => {
    const mine = await add(sam), other = await add(sam);
    await sam.post(`/leads/${mine.number}/interactions`, { kind: 'CALL', outcome: 'CONNECTED', requestId: randomUUID() });
    await prisma.notification.create({ data: { userId: samId, type: 'LEAD_FOLLOW_UP_DUE', title: 'Due', leadId: mine.id } });
    const r = await sam.delete(`/leads/${mine.number}`);
    expect(r.status, r.text).toBe(200);
    expect(await left()).toEqual(ids(other));
    expect([await prisma.leadActivity.count({ where: { leadId: mine.id } }), await prisma.notification.count()]).toEqual([0, 0]);
    expect((await sam.get(`/leads/${mine.number}`)).status).toBe(404);
    expect((await sam.delete(`/leads/${mine.number}`)).status).toBe(404);
    expect(await prisma.auditLog.findMany({ where: { action: { startsWith: 'lead.' }, NOT: { action: { in: ['lead.create'] } }, entityId: mine.id }, orderBy: { createdAt: 'desc' }, take: 1 })).toMatchObject([{ action: 'lead.delete', actorId: samId, entityName: expect.stringContaining(mine.number), details: { ownerId: samId } }]);
  });

  it('nobody but Admin deletes another person\'s, even one they registered or can open', async () => {
    const saras = await add(sara), registered = await add(sam), nobodys = await add(admin, { ownerId: null });
    await admin.patch(`/leads/${registered.number}`, { ownerId: saraId }); // Sam registered it and can still open it
    expect((await sam.get(`/leads/${registered.number}`)).status).toBe(200);
    for (const ref of [saras.id, saras.number, nobodys.id]) expect((await sam.delete(`/leads/${ref}`)).status).toBe(404); // cannot even open these
    expect((await sam.delete(`/leads/${registered.number}`)).status).toBe(403);
    for (const l of [saras, registered, nobodys]) { const r = await lead.delete(`/leads/${l.id}`); expect([r.status, r.body.error.message]).toEqual([403, 'You can only delete leads you own.']); }
    expect(await left()).toEqual(ids(saras, registered, nobodys));
    for (const l of [saras, registered, nobodys]) expect((await admin.delete(`/leads/${l.number}`)).status).toBe(200);
    expect(await left()).toEqual([]);
  });
});

describe('many leads', () => {
  it('deletes the chosen ones only, in one audit entry', async () => {
    const all = [await add(sam), await add(sam), await add(sam), await add(sara)];
    expect((await bulk(sam, all.slice(0, 2))).body).toEqual({ deleted: 2, kept: [] });
    expect(await left()).toEqual(ids(all[2]!, all[3]!));
    const log = await prisma.auditLog.findMany({ where: { action: { in: ['lead.delete', 'lead.bulk_delete'] } } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'lead.bulk_delete', actorId: samId, entityName: '2 leads', details: { leads: [expect.stringContaining(all[0]!.number), expect.stringContaining(all[1]!.number)] } });
  });

  it('other people\'s leads slipped into the request are left alone, and nothing is given away about them', async () => {
    const mine = await add(sam), saras = await add(sara), registered = await add(sam), ghost = { id: '00000000-0000-4000-8000-000000000000', number: '' };
    await admin.patch(`/leads/${registered.number}`, { ownerId: saraId });
    // None of them Sam's: refused outright. Claiming to be the owner, or somebody else, is not even accepted.
    for (const l of [[saras], [registered], [saras, registered, ghost], [ghost]]) expect((await bulk(sam, l)).status).toBe(403);
    for (const more of [{ ownerId: samId }, { all: true }, { userId: saraId }, { force: true }]) expect((await bulk(sam, [mine, saras], more)).status).toBe(400);
    expect(await left()).toEqual(ids(mine, saras, registered));
    const r = (await bulk(sam, [saras, mine, registered, ghost, mine])).body;
    expect(r).toEqual({ deleted: 1, kept: [
      { leadId: saras.id, number: null, reason: 'Lead not found.' }, { leadId: registered.id, number: registered.number, reason: 'You can only delete leads you own.' }, { leadId: ghost.id, number: null, reason: 'Lead not found.' }] });
    expect(await left()).toEqual(ids(saras, registered));
    // Seeing and assigning every lead is not owning them.
    expect((await bulk(lead, [saras, registered])).status).toBe(403);
    expect(await left()).toEqual(ids(saras, registered));
    expect((await bulk(admin, [saras, registered])).body.deleted).toBe(2);
  });

  it('checks the request', async () => {
    const mine = await add(sam), many = Array.from({ length: 1001 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    for (const leadIds of [[], undefined, 'all', ['*'], [mine.number], [{ not: 'x' }], many]) expect((await sam.post('/leads/bulk-delete', { leadIds })).status, String(leadIds).slice(0, 40)).toBe(400);
    expect(await left()).toEqual([mine.id]);
  });

  it('a lead given to someone else at the same moment is never deleted by its former owner', async () => {
    for (let k = 0; k < 5; k++) {
      const L = await Promise.all(Array.from({ length: 6 }, () => add(sam)));
      const [d, ...given] = await Promise.all([bulk(sam, L), ...L.map((l) => admin.patch(`/leads/${l.number}`, { ownerId: saraId }))]);
      const moved = given.filter((g) => g.status === 200).length;
      expect([200, 403]).toContain(d.status);
      expect(given.every((g) => [200, 404].includes(g.status)), given.map((g) => g.status).join()).toBe(true);
      expect([(d.body.deleted ?? 0) + moved, await prisma.lead.count({ where: { ownerId: saraId } })]).toEqual([6, moved]);
      await prisma.lead.deleteMany();
    }
  });
});

describe('select all', () => {
  const all = async (c: Client, q = '') => { const r = await c.get(`/leads/deletable${q}`); expect(r.status, r.text).toBe(200); return { ids: [...r.body.ids].sort(), total: r.body.total }; };
  it('gives one\'s own leads on every page, with the list\'s filters, and never converted ones', async () => {
    const mine = [await add(sam, { source: 'EVENT' }), await add(sam), await add(sam)], saras = await add(sara, { source: 'EVENT' }), registered = await add(sam), won = await add(sam);
    await admin.patch(`/leads/${registered.number}`, { ownerId: saraId }); await sam.post(`/leads/${won.number}/convert`);
    expect(await all(sam)).toEqual({ ids: ids(...mine), total: 3 });
    expect(await all(sam, '?source=EVENT')).toEqual({ ids: ids(mine[0]!), total: 1 });
    expect(await all(sam, `?owner=${saraId}`)).toEqual({ ids: [], total: 0 });
    expect(await all(sam, '?stage=WON')).toEqual({ ids: [], total: 0 });
    expect(await all(lead)).toEqual({ ids: [], total: 0 }); // opens all, owns none
    expect(await all(admin)).toEqual({ ids: ids(...mine, saras, registered), total: 5 });
    expect((await bulk(sam, mine)).body.deleted).toBe(3);
    expect(await left()).toEqual(ids(saras, registered, won));
  });

  it('takes 1,000 at a time', async () => {
    await prisma.lead.createMany({ data: Array.from({ length: 1005 }, (_, i) => ({ number: `T-${i}`, businessName: `B${i}`, contactName: 'C', ownerId: samId, createdById: samId })) });
    const r = await all(sam);
    expect([r.ids.length, r.total]).toEqual([1000, 1005]);
    expect((await sam.post('/leads/bulk-delete', { leadIds: r.ids })).body.deleted).toBe(1000);
    expect(await prisma.lead.count()).toBe(5);
  });
});

describe('reports, dashboards and imports', () => {
  it('only Admin deletes a converted lead; the customer and their payments stay', async () => {
    const won = await add(sam), open = await add(sam), customerId = (await sam.post(`/leads/${won.number}/convert`)).body.customerId as string;
    const r = await sam.delete(`/leads/${won.number}`);
    expect([r.status, r.body.error.message]).toEqual([403, expect.stringContaining('only an administrator')]);
    expect((await bulk(sam, [won])).status).toBe(403);
    expect((await bulk(sam, [won, open])).body).toMatchObject({ deleted: 1, kept: [{ number: won.number }] });
    expect(await left()).toEqual([won.id]);
    expect((await admin.delete(`/leads/${won.number}`)).status).toBe(200);
    expect(await prisma.customer.count({ where: { id: customerId } })).toBe(1);
  });

  it('counts follow at once, and deleting an open lead leaves conversions and revenue as they were', async () => {
    const won = await add(sam), open = [await add(sam), await add(sam)], customerId = (await sam.post(`/leads/${won.number}/convert`)).body.customerId as string;
    await prisma.payment.create({ data: { orderId: `order-d-${n}`, amount: 500, currency: 'INR', status: 'SUCCESSFUL', paidAt: new Date(), customer: { connect: { id: customerId } }, proposal: { create: { number: `SP-D-${n}`, title: 'W', currency: 'INR', customer: { connect: { id: customerId } }, createdBy: { connect: { id: samId } } } } } });
    const person = async () => (await admin.get(`/leads/performance?month=${monthNow('UTC')}&tz=UTC`)).body.people.find((p: { id: string }) => p.id === samId);
    const before = await person();
    expect([before.won, before.open, before.revenue.length]).toEqual([1, 2, 1]);
    expect((await bulk(sam, open)).body.deleted).toBe(2);
    const after = await person();
    expect([after.won, after.open, after.revenue, after.customers]).toEqual([1, 0, before.revenue, before.customers]);
    for (const c of [sam, admin]) expect((await c.get('/leads')).body.total).toBe(1);
    expect((await sam.get('/leads/board')).body.columns.map((x: { total: number }) => x.total).reduce((a: number, b: number) => a + b)).toBe(1);
    expect((await sam.get('/dashboard')).status).toBe(200);
  });

  it('an import keeps its record, and its other leads', async () => {
    const batch = (await admin.post('/leads/imports', { rows: [1, 2, 3].map((i) => ({ row: i, name: `P${i}`, phone: `98450111${i}0` })), assign: { mode: 'one', ownerId: samId }, fileName: 'a.csv' })).body;
    const [first] = await prisma.lead.findMany({ where: { importId: batch.id } });
    expect((await bulk(sam, [first!])).body.deleted).toBe(1);
    expect((await admin.get(`/leads/imports/${batch.number}`)).body).toMatchObject({ imported: 3, remaining: 2 });
  });
});

describe('the permission', () => {
  it('is needed for every way of deleting', async () => {
    const own = await add(keeper), nobody = new Client();
    const status = async (c: Client) => (await Promise.all([c.delete(`/leads/${own.number}`), bulk(c, [own]), c.get('/leads/deletable')])).map((r) => r.status);
    expect(await status(nobody)).toEqual([401, 401, 401]);
    for (const c of [keeper, manager, dev]) expect(await status(c)).toEqual([403, 403, 403]); // Kim owns it, but may not delete
    expect((await sam.agent.post('/api/leads/bulk-delete').send({ leadIds: [own.id] })).status).toBe(403); // from another site
    expect((await sam.agent.delete(`/api/leads/${own.id}`)).status).toBe(403);
    expect(await left()).toEqual([own.id]);
    expect([adminId, leadId, keeperId].every(Boolean)).toBe(true);
  });

  it('the update gives it to the Sales roles that work on leads, and to no other role', async () => {
    const sql = readFileSync(new URL('../prisma/migrations/20270108090000_sales_lead_deletion/migration.sql', import.meta.url), 'utf8');
    const L = ['leads.view', 'leads.edit'], team = await role('Sale Executive', 'SALES', L), others = [await role('Reads leads', 'SALES', ['leads.view']), await role('Office', 'GENERAL', L)];
    const all = async () => (await prisma.rolePermission.findMany()).map((x) => `${x.roleId} ${x.permission}`), before = await all();
    await prisma.$executeRawUnsafe(sql); await prisma.$executeRawUnsafe(sql);
    const now = await all(), added = now.filter((x) => !before.includes(x));
    expect(before.every((x) => now.includes(x))).toBe(true);
    expect(added).toContain(`${team.id} leads.delete`);
    expect(added.every((x) => x.endsWith(' leads.delete')) && !others.some((o) => added.some((x) => x.startsWith(o.id)))).toBe(true);
    expect(await prisma.auditLog.findMany({ where: { entityId: team.id } })).toMatchObject([{ actorType: 'SYSTEM', action: 'role.update', details: { added: ['leads.delete'] } }]);
  });
});
