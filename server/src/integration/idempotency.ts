import type { Request, Response } from 'express';
import { sha256 } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { isUniqueViolation, prisma, type Prisma } from '../lib/prisma.ts';

export interface Result { status: number; body: unknown }
const STUCK_MS = 60_000;

/**
 * Runs `fn` at most once per (API key, idempotency key). A repeat of the same request gets the stored
 * response; the same key with a different request is refused. A failed request can be retried.
 */
export async function idempotent(req: Request, res: Response, key: string | undefined, fn: () => Promise<Result>) {
  if (!key) { const r = await fn(); return void res.status(r.status).json(r.body); }
  if (key.length > 200) throw new AppError(400, 'BAD_REQUEST', 'Idempotency-Key must be 200 characters or fewer.');
  const where = { apiKeyId_key: { apiKeyId: req.client.id, key } };
  const requestHash = sha256(`${req.method} ${req.baseUrl}${req.path}\n${req.rawBody ?? ''}`);
  // Clear a claim left behind by a process that died mid-request.
  await prisma.idempotencyRecord.deleteMany({ where: { apiKeyId: req.client.id, key, responseStatus: null, createdAt: { lt: new Date(Date.now() - STUCK_MS) } } });
  try {
    await prisma.idempotencyRecord.create({ data: { apiKeyId: req.client.id, key, requestHash } });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const seen = await prisma.idempotencyRecord.findUnique({ where });
    if (seen && seen.requestHash !== requestHash) throw new AppError(422, 'IDEMPOTENCY_MISMATCH', 'This idempotency key was already used for a different request.');
    if (!seen?.responseStatus) throw new AppError(409, 'IN_PROGRESS', 'The first request with this idempotency key is still being processed.');
    return void res.status(seen.responseStatus).set('Idempotent-Replayed', 'true').json(seen.responseBody);
  }
  try {
    const r = await fn();
    const body = JSON.parse(JSON.stringify(r.body)) as Prisma.InputJsonValue;
    await prisma.idempotencyRecord.update({ where, data: { responseStatus: r.status, responseBody: body } });
    res.status(r.status).json(body);
  } catch (e) {
    await prisma.idempotencyRecord.deleteMany({ where: { apiKeyId: req.client.id, key, responseStatus: null } });
    throw e;
  }
}
