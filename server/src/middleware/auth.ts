import type { CookieOptions, NextFunction, Request, Response } from 'express';
import { ADMIN_ROLE_KEY, type Permission } from '@sscc/shared';
import { config } from '../config.ts';
import { randomToken, sha256 } from '../lib/crypto.ts';
import { AppError, forbidden, unauthorized } from '../lib/errors.ts';
import { prisma, type Tx } from '../lib/prisma.ts';
import { effectivePermissions } from '../services/roles.ts';

// Local addresses share cookies across ports, so the port keeps the real app and the demo signed in separately.
const COOKIE = config.secureCookies ? '__Host-sscc_session' : `sscc_session_${new URL(config.appOrigin).port || '80'}`;
const cookieOptions: CookieOptions = { httpOnly: true, secure: config.secureCookies, sameSite: 'lax', path: '/' };

function readToken(req: Request) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Creates the session row and returns the token to place in the cookie. */
export async function createSession(tx: Tx, req: Request, userId: string) {
  const token = randomToken();
  await tx.session.create({
    data: { id: sha256(token), userId, ip: req.ip, userAgent: req.get('user-agent')?.slice(0, 300), expiresAt: new Date(Date.now() + config.session.idleMs) },
  });
  return token;
}
export const setSessionCookie = (res: Response, token: string) => res.cookie(COOKIE, token, { ...cookieOptions, maxAge: config.session.absoluteMs });
export const clearSessionCookie = (res: Response) => res.clearCookie(COOKIE, cookieOptions);

/** Loads the session on every request, so deactivation and permission changes apply immediately. */
export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  const token = readToken(req);
  if (!token) throw unauthorized();
  const id = sha256(token);
  const s = await prisma.session.findUnique({ where: { id }, include: { user: { include: { role: { include: { permissions: true } } } } } });
  const now = Date.now();
  if (!s || s.expiresAt.getTime() < now || s.createdAt.getTime() + config.session.absoluteMs < now || !s.user.isActive) throw unauthorized('Your session has ended. Sign in again.');
  if (now - s.lastSeenAt.getTime() > 60_000) {
    await prisma.session.updateMany({ where: { id }, data: { lastSeenAt: new Date(now), expiresAt: new Date(now + config.session.idleMs) } });
  }
  const { user } = s;
  req.auth = {
    sessionId: id, userId: user.id, name: user.name, email: user.email, roleId: user.roleId, roleKey: user.role.key, roleName: user.role.name,
    roleType: user.role.key === ADMIN_ROLE_KEY ? 'GENERAL' : user.role.type,
    mustChangePassword: user.mustChangePassword, permissions: new Set(effectivePermissions(user.role)), ip: req.ip,
  };
  next();
}

export function requirePasswordChanged(req: Request, _res: Response, next: NextFunction) {
  if (req.auth.mustChangePassword) throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Choose a new password to continue.');
  next();
}

/** At least one of these. */
export const requireAnyPermission = (...perms: Permission[]) => (req: Request, _res: Response, next: NextFunction) => {
  if (!perms.some((p) => req.auth.permissions.has(p))) throw forbidden();
  next();
};
export const requirePermission = (...perms: Permission[]) => (req: Request, _res: Response, next: NextFunction) => {
  if (!perms.every((p) => req.auth.permissions.has(p))) throw forbidden();
  next();
};

/**
 * CSRF protection for cookie-authenticated routes: state-changing requests need a custom header,
 * which other sites cannot send without a CORS grant (none is given), and a matching Origin.
 */
export function csrf(req: Request, _res: Response, next: NextFunction) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.get('origin');
    if (req.get('x-sscc-request') !== '1' || (origin && origin !== config.appOrigin)) throw new AppError(403, 'CSRF', 'This request was blocked because it did not come from the Control Center.');
  }
  next();
}
