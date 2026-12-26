// The Settings page's API: what may be saved, who may use it, and that a refused change leaves nothing behind.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS } from '@sscc/shared';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';
import { flushStats, monitor, record } from '../src/webhooks/stats.ts';

let R: Awaited<ReturnType<typeof reset>>;
let admin: Client, manager: Client, roles: Client;
let companyId: string;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const fieldsOf = (r: { body: { error: { details?: Record<string, string> } } }) => r.body.error.details ?? {};

beforeAll(async () => {
  R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  manager = await signIn(await makeUser('Max Manager', R.manager.id));
  companyId = (await admin.post('/companies', { name: 'Acme' })).body.id;
});

describe('general settings', () => {
  beforeEach(async () => { await prisma.setting.deleteMany(); });

  it('saves, tidies the lists and reaches everyone who is signed in', async () => {
    const r = await admin.put('/settings', { companyName: ' Acme Support ', currency: 'usd', plans: ['Free', ' Free ', '', 'Pro'], modules: ['Inbox'] });
    // Ticket deadline settings come back too; they are saved separately (PUT /settings/sla).
    expect([r.status, r.body]).toEqual([200, { companyName: 'Acme Support', currency: 'USD', plans: ['Free', 'Pro'], modules: ['Inbox'], sla: expect.objectContaining({ dueSoonHours: 4 }) }]);
    expect((await manager.get('/auth/me')).body.settings).toEqual(r.body);
    expect(await prisma.auditLog.count({ where: { action: 'settings.update' } })).toBeGreaterThan(0);
  });

  it('names the field that is wrong, and saves none of it', async () => {
    const good = { companyName: 'Acme', currency: 'INR', plans: ['A'], modules: ['B'] };
    const cases: [object, string][] = [
      [{ companyName: '  ' }, 'companyName'], [{ companyName: 'x'.repeat(81) }, 'companyName'], [{ currency: 'ABC' }, 'currency'], [{ currency: 'RUPEE' }, 'currency'], [{ currency: '' }, 'currency'],
      [{ plans: ['ok', 'x'.repeat(81)] }, 'plans.1'], [{ modules: Array.from({ length: 51 }, (_, i) => `M${i}`) }, 'modules'],
    ];
    for (const [bad, field] of cases) {
      const r = await admin.put('/settings', { ...good, ...bad });
      expect([r.status, Object.keys(fieldsOf(r))], JSON.stringify(bad).slice(0, 60)).toEqual([400, [field]]);
      expect(fieldsOf(r)[field]).toBeTruthy();
    }
    expect(await prisma.setting.count()).toBe(0);
  });
});

describe('currencies', () => {
  it('are checked wherever a price is entered', async () => {
    const customerId = (await admin.post('/customers', { name: 'C', email: 'c@acme.test' })).body.id;
    const refused = [
      await admin.post('/services', { name: 'Bad', basePrice: 1, currency: 'XXZ' }), await admin.post('/payments/fees', { name: 'Bad', amount: 1, currency: 'XXZ' }),
      await admin.post('/proposals', { customerId, title: 'Bad', currency: 'XXZ' }),
    ];
    expect(refused.map((r) => [r.status, Object.keys(fieldsOf(r))])).toEqual(refused.map(() => [400, ['currency']]));
  });

  it('changing the default leaves every existing price as it was, and applies to new ones', async () => {
    await admin.put('/settings', { currency: 'INR' });
    const service = (await admin.post('/services', { name: 'Set-up', basePrice: 4000 })).body.id;
    const fee = (await admin.post('/payments/fees', { name: 'Support', amount: 500 })).body.id;
    await admin.put('/settings', { currency: 'USD' });
    const list = async () => Object.fromEntries((await admin.get('/services')).body.map((s: { name: string; basePrice: string; currency: string }) => [s.name, `${Number(s.basePrice)} ${s.currency}`]));
    expect(await list()).toEqual({ 'Set-up': '4000 INR' });
    expect((await manager.get('/services')).body[0].currency).toBe('INR'); // the shorter list for others has it too
    // Editing something else does not move it to the new default either.
    expect((await admin.patch(`/services/${service}`, { description: 'Edited' })).status).toBe(200);
    expect((await prisma.supportFee.findUniqueOrThrow({ where: { id: fee } })).currency).toBe('INR');
    await admin.post('/services', { name: 'Newer', basePrice: 50 });
    expect(await list()).toEqual({ 'Set-up': '4000 INR', Newer: '50 USD' });
    await admin.put('/settings', { currency: 'INR' });
  });
});

describe('companies', () => {
  it('a refused installation is not created and issues no key, so none is ever lost', async () => {
    const before = [await prisma.installation.count(), await prisma.installationCredential.count()];
    for (const outboundUrl of ['not a url', 'ftp://shop.test/x', 'https://user:pass@shop.test/x']) {
      const r = await admin.post(`/companies/${companyId}/installations`, { name: 'Main', outboundUrl });
      expect([r.status, Object.keys(fieldsOf(r))], outboundUrl).toEqual([400, ['outboundUrl']]);
      expect(r.text).not.toMatch(/cbs_|cb_/);
    }
    expect([await prisma.installation.count(), await prisma.installationCredential.count()]).toEqual(before);
  });

  it('the corrected form saves the address and shows the key in the same answer', async () => {
    const r = await admin.post(`/companies/${companyId}/installations`, { name: 'Main', ratePerMinute: 120, outboundUrl: 'https://shop.test/updates' });
    expect([r.status, r.body.key.startsWith(r.body.keyId), r.body.signingSecret.startsWith('cbs_')]).toEqual([201, true, true]);
    expect(await prisma.installation.findUniqueOrThrow({ where: { id: r.body.id }, select: { outboundUrl: true, ratePerMinute: true } })).toEqual({ outboundUrl: 'https://shop.test/updates', ratePerMinute: 120 });
    expect((await admin.get('/companies')).text).not.toMatch(/cbs_|keyHash|signingSecret/);
    expect((await admin.post(`/companies/${companyId}/installations`, { name: 'No address', outboundUrl: '' })).status).toBe(201);
    const bad = await admin.patch(`/installations/${r.body.id}`, { outboundUrl: 'ftp://shop.test/x' });
    expect([bad.status, Object.keys(fieldsOf(bad))]).toEqual([400, ['outboundUrl']]);
  });
});

describe('API keys', () => {
  it('cannot be created already expired', async () => {
    const make = (expiresAt: string | null) => admin.post('/settings/api-keys', { name: 'K', scopes: ['tickets:read'], expiresAt });
    for (const d of [day(-1), '2020-01-01', '2026-02-31', 'soon']) {
      const r = await make(d);
      expect([r.status, Object.keys(fieldsOf(r))], d).toEqual([400, ['expiresAt']]);
    }
    expect(await prisma.apiKey.count()).toBe(0);
    for (const d of [day(0), day(30), null]) expect((await make(d)).status, String(d)).toBe(201);
  });
});

describe('webhook activity', () => {
  it('counts payment calls and files as accepted, and every error as refused', async () => {
    await flushStats();
    await prisma.webhookStat.deleteMany();
    const i = (await prisma.installation.findFirstOrThrow()).id;
    for (const o of ['accepted', 'duplicate', 'payment_order', 'payment_status', 'payment_verify', 'payment_mock-checkout', 'file_stored', 'file_duplicate']) record(i, o, 5);
    // Error codes, two of which look like a payment call's name.
    for (const o of ['bad_signature', 'payment_provider_error', 'payment_verification_failed']) record(i, o, 5);
    await flushStats();
    const m = await monitor();
    expect([m.lastHour.accepted, m.lastHour.rejected, m.lastDay.accepted, m.lastDay.rejected]).toEqual([8, 3, 8, 3]);
    expect(m.byInstallation.map((x) => [x.accepted, x.rejected])).toEqual([[8, 3]]);
    expect(m.outcomes.filter((o) => o.refused).map((o) => o.outcome).sort()).toEqual(['bad_signature', 'payment_provider_error', 'payment_verification_failed']);
  });
});

describe('only the Admin role', () => {
  const calls: [string, string, object?][] = [
    ['get', '/settings'], ['put', '/settings', { companyName: 'Mine' }], ['get', '/settings/api-keys'], ['post', '/settings/api-keys', { name: 'K', scopes: ['tickets:read'] }], ['post', '/settings/api-keys/x/revoke'],
    ['get', '/settings/webhooks'], ['post', '/settings/webhooks', { name: 'W', url: 'https://x.test', events: ['ticket.created'] }], ['patch', '/settings/webhooks/x', { isActive: false }], ['delete', '/settings/webhooks/x'],
    ['get', '/settings/webhook-deliveries'], ['post', '/settings/webhook-deliveries/x/retry'],
    ['get', '/companies'], ['post', '/companies', { name: 'Mine' }], ['patch', '/companies/x', { isActive: false }], ['post', '/companies/x/installations', { name: 'Mine' }],
    ['patch', '/installations/x', { isActive: false }], ['post', '/installations/x/updates-test'], ['post', '/installations/x/credentials', {}], ['post', '/installations/x/credentials/y/revoke'],
    ['get', '/webhook-monitor'], ['get', '/webhook-monitor/events'], ['post', '/webhook-monitor/events/retry-failed'], ['post', '/webhook-monitor/events/x/retry'],
    ['get', '/webhook-monitor/deliveries'], ['post', '/webhook-monitor/deliveries/retry-failed'], ['post', '/webhook-monitor/deliveries/x/retry'],
    ['get', '/payments/settings'], ['post', '/payments/fees', { name: 'Mine', amount: 1 }], ['patch', '/payments/fees/x', { isActive: false }], ['post', '/payments/00000000-0000-4000-8000-000000000000/refund', {}],
  ];
  const go = (c: Client, [m, path, body]: (typeof calls)[number]) => (m === 'get' ? c.get(path) : m === 'delete' ? c.delete(path) : c[m as 'post' | 'put' | 'patch'](path, body ?? {}));

  it('no custom role can be given the settings permission', async () => {
    for (const type of ['GENERAL', 'DEVELOPER', 'SALES']) {
      const r = await admin.post('/roles', { name: `Sneaky ${type}`, description: '', type, permissions: ['dashboard.view', 'settings.manage'] });
      expect([r.status, Object.keys(fieldsOf(r))], type).toEqual([400, ['permissions']]);
    }
    const role = (await admin.post('/roles', { name: 'Keeper', description: '', permissions: ['users.view'] })).body.id;
    expect((await admin.patch(`/roles/${role}`, { permissions: ['roles.manage'] })).status).toBe(400);
    expect((await admin.patch(`/roles/${role}`, { permissions: ['settings.manage'] })).status).toBe(400);
    expect((await admin.patch(`/roles/${R.manager.id}`, { permissions: ['settings.manage'] })).status).toBe(400);
    expect(await prisma.rolePermission.count({ where: { permission: 'settings.manage', role: { key: null } } })).toBe(0);
  });

  it('a role that holds every permission, the settings one stored too, is still refused by every call', async () => {
    const all = await makeRole('Everything', [...ALL_PERMISSIONS]);
    roles = await signIn(await makeUser('Eve Everything', all.id));
    expect((await roles.get('/auth/me')).body.permissions).not.toContain('settings.manage');
    const counts = async () => [await prisma.company.count(), await prisma.apiKey.count(), await prisma.webhookEndpoint.count(), await prisma.supportFee.count(), await prisma.setting.count()];
    const before = await counts();
    for (const c of calls) {
      for (const who of [roles, manager]) expect((await go(who, c)).status, c.slice(0, 2).join(' ')).toBe(403);
      expect((await go(new Client(), c)).status, c.slice(0, 2).join(' ')).toBe(401);
    }
    expect(await counts()).toEqual(before);
    // The rest of what the role holds still works.
    expect((await roles.get('/roles')).status).toBe(200);
    expect((await roles.get('/audit')).status).toBe(200);
  });
});
