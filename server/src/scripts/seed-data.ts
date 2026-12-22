import { ADMIN_ROLE_KEY, DEFAULT_MANAGER_PERMISSIONS, MANAGER_ROLE_KEY } from '@sscc/shared';
import { hashPassword } from '../lib/crypto.ts';
import type { PrismaClient } from '../generated/prisma/client.ts';

/** Built-in roles. Existing roles are left as the administrator configured them. */
export async function seedRoles(db: PrismaClient) {
  const admin = await db.role.upsert({ where: { key: ADMIN_ROLE_KEY }, update: {}, create: { key: ADMIN_ROLE_KEY, name: 'Admin', description: 'Full access to everything', isSystem: true } });
  const manager = await db.role.upsert({ where: { key: MANAGER_ROLE_KEY }, update: {}, create: { key: MANAGER_ROLE_KEY, name: 'Manager', description: 'Handles assigned customers and tickets', isSystem: true, permissions: { create: DEFAULT_MANAGER_PERMISSIONS.map((permission) => ({ permission })) } } });
  return { admin, manager };
}

/** Starting service catalogue, only if none exists yet. */
export async function seedServices(db: PrismaClient) {
  if (await db.service.count()) return;
  await db.service.createMany({ data: [
    { name: 'WhatsApp integration', category: 'Integration', description: 'Connect WhatsApp Business messaging to SocialSell.' },
    { name: 'AI automation', category: 'Automation', description: 'Additional AI-driven replies, tagging and workflows.' },
    { name: 'Custom application feature', category: 'Development', description: 'A feature built for one customer inside their SocialSell application.' },
    { name: 'Social media integration', category: 'Integration', description: 'Connect further social channels.' },
    { name: 'Custom development', category: 'Development', description: 'Project work scoped with the customer.' },
    { name: 'Business-specific automation', category: 'Automation', description: 'Automate a process particular to the business.' },
    { name: 'Additional application module', category: 'Module', description: 'Enable or build an extra SocialSell module.' },
  ] });
}

export async function createAdmin(db: PrismaClient, a: { name: string; email: string; password: string; mustChangePassword: boolean }) {
  const { admin } = await seedRoles(db);
  return db.user.create({ data: { name: a.name, email: a.email.trim().toLowerCase(), passwordHash: await hashPassword(a.password), mustChangePassword: a.mustChangePassword, roleId: admin.id } });
}

/** Sign-ins for trying the Sales Executive work locally. Development and demo databases only. */
export const DEMO_USERS = [
  { name: 'Sana Sales', email: 'sana.sales@demo.test', role: 'Sales Executive', password: 'Demo-Sales-Pass-2026' },
] as const;

/**
 * Adds each demo user that is missing, with the custom role of that name (created by the lead
 * migration, never here). A user whose email already exists is left exactly as it is, so running
 * this again changes nothing.
 */
export async function seedDemoUsers(db: PrismaClient) {
  const result: { email: string; outcome: 'created' | 'exists' }[] = [];
  for (const u of DEMO_USERS) {
    const email = u.email.toLowerCase();
    if (await db.user.findUnique({ where: { email }, select: { id: true } })) { result.push({ email, outcome: 'exists' }); continue; }
    const role = await db.role.findFirst({ where: { key: null, name: { equals: u.role, mode: 'insensitive' } } });
    if (!role) throw new Error(`The "${u.role}" role does not exist. Run "npm run migrate" first.`);
    try {
      await db.user.create({ data: { name: u.name, email, roleId: role.id, passwordHash: await hashPassword(u.password), isActive: true, mustChangePassword: false } });
      result.push({ email, outcome: 'created' });
    } catch (e) {
      // Another run created it at the same moment.
      if ((e as { code?: string }).code !== 'P2002') throw e;
      result.push({ email, outcome: 'exists' });
    }
  }
  return result;
}
