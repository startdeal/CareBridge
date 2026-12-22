// One-time setup: private database, server/.env with generated secrets, migrations and seed.
// Safe to run again: existing data and .env values are kept.
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORT, createDatabases, init, start } from './localdb.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(ROOT, 'server', '.env');

if (!existsSync(ENV_FILE)) {
  console.log('Creating the local database...');
  const creds = init();
  start();
  createDatabases(creds, ['sscc', 'sscc_test', 'sscc_demo']);
  const url = (db) => `postgresql://${creds.user}:${creds.password}@127.0.0.1:${PORT}/${db}?schema=public`;
  writeFileSync(ENV_FILE, `# Local configuration. Never commit this file. See .env.example for what each value means.
NODE_ENV=development
PORT=4100
APP_ORIGIN=http://localhost:5180
DATABASE_URL="${url('sscc')}"
TEST_DATABASE_URL="${url('sscc_test')}"
DEMO_DATABASE_URL="${url('sscc_demo')}"
ENCRYPTION_KEY=${randomBytes(32).toString('base64')}
UPLOAD_DIR=../uploads

# First administrator. Used once by the seed, which forces a password change at first login.
SEED_ADMIN_NAME="Administrator"
SEED_ADMIN_EMAIL=admin@socialsell.local
SEED_ADMIN_PASSWORD=${randomBytes(12).toString('base64url')}
`, { mode: 0o600 });
  console.log('Wrote server/.env');
} else {
  console.log('Keeping the existing server/.env');
  if (existsSync(path.join(ROOT, '.local', 'pgdata'))) start();
}

const npm = (args) => {
  const r = spawnSync(`npm ${args.join(" ")}`, { cwd: ROOT, stdio: "inherit", shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
npm(['run', 'generate', '-w', 'server']);
npm(['run', 'migrate', '-w', 'server']);
npm(['run', 'seed', '-w', 'server']);
console.log('\nSetup complete. Start the app with: npm run dev\nOpen http://localhost:5180 and sign in with SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD from server/.env');
