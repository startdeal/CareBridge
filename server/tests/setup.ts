import { execSync } from 'node:child_process';
import dotenv from 'dotenv';

export default function () {
  dotenv.config({ quiet: true });
  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL }, stdio: 'pipe' });
}
