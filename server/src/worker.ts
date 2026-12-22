// Runs the background work on its own, without the API. Start as many of these as needed.
import { config } from './config.ts';
import { prisma } from './lib/prisma.ts';
import { startWorkers } from './workers.ts';

const stop = startWorkers();
console.log(`Worker started (${config.workerConcurrency} events at a time)`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
  void stop().then(() => prisma.$disconnect()).then(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref(); // anything unfinished is picked up by another worker
});
