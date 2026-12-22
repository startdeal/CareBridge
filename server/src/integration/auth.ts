import type { NextFunction, Request, Response } from 'express';
import type { ApiScope } from '@sscc/shared';
import { decrypt, safeEqual, sha256, sign } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { prisma } from '../lib/prisma.ts';

export interface ApiClient { id: string; name: string; scopes: Set<string> }
declare global { namespace Express { interface Request { client: ApiClient; rawBody?: Buffer } } }

const denied = () => new AppError(401, 'INVALID_API_KEY', 'The API key or signature is missing or invalid.');
const usable = (k: { revokedAt: Date | null; expiresAt: Date | null }) => !k.revokedAt && (!k.expiresAt || k.expiresAt > new Date());

async function accept(req: Request, k: { id: string; name: string; scopes: string[]; lastUsedAt: Date | null }) {
  req.client = { id: k.id, name: k.name, scopes: new Set(k.scopes) };
  if (!k.lastUsedAt || Date.now() - k.lastUsedAt.getTime() > 60_000) await prisma.apiKey.update({ where: { id: k.id }, data: { lastUsedAt: new Date() } });
}

/** Authorization: Bearer <api key> */
export async function bearer(req: Request, _res: Response, next: NextFunction) {
  const token = /^Bearer (\S+)$/i.exec(req.get('authorization') ?? '')?.[1];
  if (!token) throw denied();
  const k = await prisma.apiKey.findUnique({ where: { keyHash: sha256(token) } });
  if (!k || !usable(k)) throw denied();
  await accept(req, k);
  next();
}

/** Signed webhook: X-SSCC-Key (key prefix), X-SSCC-Timestamp (unix seconds), X-SSCC-Signature. */
export async function signed(req: Request, _res: Response, next: NextFunction) {
  const ts = req.get('x-sscc-timestamp') ?? '';
  const signature = req.get('x-sscc-signature') ?? '';
  if (!/^\d{10}$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300 || !req.rawBody) throw denied();
  const k = await prisma.apiKey.findUnique({ where: { prefix: req.get('x-sscc-key') ?? '' } });
  if (!k || !usable(k) || !safeEqual(sign(decrypt(k.signingSecretEnc), ts, req.rawBody), signature)) throw denied();
  await accept(req, k);
  next();
}

export function needScope(req: Request, s: ApiScope) {
  if (!req.client.scopes.has(s)) throw new AppError(403, 'MISSING_SCOPE', `This API key does not have the "${s}" scope.`);
}
export const scope = (s: ApiScope) => (req: Request, _res: Response, next: NextFunction) => { needScope(req, s); next(); };
