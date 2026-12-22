import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `generate` must work without a database, so an empty URL is allowed here.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
