// Adds the demo sign-ins from seed-data.ts (currently the Sales Executive "Sana Sales") to a
// development or demo database. Existing users are never changed; safe to run repeatedly.
import { prisma } from '../lib/prisma.ts';
import { seedDemoUsers } from './seed-data.ts';

if (process.env.NODE_ENV === 'production') throw new Error('Demo users are for development and demo databases only.');
for (const r of await seedDemoUsers(prisma)) console.log(r.outcome === 'created' ? `Created ${r.email}.` : `${r.email} already exists; left unchanged.`);
await prisma.$disconnect();
