// The inbound queue. Any number of workers can run at once, in any number of processes.
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { AppError } from '../lib/errors.ts';
import { Prisma, prisma, transaction } from '../lib/prisma.ts';
import { alertInboundFailure } from '../services/alerts.ts';
import { nextNumber } from '../services/records.ts';
import type { EventType, InboundMessage } from './events.ts';
import { handle, NotYet } from './handlers.ts';

/** About two and a half hours of retries: 5 s, 10 s, 20 s and so on, up to an hour apart. */
export const MAX_ATTEMPTS = 12;
export const backoffSeconds = (attempt: number) => Math.min(3600, 5 * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4);
const IDLE_MS = 500;
/** Queue times always come from the database: the clocks of different servers never quite agree. */
const NOW = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`;

/** Stores an event. When this returns, the event is committed and will be processed whatever happens next. */
export async function enqueue(installationId: string, e: InboundMessage): Promise<'accepted' | 'duplicate'> {
  const added = await prisma.$executeRaw`
    INSERT INTO "InboundEvent" ("id", "installationId", "eventId", "type", "contentHash", "payload", "orderingKey")
    VALUES (${randomUUID()}, ${installationId}, ${e.eventId}, ${e.type}, ${e.contentHash}, ${JSON.stringify(e.payload)}::jsonb, ${e.ticketRef === null ? null : `${installationId}:${e.ticketRef}`})
    ON CONFLICT ("installationId", "eventId") DO NOTHING`;
  if (added) return 'accepted';
  const before = await prisma.inboundEvent.findUniqueOrThrow({ where: { installationId_eventId: { installationId, eventId: e.eventId } }, select: { contentHash: true } });
  if (before.contentHash !== e.contentHash) throw new AppError(409, 'EVENT_ID_REUSED', 'This event ID was already used for different content.');
  return 'duplicate';
}

interface Claimed { id: string; installationId: string; type: EventType; payload: unknown; attempts: number; lease: string }

/**
 * Takes up to `limit` due events. Moving nextAttemptAt forward acts as a lease: if this process dies, the event
 * becomes due again and another worker takes it. Events about one ticket wait for earlier ones about it, except the
 * event that creates it, which must be able to overtake a reply that arrived first.
 */
const claim = (limit: number) => prisma.$queryRaw<Claimed[]>`
  UPDATE "InboundEvent" SET "status" = 'PROCESSING', "attempts" = "attempts" + 1, "lease" = gen_random_uuid()::text,
    "startedAt" = ${NOW}, "nextAttemptAt" = ${NOW} + interval '2 minutes'
  WHERE "id" = ANY(ARRAY(
    SELECT e."id" FROM "InboundEvent" e
    WHERE e."nextAttemptAt" <= ${NOW} AND e."attempts" < ${MAX_ATTEMPTS}
      AND (e."orderingKey" IS NULL OR e."type" = 'ticket.created' OR NOT EXISTS (
        SELECT 1 FROM "InboundEvent" p WHERE p."orderingKey" = e."orderingKey" AND p."seq" < e."seq" AND p."nextAttemptAt" IS NOT NULL))
    ORDER BY e."nextAttemptAt" LIMIT ${limit} FOR UPDATE OF e SKIP LOCKED))
  RETURNING "id", "installationId", "type", "payload", "attempts", "lease"`;

class LeaseLost extends Error {}
const describe = (e: unknown) => (e instanceof AppError ? e.message : e instanceof Error ? (e.message.trim().split('\n').at(-1) ?? e.name) : String(e)).slice(0, 300);

async function work(job: Claimed): Promise<'done' | 'retry' | 'failed' | 'lost'> {
  try {
    // Taken before the transaction: inside it, the counter would stay locked and tickets could only be created one at a time.
    const ticketNumber = job.type === 'ticket.created' ? await nextNumber(prisma, 'SS') : undefined;
    await transaction(async (tx) => {
      const held = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "InboundEvent" WHERE "id" = ${job.id} AND "lease" = ${job.lease} AND "status" = 'PROCESSING' FOR UPDATE`;
      if (!held.length) throw new LeaseLost();
      const ticketId = await handle(tx, { ...job, ticketNumber });
      await tx.$executeRaw`UPDATE "InboundEvent" SET "status" = 'DONE', "ticketId" = ${ticketId}, "payload" = NULL, "nextAttemptAt" = NULL, "lease" = NULL, "lastError" = NULL, "finishedAt" = ${NOW} WHERE "id" = ${job.id}`;
    });
    return 'done';
  } catch (e) {
    if (e instanceof LeaseLost) return 'lost';
    const permanent = e instanceof AppError && !(e instanceof NotYet);
    const failed = permanent || job.attempts >= MAX_ATTEMPTS;
    if (!(e instanceof AppError)) console.error(`webhook event ${job.id} (attempt ${job.attempts})`, e);
    const recorded = await prisma.$executeRaw`
      UPDATE "InboundEvent" SET "lease" = NULL, "lastError" = ${describe(e)},
        ${failed ? Prisma.sql`"status" = 'FAILED', "finishedAt" = ${NOW}, "nextAttemptAt" = NULL` : Prisma.sql`"status" = 'PENDING', "nextAttemptAt" = ${NOW} + make_interval(secs => ${backoffSeconds(job.attempts)}::float8)`}
      WHERE "id" = ${job.id} AND "lease" = ${job.lease}`;
    if (failed && recorded) await alertInboundFailure(job, e instanceof AppError ? e.message : 'It could not be processed. See Webhook activity in Settings.');
    return failed ? 'failed' : 'retry';
  }
}

/** One round: returns what happened to each event taken. */
export async function processDue(limit = 10) {
  const r = await Promise.allSettled((await claim(limit)).map(work));
  return r.map((x) => { if (x.status === 'rejected') { console.error('webhook queue', x.reason); return 'lost' as const; } return x.value; });
}

/** Events whose last allowed attempt died with its worker. */
export const giveUpOnLost = () => prisma.$executeRaw`
  UPDATE "InboundEvent" SET "status" = 'FAILED', "lease" = NULL, "lastError" = 'The worker stopped while processing this event', "finishedAt" = ${NOW}, "nextAttemptAt" = NULL
  WHERE "nextAttemptAt" <= ${NOW} AND "attempts" >= ${MAX_ATTEMPTS}`;

export function startQueue(concurrency: number) {
  const id = randomUUID();
  const me = { host: `${os.hostname()} (${process.pid})`, processed: 0, failed: 0 };
  let stopped = false;
  let wake = () => {};
  const sleep = (ms: number) => new Promise<void>((ok) => { const t = setTimeout(ok, ms); wake = () => { clearTimeout(t); ok(); }; });

  const beat = async () => {
    try {
      await prisma.workerHeartbeat.upsert({ where: { id }, create: { id, ...me }, update: { ...me, lastSeenAt: new Date() } });
      await giveUpOnLost();
    } catch (e) { console.error('worker heartbeat', e instanceof Error ? e.message : e); }
  };
  void beat();
  const heart = setInterval(() => void beat(), 10_000);

  const loop = (async () => {
    while (!stopped) {
      let n = 0;
      try {
        const r = await processDue(concurrency);
        n = r.length;
        me.processed += r.filter((x) => x === 'done').length;
        me.failed += r.filter((x) => x === 'failed').length;
      } catch (e) { console.error('webhook queue', e instanceof Error ? e.message : e); await sleep(2000); }
      if (!n && !stopped) await sleep(IDLE_MS);
    }
  })();

  /** Finishes what is in hand, then stops. */
  return async () => {
    stopped = true;
    clearInterval(heart);
    wake();
    await loop;
    await prisma.workerHeartbeat.deleteMany({ where: { id } }).catch(() => {});
  };
}
