// Request figures. Counted in memory and added to the database every few seconds, so counting never slows a request.
// A crash can lose the last few seconds of figures, never an event.
import { prisma } from '../lib/prisma.ts';

/**
 * Requests that were served: events, payment calls and customers' files. Everything else is an error code, so refused.
 * By exact name: some error codes also start with "payment_".
 */
export const SERVED = ['accepted', 'duplicate', 'payment_order', 'payment_status', 'payment_verify', 'payment_mock-checkout', 'file_stored', 'file_duplicate'];

interface Bucket { minute: string; installationId: string; outcome: string; count: number; totalMs: number; maxMs: number }
let buckets = new Map<string, Bucket>();

export function record(installationId: string, outcome: string, ms: number) {
  const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString().slice(0, 19);
  const key = `${minute} ${installationId} ${outcome}`;
  const b = buckets.get(key) ?? { minute, installationId, outcome, count: 0, totalMs: 0, maxMs: 0 };
  b.count += 1; b.totalMs += ms; b.maxMs = Math.max(b.maxMs, ms);
  buckets.set(key, b);
}

export async function flushStats() {
  if (!buckets.size) return;
  // Sorted, so two servers writing at once take row locks in the same order.
  const rows = [...buckets.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
  buckets = new Map();
  await prisma.$executeRaw`
    INSERT INTO "WebhookStat" AS s ("minute", "installationId", "outcome", "count", "totalMs", "maxMs")
    SELECT x."minute", x."installationId", x."outcome", x."count", x."totalMs", x."maxMs"
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x("minute" timestamp, "installationId" text, "outcome" text, "count" int, "totalMs" float8, "maxMs" float8)
    ON CONFLICT ("minute", "installationId", "outcome") DO UPDATE
    SET "count" = s."count" + EXCLUDED."count", "totalMs" = s."totalMs" + EXCLUDED."totalMs", "maxMs" = greatest(s."maxMs", EXCLUDED."maxMs")`;
}

export function startStats() {
  const save = () => flushStats().catch((e: unknown) => console.error('webhook stats', e));
  const t = setInterval(() => void save(), 5000);
  return async () => { clearInterval(t); await save(); };
}

/** Everything the monitoring screen and the metrics endpoint show. */
export async function monitor() {
  const [requests, outcomes, queue, speed, workers, byInstallation] = await Promise.all([
    prisma.$queryRaw<{ hours: number; accepted: number; rejected: number; avgMs: number | null; maxMs: number | null }[]>`
      SELECT w.h AS "hours", coalesce(sum(s."count") FILTER (WHERE s."outcome" = ANY(${SERVED})), 0)::int AS "accepted",
        coalesce(sum(s."count") FILTER (WHERE s."outcome" <> ALL(${SERVED})), 0)::int AS "rejected",
        (sum(s."totalMs") / nullif(sum(s."count"), 0))::float8 AS "avgMs", max(s."maxMs")::float8 AS "maxMs"
      FROM (VALUES (1), (24)) AS w(h) LEFT JOIN "WebhookStat" s ON s."minute" > (now() AT TIME ZONE 'UTC') - make_interval(hours => w.h) GROUP BY w.h ORDER BY w.h`,
    prisma.$queryRaw<{ outcome: string; count: number }[]>`
      SELECT "outcome", sum("count")::int AS "count" FROM "WebhookStat" WHERE "minute" > (now() AT TIME ZONE 'UTC') - interval '24 hours' GROUP BY 1 ORDER BY 2 DESC`,
    prisma.$queryRaw<{ waiting: number; retrying: number; processing: number; failed: number; oldestSeconds: number | null }[]>`
      SELECT (count(*) FILTER (WHERE "status" = 'PENDING'))::int AS "waiting", (count(*) FILTER (WHERE "status" = 'PENDING' AND "attempts" > 0))::int AS "retrying",
        (count(*) FILTER (WHERE "status" = 'PROCESSING'))::int AS "processing", (count(*) FILTER (WHERE "status" = 'FAILED'))::int AS "failed",
        extract(epoch FROM (now() AT TIME ZONE 'UTC') - min("receivedAt") FILTER (WHERE "status" IN ('PENDING','PROCESSING')))::float8 AS "oldestSeconds"
      FROM "InboundEvent" WHERE "status" IN ('PENDING','PROCESSING','FAILED')`,
    prisma.$queryRaw<{ done: number; avgMs: number | null; p95Ms: number | null; waitAvgMs: number | null; waitP95Ms: number | null }[]>`
      SELECT count(*)::int AS "done", avg(p)::float8 AS "avgMs", percentile_cont(0.95) WITHIN GROUP (ORDER BY p)::float8 AS "p95Ms", avg(w)::float8 AS "waitAvgMs", percentile_cont(0.95) WITHIN GROUP (ORDER BY w)::float8 AS "waitP95Ms"
      FROM (SELECT extract(epoch FROM "finishedAt" - "startedAt") * 1000 AS p, extract(epoch FROM "startedAt" - "receivedAt") * 1000 AS w
        FROM "InboundEvent" WHERE "status" = 'DONE' AND "finishedAt" > (now() AT TIME ZONE 'UTC') - interval '1 hour') t`,
    prisma.workerHeartbeat.findMany({ where: { lastSeenAt: { gt: new Date(Date.now() - 45_000) } }, orderBy: { startedAt: 'asc' } }),
    prisma.$queryRaw<{ installationId: string; accepted: number; rejected: number }[]>`
      SELECT "installationId", coalesce(sum("count") FILTER (WHERE "outcome" = ANY(${SERVED})), 0)::int AS "accepted",
        coalesce(sum("count") FILTER (WHERE "outcome" <> ALL(${SERVED})), 0)::int AS "rejected"
      FROM "WebhookStat" WHERE "minute" > (now() AT TIME ZONE 'UTC') - interval '24 hours' GROUP BY 1`,
  ]);
  return { lastHour: requests[0]!, lastDay: requests[1]!, outcomes: outcomes.map((o) => ({ ...o, refused: !SERVED.includes(o.outcome) })), queue: queue[0]!, processing: speed[0]!, workers, byInstallation };
}
