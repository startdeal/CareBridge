import { prisma } from '../lib/prisma.ts';

/**
 * Takes one request from the installation's allowance, which refills steadily and holds at most one minute's worth.
 * Kept in the database in a single atomic statement, so the limit is the same however many API servers there are.
 */
export async function withinRate(installationId: string, perMinute: number) {
  const step = 60 / perMinute;
  const rows = await prisma.$queryRaw<unknown[]>`
    INSERT INTO "WebhookRate" AS r ("installationId", "fullAt") VALUES (${installationId}, extract(epoch FROM clock_timestamp())::float8 + ${step}::float8)
    ON CONFLICT ("installationId") DO UPDATE SET "fullAt" = greatest(r."fullAt", extract(epoch FROM clock_timestamp())::float8) + ${step}::float8
    WHERE greatest(r."fullAt", extract(epoch FROM clock_timestamp())::float8) + ${step}::float8 - extract(epoch FROM clock_timestamp())::float8 <= 60.001
    RETURNING 1 AS "ok"`;
  return rows.length > 0;
}
export const retryAfterSeconds = (perMinute: number) => Math.max(1, Math.ceil(60 / perMinute));
