// Runs the app against a separate demo database with sample records. Your real data is not touched.
// Demo sign-ins are in server/src/scripts/demo.ts.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = readFileSync(path.join(root, 'server', '.env'), 'utf8').match(/^DEMO_DATABASE_URL="?([^"\r\n]+)/m)?.[1];
if (!url) { console.error('DEMO_DATABASE_URL is missing from server/.env'); process.exit(1); }
const env = { ...process.env, DATABASE_URL: url, PORT: '4101', WEB_PORT: '5181', API_URL: 'http://localhost:4101', APP_ORIGIN: 'http://localhost:5181', UPLOAD_DIR: path.join(root, '.local', 'demo-uploads') };
const step = (cmd, cwd) => { if (spawnSync(cmd, { cwd, env, stdio: 'inherit', shell: true }).status !== 0) process.exit(1); };
step('node scripts/localdb.mjs start', root);
step('npx prisma migrate deploy', path.join(root, 'server'));
step('npx tsx src/scripts/demo.ts', path.join(root, 'server'));
spawn('npx concurrently -k -n api,web "npm run dev -w server" "npm run dev -w web"', { cwd: root, env, stdio: 'inherit', shell: true });
