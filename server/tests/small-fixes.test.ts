// Smaller fixes from the December 2026 review: reports that were cut short, amounts in currencies without decimals,
// the audit log's record filter, and who may be edited.
import { beforeAll, describe, expect, it } from 'vitest';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

let admin: Client, customerId = '';
let adaId = '';
const LIMIT = 20_000;

beforeAll(async () => {
  const R = await reset();
  const ada = await makeUser('Ada Admin', R.admin.id);
  adaId = ada.id; admin = await signIn(ada);
  customerId = (await admin.post('/customers', { name: 'Acme Owner', company: 'Acme', email: 'owner@acme.test' })).body.id;
});

describe('a report too long to export', () => {
  const kinds = ['customers', 'tickets', 'customer-requests'];
  // Long ago, so nothing else is in the period.
  const range = 'from=2020-01-01&to=2020-01-31';
  it('is refused with the reason, not cut short; at the limit it is whole', async () => {
    await prisma.$executeRaw`INSERT INTO "Customer" ("id", "name", "email", "createdAt", "updatedAt") SELECT 'many-' || i, 'Many ' || i, 'many' || i || '@many.test', '2020-01-15', now() FROM generate_series(1, ${LIMIT}::int) i`;
    await prisma.$executeRaw`INSERT INTO "Ticket" ("id", "number", "customerId", "subject", "description", "createdAt", "updatedAt") SELECT 'many-' || i, 'OLD-' || i, 'many-' || i, 'S', 'D', '2020-01-15', now() FROM generate_series(1, ${LIMIT}::int) i`;
    for (const kind of kinds) {
      const r = await admin.get(`/reports/export?kind=${kind}&${range}`);
      expect(r.status, kind).toBe(200);
      expect(r.text.split('\r\n').length, kind).toBe(LIMIT + 1); // and the headings
    }
    await prisma.$executeRaw`INSERT INTO "Customer" ("id", "name", "email", "createdAt", "updatedAt") VALUES ('many-0', 'One more', 'many0@many.test', '2020-01-15', now())`;
    await prisma.$executeRaw`INSERT INTO "Ticket" ("id", "number", "customerId", "subject", "description", "createdAt", "updatedAt") VALUES ('many-0', 'OLD-0', 'many-0', 'S', 'D', '2020-01-15', now())`;
    const before = await prisma.auditLog.count({ where: { action: 'report.export' } });
    for (const kind of kinds) {
      const r = await admin.get(`/reports/export?kind=${kind}&${range}`);
      expect(r.status, kind).toBe(422);
      expect(r.body.error.code).toBe('REPORT_TOO_LARGE');
      expect(r.body.error.message).toMatch(/^More than 20,000 (customers|tickets) match\. Choose a shorter period\.$/);
    }
    expect(await prisma.auditLog.count({ where: { action: 'report.export' } })).toBe(before); // nothing was exported
    expect((await admin.get(`/reports?${range}`)).body.byCustomer).toHaveLength(50); // the page still shows the top of the list
  }, 60_000);
});

describe('amounts in a currency without decimals', () => {
  const refused = (r: { status: number; body: { error: { message: string; details: object } } }, field: string) => {
    expect(r.status).toBe(400);
    expect(r.body.error.message).toBe('JPY has no decimals. Enter a whole amount.');
    expect(Object.keys(r.body.error.details)).toEqual([field]);
  };
  it('are whole for proposals, also when only the currency changes', async () => {
    refused(await admin.post('/proposals', { customerId, title: 'Yen', description: 'D', estimatedPrice: 100.5, currency: 'JPY' }), 'estimatedPrice');
    const yen = await admin.post('/proposals', { customerId, title: 'Yen', description: 'D', estimatedPrice: 100, currency: 'JPY' });
    expect(yen.status, yen.text).toBe(201);
    refused(await admin.patch(`/proposals/${yen.body.id}`, { estimatedPrice: 99.5 }), 'estimatedPrice');
    expect((await admin.patch(`/proposals/${yen.body.id}`, { title: 'Yen work' })).status).toBe(200);
    const inr = (await admin.post('/proposals', { customerId, title: 'Rupees', description: 'D', estimatedPrice: 100.5, currency: 'INR' })).body.id;
    refused(await admin.patch(`/proposals/${inr}`, { currency: 'JPY' }), 'estimatedPrice');
    expect((await admin.patch(`/proposals/${inr}`, { currency: 'JPY', estimatedPrice: 100 })).status).toBe(200);
    // One saved before this was checked can still be opened and retitled, but not sent.
    await prisma.proposal.update({ where: { id: inr }, data: { estimatedPrice: 100.5 } });
    expect((await admin.patch(`/proposals/${inr}`, { title: 'Old yen' })).status).toBe(200);
    refused(await admin.put(`/proposals/${inr}/status`, { status: 'SENT' }), 'estimatedPrice');
    expect((await admin.put(`/proposals/${yen.body.id}/status`, { status: 'SENT' })).status).toBe(200);
  });
  it('are whole for services, fees and estimates; other currencies keep their decimals', async () => {
    refused(await admin.post('/services', { name: 'Yen service', basePrice: 10.5, currency: 'JPY' }), 'basePrice');
    const s = await admin.post('/services', { name: 'Service', basePrice: 10.5, currency: 'USD' });
    expect(s.status, s.text).toBe(201);
    refused(await admin.patch(`/services/${s.body.id}`, { currency: 'JPY' }), 'basePrice');
    expect((await admin.patch(`/services/${s.body.id}`, { basePrice: null, currency: 'JPY' })).status).toBe(200);
    refused(await admin.post('/payments/fees', { name: 'Yen fee', amount: 10.5, currency: 'JPY' }), 'amount');
    const f = await admin.post('/payments/fees', { name: 'Fee', amount: 10.5, currency: 'KWD' });
    expect(f.status, f.text).toBe(201);
    refused(await admin.patch(`/payments/fees/${f.body.id}`, { currency: 'JPY' }), 'amount');
    const t = (await admin.post('/tickets', { customerId, subject: 'T', description: 'D' })).body.number as string;
    refused(await admin.put(`/tickets/${t}/estimate`, { amount: 10.5, currency: 'JPY' }), 'amount');
    expect((await admin.put(`/tickets/${t}/estimate`, { amount: 10.5, currency: 'INR' })).status).toBe(200);
    expect((await admin.put(`/tickets/${t}/estimate`, { amount: null })).status).toBe(200);
  });
});

describe('the audit log', () => {
  it('finds attendance, leave and both kinds of settings by their record type', async () => {
    const add = (entityType: string) => prisma.auditLog.create({ data: { actorType: 'USER', actorId: adaId, actorName: 'Ada Admin', action: 'test.entry', entityType, entityName: entityType } });
    for (const t of ['Attendance', 'EarlyCheckout', 'LeaveRequest', 'AttendanceRule', 'Setting', 'Settings']) await add(t);
    const found = async (type: string) => ((await admin.get(`/audit?q=test.entry&entityType=${type}`)).body.items as { entityType: string }[]).map((x) => x.entityType).sort();
    for (const t of ['Attendance', 'EarlyCheckout', 'LeaveRequest', 'AttendanceRule']) expect(await found(t)).toEqual([t]);
    expect(await found('Settings')).toEqual(['Setting', 'Settings']);
  });
});

describe('a person\'s page', () => {
  it('says whether they may be changed, as the server decides it', async () => {
    const lead = await makeUser('Lena Lead', (await makeRole('Team lead', ['users.view', 'users.manage', 'tickets.view'])).id);
    const agent = await makeUser('Ann Agent', (await makeRole('Agent', ['tickets.view'])).id);
    const viewer = await signIn(await makeUser('Vic Viewer', (await makeRole('Viewer', ['users.view', 'tickets.view'])).id));
    const lena = await signIn(lead);
    const change = async (c: Client, id: string) => (await c.patch(`/users/${id}`, { name: 'Same Person' })).status;
    for (const [who, client, id, editable] of [['admin', admin, adaId, true], ['lead on agent', lena, agent.id, true], ['lead on admin', lena, adaId, false], ['viewer on agent', viewer, agent.id, false]] as const) {
      expect((await client.get(`/users/${id}`)).body.editable, who).toBe(editable);
      expect(await change(client, id), who).toBe(editable ? 200 : 403);
    }
  });
});
