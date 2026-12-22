import type { Request } from 'express';
import { randomBytes } from 'node:crypto';
import { decrypt, encrypt, randomToken, safeEqual, sha256, sign } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { prisma, type Tx } from '../lib/prisma.ts';

export const TIMESTAMP_TOLERANCE_S = 300;

/** Creates a key and signing secret for an installation. The returned values cannot be read again later. */
export async function issueCredential(tx: Tx, installationId: string, createdById: string) {
  const keyId = `cb_${randomBytes(9).toString('hex')}`;
  const key = `${keyId}.${randomToken(32)}`;
  const signingSecret = `cbs_${randomToken(32)}`;
  await tx.installationCredential.create({ data: { installationId, createdById, keyId, keyHash: sha256(key), signingSecretEnc: encrypt(signingSecret) } });
  return { keyId, key, signingSecret };
}

export interface Caller { installationId: string; ratePerMinute: number }
interface Row { id: string; keyHash: string; signingSecretEnc: string; live: boolean; active: boolean; installationId: string; ratePerMinute: number }

/** One answer for every authentication problem; `reason` is only used for monitoring. */
export class Unauthenticated extends AppError {
  reason: string;
  constructor(reason: string) {
    super(401, 'INVALID_CREDENTIALS', 'The key, timestamp or signature is missing or invalid.');
    this.reason = reason;
  }
}

const KEY = /^Bearer ((cb_[0-9a-f]{18})\.[A-Za-z0-9_-]{43})$/;

/** Cheap checks that need neither the body nor the database. */
export function readHeaders(req: Request) {
  const m = KEY.exec(req.get('authorization') ?? '');
  if (!m) throw new Unauthenticated('invalid_key');
  const timestamp = req.get('x-carebridge-timestamp') ?? '';
  if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > TIMESTAMP_TOLERANCE_S) throw new Unauthenticated('stale_timestamp');
  const signature = req.get('x-carebridge-signature') ?? '';
  if (!signature) throw new Unauthenticated('bad_signature');
  return { key: m[1]!, keyId: m[2]!, timestamp, signature };
}

const touched = new Map<string, number>();
/** Records use at most once a minute per key and process, without delaying the request. */
function touch(id: string) {
  const now = Date.now();
  if (now - (touched.get(id) ?? 0) < 60_000) return;
  touched.set(id, now);
  prisma.installationCredential.update({ where: { id }, data: { lastUsedAt: new Date(now) } }).catch((e: unknown) => console.error('webhook key last used', e));
}

/**
 * Who is calling. The company is whatever the key belongs to; nothing in the request body can change it.
 * Read from the database every time, so revoking takes effect at once on every server.
 */
export async function authenticate(h: ReturnType<typeof readHeaders>, body: Buffer, seen: (installationId: string) => void): Promise<Caller> {
  const [c] = await prisma.$queryRaw<Row[]>`
    SELECT c."id", c."keyHash", c."signingSecretEnc", i."id" AS "installationId", i."ratePerMinute",
      (c."revokedAt" IS NULL AND (c."expiresAt" IS NULL OR c."expiresAt" > (now() AT TIME ZONE 'UTC'))) AS "live",
      (i."isActive" AND co."isActive") AS "active"
    FROM "InstallationCredential" c JOIN "Installation" i ON i."id" = c."installationId" JOIN "Company" co ON co."id" = i."companyId"
    WHERE c."keyId" = ${h.keyId}`;
  if (!c || !safeEqual(c.keyHash, sha256(h.key))) throw new Unauthenticated('invalid_key');
  seen(c.installationId); // the key is genuine, so problems from here on are counted for this installation
  if (!c.live) throw new Unauthenticated('revoked_key');
  if (!safeEqual(sign(decrypt(c.signingSecretEnc), h.timestamp, body), h.signature)) throw new Unauthenticated('bad_signature');
  if (!c.active) throw new AppError(403, 'INSTALLATION_DISABLED', 'This installation has been disabled in CareBridge.');
  touch(c.id);
  return { installationId: c.installationId, ratePerMinute: c.ratePerMinute };
}
