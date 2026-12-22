import request from 'supertest';
import type { Permission } from '@sscc/shared';
import { createApp } from '../src/app.ts';
import { hashPassword } from '../src/lib/crypto.ts';
import { prisma } from '../src/lib/prisma.ts';
import { seedRoles } from '../src/scripts/seed-data.ts';

export { prisma };
export const app = createApp();
export const PASSWORD = 'Test-passw0rd!';

export async function reset() {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename::text FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  return seedRoles(prisma);
}

export async function makeRole(name: string, permissions: Permission[]) {
  return prisma.role.create({ data: { name, permissions: { create: permissions.map((permission) => ({ permission })) } } });
}
export async function makeUser(name: string, roleId: string) {
  return prisma.user.create({ data: { name, email: `${name.toLowerCase().replaceAll(' ', '.')}@test.local`, passwordHash: await hashPassword(PASSWORD), roleId } });
}

/** A signed-in API client that behaves like the web app. */
export class Client {
  agent = request.agent(app);
  private send(m: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string) { return this.agent[m](`/api${url}`).set('x-sscc-request', '1'); }
  get(url: string) { return this.send('get', url); }
  post(url: string, body: object = {}) { return this.send('post', url).send(body); }
  put(url: string, body: object = {}) { return this.send('put', url).send(body); }
  patch(url: string, body: object = {}) { return this.send('patch', url).send(body); }
  delete(url: string) { return this.send('delete', url); }
  upload(url: string) { return this.send('post', url); }
  login(email: string, password = PASSWORD) { return this.post('/auth/login', { email, password }); }
}
export async function signIn(user: { email: string }) {
  const c = new Client();
  const r = await c.login(user.email);
  if (r.status !== 200) throw new Error(`login failed: ${r.text}`);
  return c;
}
