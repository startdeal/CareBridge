// Lead assignment in words: the audit log, a person's activity and the lead's history name the people, while the
// stored audit records keep the user IDs.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Permission } from '@sscc/shared';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

const SALES: Permission[] = ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert'];
let admin: Client, rahul: Client;
let adminId = '', rahulId = '', asha = '';

beforeAll(async () => {
  const R = await reset();
  const a = await makeUser('Ada Admin', R.admin.id); adminId = a.id; admin = await signIn(a);
  const role = await makeRole('Sales Executive', SALES);
  const r = await makeUser('Rahul Menon', role.id); rahulId = r.id; rahul = await signIn(r);
  asha = (await makeUser('Asha Pillai', role.id)).id;
});

const entries = async (leadNumber: string) =>
  (await admin.get(`/audit?entityType=Lead&q=${leadNumber}&pageSize=50`)).body.items as { action: string; summary: string | null; details: Record<string, unknown> | null; actorName: string; entityName: string; createdAt: string }[];
const history = async (leadNumber: string) => (await admin.get(`/leads/${leadNumber}`)).body.history.map((h: { summary: string }) => h.summary) as string[];

describe('lead assignment log', () => {
  it('names the people on initial assignment, reassignment and unassignment, and keeps the IDs stored', async () => {
    // Added without a sales person (an Admin may leave it unassigned; otherwise it is the creator's).
    const l = (await admin.post('/leads', { businessName: 'FlexFit', contactName: 'Farah', email: 'farah@flexfit.test', source: 'WEBSITE', ownerId: null })).body;
    expect(l.number).toMatch(/^LD-/);

    // Initial assignment.
    expect((await admin.patch(`/leads/${l.number}`, { ownerId: rahulId })).status).toBe(200);
    let log = await entries(l.number);
    expect(log[0]).toMatchObject({ action: 'lead.assign', actorName: 'Ada Admin', entityName: `${l.number} FlexFit`, summary: `Ada Admin assigned lead ${l.number} (FlexFit) to Rahul Menon (previously Unassigned).` });
    expect(log[0]!.createdAt).toBeTruthy();
    expect(log[0]!.details).toEqual({ ownerId: { from: null, to: rahulId } }); // the record itself is unchanged
    expect((await history(l.number))[0]).toBe('Assigned to Rahul Menon (previously Unassigned)');

    // Reassignment.
    expect((await admin.patch(`/leads/${l.number}`, { ownerId: asha })).status).toBe(200);
    log = await entries(l.number);
    expect(log[0]!.summary).toBe(`Ada Admin reassigned lead ${l.number} (FlexFit) from Rahul Menon to Asha Pillai.`);
    expect(log[0]!.details).toEqual({ ownerId: { from: rahulId, to: asha } });
    expect((await history(l.number))[0]).toBe('Reassigned from Rahul Menon to Asha Pillai');

    // Taken away from everyone.
    expect((await admin.patch(`/leads/${l.number}`, { ownerId: null })).status).toBe(200);
    expect((await entries(l.number))[0]!.summary).toBe(`Ada Admin unassigned lead ${l.number} (FlexFit) (previously Asha Pillai).`);
    expect((await history(l.number))[0]).toBe('Unassigned (previously Asha Pillai)');

    // The stored rows still hold IDs, never names.
    const stored = await prisma.auditLog.findMany({ where: { entityType: 'Lead', action: 'lead.assign', entityId: l.id }, orderBy: { createdAt: 'asc' } });
    expect(stored.map((x) => x.details)).toEqual([{ ownerId: { from: null, to: rahulId } }, { ownerId: { from: rahulId, to: asha } }, { ownerId: { from: asha, to: null } }]);
    expect(JSON.stringify(stored)).not.toContain('Rahul Menon');
  });

  it('says who a new lead was given to, and other entries keep their usual form', async () => {
    const l = (await admin.post('/leads', { businessName: 'Peak Gym', contactName: 'Pia', email: 'pia@peak.test', source: 'REFERRAL', ownerId: rahulId })).body;
    const [created] = await entries(l.number);
    expect(created).toMatchObject({ action: 'lead.create', summary: `Ada Admin added lead ${l.number} (Peak Gym) and assigned it to Rahul Menon.`, details: { ownerId: { from: null, to: rahulId } } });
    expect(await history(l.number)).toContain('Assigned to Rahul Menon (previously Unassigned)');
    // A lead added without an owner, and edits that do not change the owner, have no sentence.
    const plain = (await admin.post('/leads', { businessName: 'Calm Studio', contactName: 'Cy', email: 'cy@calm.test', source: 'OTHER', ownerId: null })).body;
    expect((await admin.patch(`/leads/${plain.number}`, { requirements: 'Yoga classes' })).status).toBe(200);
    expect((await entries(plain.number)).map((x) => [x.action, x.summary])).toEqual([['lead.update', null], ['lead.create', null]]);
  });

  it('a Sales Executive reassigning is named as the actor, and a person\'s activity uses the same sentence', async () => {
    const role = await prisma.role.findFirstOrThrow({ where: { name: 'Sales Executive' } });
    await prisma.rolePermission.create({ data: { roleId: role.id, permission: 'leads.assign' } });
    const l = (await rahul.post('/leads', { businessName: 'Zen Spa', contactName: 'Zia', email: 'zia@zen.test', source: 'OTHER' })).body;
    expect((await rahul.patch(`/leads/${l.number}`, { ownerId: asha })).status).toBe(200);
    expect((await entries(l.number))[0]!.summary).toBe(`Rahul Menon reassigned lead ${l.number} (Zen Spa) from Rahul Menon to Asha Pillai.`);
    const activity = (await admin.get(`/users/${rahulId}/activity`)).body.items;
    expect(activity[0]).toMatchObject({ action: 'lead.assign', summary: `Rahul Menon reassigned lead ${l.number} (Zen Spa) from Rahul Menon to Asha Pillai.` });
    expect(activity[0]).not.toHaveProperty('details'); // the stored fields are not sent there
    expect(adminId).toBeTruthy();
  });
});
