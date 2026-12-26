import { createApp } from './app.ts';
import { config } from './config.ts';
import { prisma } from './lib/prisma.ts';
import { startStats } from './webhooks/stats.ts';
import { startWorkers } from './workers.ts';
import { stopLive } from './services/live.ts';
import { syncPermissions } from './services/permissions.ts';
import { logPaymentSetup } from './services/payment-providers/index.ts';

const BACKLOG = 2048; // connections that may wait to be accepted during a burst
const server = createApp().listen(config.port, config.host, BACKLOG, (err?: Error) => {
  if (err) { console.error(err.message); process.exit(1); }
  console.log(`Control Center API listening on port ${config.port} (${config.env})`);
  logPaymentSetup();
  // New permissions become available to choose for roles. The checks themselves do not depend on this.
  syncPermissions().then((r) => { if (r.added.length || r.retired.length || r.returned.length) console.log(`Permissions: ${r.added.length} added, ${r.returned.length} returned, ${r.retired.length} retired`); })
    .catch((e: unknown) => console.error('Permissions could not be synchronized; the Roles page will try again', e));
});
const stopStats = startStats();
const stopWorkers = config.runWorker ? startWorkers() : async () => {};

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
  const live = stopLive(); // open streams would otherwise keep server.close() waiting
  const closed = new Promise((ok) => server.close(ok));
  void Promise.all([live, closed, stopWorkers()]).then(stopStats).then(() => prisma.$disconnect()).then(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});
