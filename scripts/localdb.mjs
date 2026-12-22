// Project-private PostgreSQL cluster for local development.
// Uses the PostgreSQL binaries already installed on this machine, but keeps its own data
// directory (.local/pgdata) and port, so it never touches any other PostgreSQL service.
// Production does not use this file: set DATABASE_URL to your managed database instead.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = path.join(ROOT, '.local');
const DATA = path.join(LOCAL, 'pgdata');
const CREDS = path.join(LOCAL, 'db.json');
const LOG = path.join(LOCAL, 'postgres.log');
const ENV_FILE = path.join(ROOT, 'server', '.env');
export const PORT = Number(process.env.LOCAL_DB_PORT || 5544);

function pgBin() {
  if (process.env.PG_BIN) return process.env.PG_BIN;
  const base = 'C:/Program Files/PostgreSQL';
  if (existsSync(base)) {
    const versions = readdirSync(base).filter((v) => existsSync(path.join(base, v, 'bin', 'initdb.exe'))).sort((a, b) => Number(b) - Number(a));
    if (versions[0]) return path.join(base, versions[0], 'bin');
  }
  return ''; // rely on PATH
}

function run(tool, args, { env = {}, quiet = false, detached = false } = {}) {
  const bin = pgBin();
  const exe = bin ? path.join(bin, process.platform === 'win32' ? `${tool}.exe` : tool) : tool;
  return spawnSync(exe, args, {
    env: { ...process.env, ...env },
    stdio: detached ? 'ignore' : quiet ? 'pipe' : 'inherit',
    encoding: 'utf8',
  });
}

export function isRunning() {
  return run('pg_ctl', ['status', '-D', DATA], { quiet: true }).status === 0;
}

export function init() {
  mkdirSync(LOCAL, { recursive: true });
  if (existsSync(path.join(DATA, 'PG_VERSION'))) return JSON.parse(readFileSync(CREDS, 'utf8'));
  const creds = { superuser: 'sscc_owner', superPassword: randomBytes(24).toString('hex'), user: 'sscc_app', password: randomBytes(24).toString('hex') };
  const pw = path.join(LOCAL, 'pw.tmp');
  writeFileSync(pw, creds.superPassword);
  try {
    const r = run('initdb', ['-D', DATA, '-U', creds.superuser, `--pwfile=${pw}`, '-A', 'scram-sha-256', '-E', 'UTF8', '--locale-provider=builtin', '--builtin-locale=C.UTF-8', '--locale=C'], { quiet: true });
    if (r.status !== 0) throw new Error(`initdb failed: ${r.stderr || r.error}`);
  } finally {
    rmSync(pw, { force: true });
  }
  writeFileSync(CREDS, JSON.stringify(creds, null, 2), { mode: 0o600 });
  return creds;
}

export function start() {
  if (isRunning()) return;
  const r = run('pg_ctl', ['start', '-w', '-D', DATA, '-l', LOG, '-o', `-p ${PORT} -c listen_addresses=127.0.0.1`], { detached: true });
  if (r.status !== 0) throw new Error(`PostgreSQL did not start. See ${LOG}`);
}

export function createDatabases(creds, names) {
  const psql = (sql) => {
    const r = run('psql', ['-h', '127.0.0.1', '-p', String(PORT), '-U', creds.superuser, '-d', 'postgres', '-tAq', '-v', 'ON_ERROR_STOP=1', '-c', sql], { env: { PGPASSWORD: creds.superPassword }, quiet: true });
    if (r.status !== 0) throw new Error(r.stderr || String(r.error));
    return r.stdout.trim();
  };
  if (!psql(`select 1 from pg_roles where rolname='${creds.user}'`)) psql(`create role ${creds.user} login createdb password '${creds.password}'`);
  for (const n of names) if (!psql(`select 1 from pg_database where datname='${n}'`)) psql(`create database ${n} owner ${creds.user}`);
}

/** True when server/.env points somewhere other than the project-private cluster. */
function usesExternalDb() {
  if (!existsSync(ENV_FILE)) return false;
  const m = readFileSync(ENV_FILE, 'utf8').match(/^DATABASE_URL="?([^"\r\n]+)/m);
  return !!m && !m[1].includes(`:${PORT}/`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  if (usesExternalDb() && cmd === 'start') process.exit(0);
  if (cmd === 'start') {
    if (!existsSync(path.join(DATA, 'PG_VERSION'))) { console.error('Local database is not set up yet. Run: npm run setup'); process.exit(1); }
    start(); console.log(`Local database running on 127.0.0.1:${PORT}`);
  } else if (cmd === 'stop') run('pg_ctl', ['stop', '-D', DATA, '-m', 'fast']);
  else if (cmd === 'status') console.log(isRunning() ? `running on 127.0.0.1:${PORT}` : 'stopped');
  else { console.error('Usage: node scripts/localdb.mjs start|stop|status'); process.exit(1); }
}
