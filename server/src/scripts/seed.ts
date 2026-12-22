// Creates the built-in roles and, when there is no administrator yet, the first one
// from SEED_ADMIN_* in the environment. Safe to run repeatedly.
import { ADMIN_ROLE_KEY } from '@sscc/shared';
import { prisma } from '../lib/prisma.ts';
import { passwordField } from '../routes/auth.ts';
import { createAdmin, seedRoles, seedServices } from './seed-data.ts';

await seedRoles(prisma);
await seedServices(prisma);
if (await prisma.user.count({ where: { role: { key: ADMIN_ROLE_KEY } } })) {
  console.log('An administrator already exists; nothing to create.');
} else {
  const { SEED_ADMIN_NAME, SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD } = process.env;
  if (!SEED_ADMIN_EMAIL || !SEED_ADMIN_PASSWORD) {
    console.log('No administrator yet. Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD, or run: npm run admin:create');
  } else {
    passwordField.parse(SEED_ADMIN_PASSWORD);
    await createAdmin(prisma, { name: SEED_ADMIN_NAME || 'Administrator', email: SEED_ADMIN_EMAIL, password: SEED_ADMIN_PASSWORD, mustChangePassword: true });
    console.log(`Created administrator ${SEED_ADMIN_EMAIL} (must choose a new password at first sign-in).`);
  }
}
await prisma.$disconnect();
