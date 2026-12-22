import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { ADMIN_ROLE_KEY } from '@sscc/shared';
import { config } from '../config.ts';
import { hashPassword, verifyDummy, verifyPassword } from '../lib/crypto.ts';
import { AppError, badRequest } from '../lib/errors.ts';
import { parse, required } from '../lib/http.ts';
import { prisma, transaction } from '../lib/prisma.ts';
import { authenticate, clearSessionCookie, createSession, setSessionCookie } from '../middleware/auth.ts';
import { actorOf } from '../services/context.ts';
import { audit } from '../services/records.ts';
import { getSettings } from '../services/settings.ts';
import { signalSessions } from '../services/live.ts';

export const passwordField = z.string().min(10, 'Use at least 10 characters').max(200)
  .refine((v) => new Set(v.toLowerCase()).size >= 5, 'Use a less repetitive password');

const MAX_FAILURES = 8;
const LOCK_MS = 15 * 60_000;
const limiter = rateLimit({
  windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, skip: () => config.isTest,
  handler: () => { throw new AppError(429, 'RATE_LIMITED', 'Too many attempts. Wait 15 minutes and try again.'); },
});

export const authRouter = Router();

authRouter.post('/login', limiter, async (req, res) => {
  const { email, password } = parse(z.object({ email: z.string().trim().toLowerCase().max(254), password: z.string().max(200) }), req.body);
  const bad = new AppError(401, 'BAD_CREDENTIALS', 'The email or password is incorrect.');
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) { await verifyDummy(password); throw bad; }
  // A locked account gives the same answer as a wrong password, so it reveals nothing.
  if (user.lockedUntil && user.lockedUntil > new Date()) { await verifyDummy(password); throw bad; }
  const actor = { type: 'USER' as const, id: user.id, name: user.name, ip: req.ip };
  if (!(await verifyPassword(password, user.passwordHash))) {
    const { failedLogins } = await prisma.user.update({ where: { id: user.id }, data: { failedLogins: { increment: 1 } }, select: { failedLogins: true } });
    if (failedLogins >= MAX_FAILURES) await prisma.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MS) } });
    await audit(prisma, actor, 'auth.login_failed', 'User', { id: user.id, name: user.name });
    throw bad;
  }
  if (!user.isActive) throw new AppError(403, 'DEACTIVATED', 'This account has been deactivated. Contact an administrator.');
  const token = await transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() } });
    await tx.session.deleteMany({ where: { userId: user.id, expiresAt: { lt: new Date() } } });
    await audit(tx, actor, 'auth.login', 'User', { id: user.id, name: user.name });
    return createSession(tx, req, user.id);
  });
  setSessionCookie(res, token);
  res.json({ ok: true });
});

authRouter.post('/logout', authenticate, async (req, res) => {
  await transaction(async (tx) => {
    await tx.session.deleteMany({ where: { id: req.auth.sessionId } });
    await signalSessions(tx, [req.auth.userId]);
    await audit(tx, actorOf(req.auth), 'auth.logout', 'User', { id: req.auth.userId, name: req.auth.name });
  });
  clearSessionCookie(res);
  res.json({ ok: true });
});

authRouter.get('/me', authenticate, async (req, res) => {
  const a = req.auth;
  res.json({ id: a.userId, name: a.name, email: a.email, role: a.roleName, roleType: a.roleType, isAdmin: a.roleKey === ADMIN_ROLE_KEY, mustChangePassword: a.mustChangePassword, permissions: [...a.permissions], settings: await getSettings() });
});

authRouter.patch('/me', authenticate, async (req, res) => {
  const { name } = parse(z.object({ name: required(120, 'Name') }), req.body);
  await transaction(async (tx) => {
    await tx.user.update({ where: { id: req.auth.userId }, data: { name } });
    await audit(tx, actorOf(req.auth), 'user.update_self', 'User', { id: req.auth.userId, name });
  });
  res.json({ ok: true });
});

authRouter.post('/change-password', limiter, authenticate, async (req, res) => {
  const body = parse(z.object({ currentPassword: z.string().max(200), newPassword: passwordField }), req.body);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: req.auth.userId } });
  if (!(await verifyPassword(body.currentPassword, user.passwordHash))) throw badRequest('Your current password is incorrect.');
  if (body.currentPassword === body.newPassword) throw badRequest('Choose a password different from the current one.');
  const passwordHash = await hashPassword(body.newPassword);
  // Every other device is signed out, and this one gets a fresh session.
  const token = await transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { passwordHash, mustChangePassword: false } });
    await tx.session.deleteMany({ where: { userId: user.id } });
    await signalSessions(tx, [user.id]);
    await audit(tx, actorOf(req.auth), 'auth.password_changed', 'User', { id: user.id, name: user.name });
    return createSession(tx, req, user.id);
  });
  setSessionCookie(res, token);
  res.json({ ok: true });
});
