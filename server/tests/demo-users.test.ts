// The demo Sales Executive sign-in added by "npm run seed:demo-users".
import { beforeAll, describe, expect, it } from 'vitest';
import { passwordField } from '../src/routes/auth.ts';
import { DEMO_USERS, seedDemoUsers } from '../src/scripts/seed-data.ts';
import { Client, makeRole, makeUser, prisma, reset } from './helpers.ts';

const sana = DEMO_USERS[0];
let adminBefore: unknown, managerBefore: unknown;

beforeAll(async () => {
  const R = await reset();
  await makeRole('Sales Executive', ['dashboard.view', 'customers.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert']);
  const a = await makeUser('Ada Admin', R.admin.id);
  const m = await makeUser('Mo Manager', R.manager.id);
  adminBefore = await prisma.user.findUniqueOrThrow({ where: { id: a.id } });
  managerBefore = await prisma.user.findUniqueOrThrow({ where: { id: m.id } });
});

describe('demo users seed', () => {
  it('uses a password the app itself would accept', () => {
    expect(passwordField.safeParse(sana.password).success).toBe(true);
  });

  it('creates Sana Sales once, with the existing Sales Executive role, active', async () => {
    expect(await seedDemoUsers(prisma)).toEqual([{ email: sana.email, outcome: 'created' }]);
    expect(await seedDemoUsers(prisma)).toEqual([{ email: sana.email, outcome: 'exists' }]);
    await Promise.all([seedDemoUsers(prisma), seedDemoUsers(prisma)]);
    const users = await prisma.user.findMany({ where: { email: sana.email }, include: { role: true } });
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ name: 'Sana Sales', isActive: true, mustChangePassword: false, role: { name: 'Sales Executive', key: null } });
    expect(users[0]!.passwordHash).not.toContain(sana.password);
    expect(await prisma.role.count({ where: { name: 'Sales Executive' } })).toBe(1);
  });

  it('leaves Admin and Manager accounts untouched', async () => {
    const [a, m] = [adminBefore as { id: string }, managerBefore as { id: string }];
    expect(await prisma.user.findUniqueOrThrow({ where: { id: a.id } })).toEqual(adminBefore);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: m.id } })).toEqual(managerBefore);
  });

  it('signs in through the normal login as a Sales Executive and sees the lead dashboard', async () => {
    const c = new Client();
    expect((await c.login(sana.email, 'wrong-password-123')).status).toBe(401);
    expect((await c.login(sana.email, sana.password)).status).toBe(200);
    const me = await c.get('/auth/me');
    expect(me.body).toMatchObject({ name: 'Sana Sales', role: 'Sales Executive', mustChangePassword: false });
    const d = await c.get('/dashboard');
    expect(d.status).toBe(200);
    expect(d.body.leads).toMatchObject({ total: 0, open: 0, all: false });
    expect(d.body.sales).toBeNull();
  });

  it('refuses to run without the role instead of creating one', async () => {
    await prisma.user.deleteMany({ where: { email: sana.email } });
    await prisma.role.deleteMany({ where: { name: 'Sales Executive' } });
    await expect(seedDemoUsers(prisma)).rejects.toThrow(/role does not exist/);
    expect(await prisma.user.count({ where: { email: sana.email } })).toBe(0);
  });
});
