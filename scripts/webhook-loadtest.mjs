// Load test for POST /api/webhooks/socialsell. Uses its own database (sscc_load), recreated each run, and its own
// API and worker processes. Build first: npm run build -w server
//   node scripts/webhook-loadtest.mjs --apis 1 --workers 1 --seconds 30 --connections 1000 --companies 20 [--crash]
// Everything, including the program generating the load, runs on this computer, so results are pessimistic.
import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = path.join(root, 'server');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i < 0 ? d : Number(process.argv[i + 1]); };
const APIS = arg('apis', 1), WORKERS = arg('workers', 1), SECONDS = arg('seconds', 30), CONNECTIONS = arg('connections', 1000), COMPANIES = arg('companies', 20), WORKER_CONCURRENCY = arg('concurrency', 5);
const CRASH = process.argv.includes('--crash');
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const sha = (s) => createHash('sha256').update(s).digest('hex');

// ---------- Database ----------
const base = readFileSync(path.join(server, '.env'), 'utf8').match(/^TEST_DATABASE_URL="?([^"\r\n]+)/m)?.[1];
if (!base) throw new Error('TEST_DATABASE_URL is missing from server/.env');
const url = new URL(base); url.pathname = '/sscc_load';
const maint = new URL(base); maint.pathname = '/postgres'; maint.search = '';
/** PostgreSQL's own housekeeping may be connected for a moment, so this is tried more than once. */
async function recreate(create) {
  const c = new pg.Client(maint.href);
  await c.connect();
  for (let i = 0; ; i++) {
    try { await c.query('DROP DATABASE IF EXISTS sscc_load WITH (FORCE)'); break; } catch (e) { if (i > 60) throw e; await sleep(2000); }
  }
  if (create) await c.query('CREATE DATABASE sscc_load');
  await c.end();
}
await recreate(true);
const KEY = randomBytes(32);
const env = { ...process.env, NODE_ENV: 'production', DATABASE_URL: url.href, ENCRYPTION_KEY: KEY.toString('base64'), HOST: '127.0.0.1', APP_ORIGIN: 'http://localhost', UPLOAD_DIR: path.join(os.tmpdir(), 'sscc-load'), WORKER_CONCURRENCY: String(WORKER_CONCURRENCY) };
const m = spawnSync('npx prisma migrate deploy', { cwd: server, env, shell: true, encoding: 'utf8' });
if (m.status !== 0) throw new Error(m.stderr || m.stdout);
const dbUrl = new URL(url.href); dbUrl.search = '';
const db = new pg.Pool({ connectionString: dbUrl.href, max: 3 });
db.on('error', () => {});
const one = async (sql, p) => (await db.query(sql, p)).rows[0];

const encrypt = (t) => { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', KEY, iv), d = Buffer.concat([c.update(t), c.final()]); return [iv, c.getAuthTag(), d].map((b) => b.toString('base64')).join('.'); };
await db.query(`INSERT INTO "Role" ("id","key","name","isSystem","updatedAt") VALUES ('r','ADMIN','Admin',true,now())`);
for (let i = 0; i < 5; i++) await db.query(`INSERT INTO "User" ("id","name","email","passwordHash","roleId","updatedAt") VALUES ($1,$2,$3,'x','r',now())`, [`u${i}`, `Staff ${i}`, `s${i}@load.test`]);
const senders = [];
for (let i = 0; i < COMPANIES; i++) {
  const keyId = `cb_${randomBytes(9).toString('hex')}`, key = `${keyId}.${randomBytes(32).toString('base64url')}`, secret = `cbs_${randomBytes(32).toString('base64url')}`;
  await db.query(`INSERT INTO "Company" ("id","name","updatedAt") VALUES ($1,$2,now())`, [`c${i}`, `Company ${i}`]);
  await db.query(`INSERT INTO "Installation" ("id","companyId","name","ratePerMinute","updatedAt") VALUES ($1,$2,'Main',60000,now())`, [`i${i}`, `c${i}`]);
  await db.query(`INSERT INTO "InstallationCredential" ("id","installationId","keyId","keyHash","signingSecretEnc","createdById") VALUES ($1,$2,$3,$4,$5,'u0')`, [randomUUID(), `i${i}`, keyId, sha(key), encrypt(secret)]);
  senders.push({ i, key, secret });
}

// ---------- Processes ----------
const procs = [];
function run(kind, file, extra) {
  const p = spawn(process.execPath, ['--enable-source-maps', file], { cwd: server, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  const entry = { kind, p, log: '' };
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { entry.log = (entry.log + d).slice(-4000); });
  procs.push(entry);
  return entry;
}
const ports = Array.from({ length: APIS }, (_, i) => 4301 + i);
const startApi = (port) => run('api', 'dist/index.js', { PORT: String(port), RUN_WORKER: 'false' });
const startWorker = () => run('worker', 'dist/worker.js', {});
ports.forEach(startApi);
for (const port of ports) for (let i = 0; ; i++) {
  try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) break; } catch { /* starting */ }
  if (i > 60) throw new Error(`API did not start: ${procs.map((x) => x.log).join('\n')}`);
  await sleep(250);
}

// ---------- Resource use, sampled by one PowerShell process ----------
const samples = [];
const postmaster = Number(readFileSync(path.join(root, '.local', 'pgdata', 'postmaster.pid'), 'utf8').split('\n')[0]);
const ps = `while($true){ $pg=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${postmaster}" -Property ProcessId).ProcessId; Get-Process node,postgres -ErrorAction SilentlyContinue | ForEach-Object { $k = if($pg -contains $_.Id -or $_.Id -eq ${postmaster}){'db'}else{'x'}; "$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) $k $($_.Id) $([math]::Round($_.CPU,3)) $([math]::Round($_.WorkingSet64/1MB,1)) $([math]::Round($_.PrivateMemorySize64/1MB,1))" }; Start-Sleep -Milliseconds 800 }`;
const sampler = spawn('powershell', ['-NoProfile', '-Command', ps], { stdio: ['ignore', 'pipe', 'ignore'] });
let part = '';
sampler.stdout.on('data', (d) => { const l = (part + d).split(/\r?\n/); part = l.pop(); for (const x of l) { const [t, k, pid, cpu, ws, priv] = x.split(' '); samples.push({ t: +t, k, pid: +pid, cpu: +cpu, ws: +ws, priv: +priv }); } });
await sleep(4000);

function usage(from, to) {
  const span = (to - from) / 1000;
  const kinds = { load: new Set([process.pid]), ...Object.fromEntries(['api', 'worker'].map((k) => [k, new Set(procs.filter((x) => x.kind === k).map((x) => x.p.pid))])) };
  const out = {};
  for (const k of ['api', 'worker', 'db', 'load']) {
    const mine = samples.filter((s) => s.t >= from - 1500 && s.t <= to + 1500 && (k === 'db' ? s.k === 'db' : kinds[k].has(s.pid)));
    const per = Map.groupBy(mine, (s) => s.pid);
    let cores = 0; for (const l of per.values()) { const dt = (l.at(-1).t - l[0].t) / 1000; if (dt > 0) cores += (l.at(-1).cpu - l[0].cpu) / Math.max(dt, span * 0.5); }
    const peak = Math.max(0, ...[...Map.groupBy(mine, (s) => s.t - (s.t % 1000)).values()].map((l) => [...new Map(l.map((s) => [s.pid, s])).values()].reduce((n, s) => n + (k === 'db' ? s.priv : s.ws), 0)));
    out[k] = { cpuCores: +cores.toFixed(2), peakMemMB: Math.round(peak) };
  }
  return out;
}

// ---------- Load ----------
const accepted = new Map(); // event -> ticket
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity, maxFreeSockets: CONNECTIONS });
let seq = 0;
function make(sender) {
  const n = ++seq;
  const id = `load-${n}-${randomBytes(4).toString('hex')}`;
  const body = JSON.stringify({ id, type: 'ticket.created', data: { ticketId: `T${n}`, requester: { id: `user-${n % 200}`, name: `User ${n % 200}`, email: `user${n % 200}@company${sender.i}.test` }, subject: `Cannot connect my shop (${n})`, description: 'The page shows an error after I press Save. It started this morning. '.repeat(8), priority: 'NORMAL', category: 'BUG', module: 'Orders' } });
  return { id, n, sender, body };
}
function post(msg, port) {
  return new Promise((ok) => {
    const t0 = performance.now();
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = 'v1=' + createHmac('sha256', msg.sender.secret).update(`${ts}.`).update(msg.body).digest('hex');
    const req = http.request({ host: '127.0.0.1', port, path: '/api/webhooks/socialsell', method: 'POST', agent, timeout: 60_000, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(msg.body), authorization: `Bearer ${msg.sender.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sig } }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; }); res.on('end', () => {
        if (res.statusCode === 202) accepted.set(msg.id, msg);
        ok({ status: String(res.statusCode), ms: performance.now() - t0, dup: b.includes('"duplicate":true') });
      }); res.on('error', (e) => ok({ status: e.code ?? 'ERR', ms: performance.now() - t0 }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', (e) => ok({ status: e.code ?? 'ERR', ms: performance.now() - t0 }));
    req.end(msg.body);
  });
}
function summarise(rs, secs) {
  const ms = rs.filter((r) => r.status === '202').map((r) => r.ms).sort((a, b) => a - b);
  const q = (p) => (ms.length ? Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * p))]) : null);
  const by = {}; for (const r of rs) by[r.status] = (by[r.status] ?? 0) + 1;
  return { requests: rs.length, seconds: +secs.toFixed(2), accepted: ms.length, perSecond: Math.round(ms.length / secs), errorRatePct: +((1 - ms.length / rs.length) * 100).toFixed(3), statuses: by, ms: { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) }, duplicates: rs.filter((r) => r.dup).length };
}
const report = { setup: { apis: APIS, workers: WORKERS, workerConcurrency: WORKER_CONCURRENCY, connections: CONNECTIONS, companies: COMPANIES, cpu: os.cpus()[0].model.trim(), logicalCpus: os.cpus().length, memGB: Math.round(os.totalmem() / 2 ** 30), node: process.version, platform: `${os.platform()} ${os.release()}` } };
const pick = () => senders[Math.floor(Math.random() * senders.length)];
const portOf = (k) => ports[k % ports.length];

// Warm-up, not measured.
for (let k = 0; k < 5; k++) await Promise.all(Array.from({ length: 40 }, (_, x) => post(make(pick()), portOf(x))));

// A. Exactly CONNECTIONS requests at the same instant, each on its own new connection.
report.bursts = [];
for (let b = 0; b < 3; b++) {
  agent.destroy();
  const msgs = Array.from({ length: CONNECTIONS }, () => make(pick()));
  const t0 = performance.now();
  const rs = await Promise.all(msgs.map((x, k) => post(x, portOf(k))));
  report.bursts.push(summarise(rs, (performance.now() - t0) / 1000));
  await sleep(1500);
}

// B. CONNECTIONS requests always in flight, for SECONDS. One in twenty is a resend of an earlier event.
for (let i = 0; i < WORKERS; i++) startWorker();
await sleep(1500);
const done0 = Number((await one(`SELECT count(*) n FROM "InboundEvent" WHERE status='DONE'`)).n);
const rs = [], recent = [];
let crashed = null;
const from = Date.now(), t0 = performance.now(), end = t0 + SECONDS * 1000;
const crashPlan = CRASH ? (async () => {
  await sleep(SECONDS * 400);
  const api = procs.find((x) => x.kind === 'api'), worker = procs.find((x) => x.kind === 'worker');
  api.p.kill('SIGKILL'); worker.p.kill('SIGKILL');
  crashed = { atSecond: +((performance.now() - t0) / 1000).toFixed(1) };
  await sleep(1000);
  startApi(ports[0]);
})() : null;
await Promise.all(Array.from({ length: CONNECTIONS }, async (_, k) => {
  while (performance.now() < end) {
    const msg = recent.length > 100 && Math.random() < 0.05 ? recent[Math.floor(Math.random() * recent.length)] : make(pick());
    const r = await post(msg, portOf(k));
    rs.push(r);
    if (r.status === '202') { if (recent.length < 2000) recent.push(msg); else recent[Math.floor(Math.random() * 2000)] = msg; } else await sleep(200);
  }
}));
await crashPlan;
const secs = (performance.now() - t0) / 1000, to = Date.now();
await sleep(2500);
report.sustained = summarise(rs, secs);
report.sustained.resources = usage(from, to);
const q = await one(`SELECT count(*) FILTER (WHERE status='DONE') done, count(*) FILTER (WHERE status IN ('PENDING','PROCESSING')) waiting FROM "InboundEvent"`);
report.sustained.workersFinishedDuringLoad = Number(q.done) - done0;
report.sustained.backlogAtEnd = Number(q.waiting);

// C. Workers clear what is left.
if (CRASH) { report.crash = { ...crashed, killed: 'one API process and one worker, without warning' }; if (WORKERS === 1) startWorker(); }
const stuck = async () => Number((await one(`SELECT count(*) n FROM "InboundEvent" WHERE status='PROCESSING'`)).n);
if (CRASH) report.crash.eventsInHandWhenWorkerDied = await stuck();
const d0 = performance.now(), df = Date.now(), doneAt = Number((await one(`SELECT count(*) n FROM "InboundEvent" WHERE status='DONE'`)).n);
let left;
do { await sleep(500); left = Number((await one(`SELECT count(*) n FROM "InboundEvent" WHERE status IN ('PENDING','PROCESSING')`)).n); } while (left && performance.now() - d0 < 900_000);
const dsecs = (performance.now() - d0) / 1000;
const total = Number((await one(`SELECT count(*) n FROM "InboundEvent" WHERE status='DONE'`)).n);
await sleep(2000);
const t = await one(`SELECT avg(extract(epoch FROM "finishedAt"-"startedAt")*1000) a, percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM "finishedAt"-"startedAt")*1000) p FROM "InboundEvent" WHERE status='DONE'`);
report.drain = { events: total - doneAt, seconds: +dsecs.toFixed(1), perSecond: Math.round((total - doneAt) / dsecs), processingMsAvg: Math.round(t.a), processingMsP95: Math.round(t.p), resources: usage(df, Date.now()) };

// D. Is everything there, once, in the right company?
const stored = new Set((await db.query(`SELECT "eventId" FROM "InboundEvent"`)).rows.map((r) => r.eventId));
const tk = (await db.query(`SELECT "companyId", "sourceTicketId" FROM "Ticket"`)).rows;
const where = new Map(tk.map((x) => [x.sourceTicketId, x.companyId]));
const st = await one(`SELECT count(*) FILTER (WHERE status='FAILED') failed, count(*) FILTER (WHERE attempts>1) retried, count(DISTINCT "eventId") distinct_events, count(*) n FROM "InboundEvent"`);
report.correctness = {
  acceptedEvents: accepted.size, acceptedButNotStored: [...accepted.keys()].filter((id) => !stored.has(id)).length,
  acceptedWithoutTicket: [...accepted.values()].filter((x) => !where.has(`T${x.n}`)).length, ticketsInWrongCompany: [...accepted.values()].filter((x) => where.has(`T${x.n}`) && where.get(`T${x.n}`) !== `c${x.sender.i}`).length,
  tickets: tk.length, duplicateTickets: tk.length - where.size, storedEvents: Number(st.n), failedEvents: Number(st.failed), retriedEvents: Number(st.retried), stillWaiting: left,
};
report.errorsLogged = procs.map((x) => `${x.kind}: ${x.log.split('\n').filter((l) => /error/i.test(l)).slice(-2).join(' | ')}`).filter((l) => !/: $/.test(l));

sampler.kill(); agent.destroy();
for (const x of procs) x.p.kill();
await db.end();
mkdirSync(path.join(root, '.local', 'loadtest'), { recursive: true });
writeFileSync(path.join(root, '.local', 'loadtest', `${APIS}api-${WORKERS}worker${CRASH ? '-crash' : ''}.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 1));
await sleep(500);
await recreate(false);
process.exit(0);
