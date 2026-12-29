// POST /api/webhooks/socialsell: one address for every company. See docs/WEBHOOK.md.
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { config, PAYMENT_METHODS } from '../config.ts';
import { safeEqual, sha256 } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { toAppError } from '../middleware/errors.ts';
import { authenticate, readHeaders, Unauthenticated } from './credentials.ts';
import { MAX_BODY_BYTES, parseEvent } from './events.ts';
import { receiveCustomerFile, removeCustomerFile } from './handlers.ts';
import { UPLOAD } from '@sscc/shared';
import { balanceForInstallation, handleProviderWebhook, mockCheckoutForInstallation, orderForInstallation, statusForInstallation, verifyFromInstallation, type PaymentRef } from '../services/payments.ts';
import { combinedOrder, combinedStatus, mockCheckoutCombined, verifyCombined, type GroupRef } from '../services/payment-groups.ts';
import { PROVIDER_NAMES } from '../services/payment-providers/index.ts';
import { enqueue } from './queue.ts';
import { retryAfterSeconds, withinRate } from './rate.ts';
import { monitor, record } from './stats.ts';

export const webhooksRouter = Router();

/** Counts every request, including ones refused before reaching the handler. */
function measure(_req: Request, res: Response, next: NextFunction) {
  const from = performance.now();
  res.locals.installationId = '';
  res.on('close', () => record(res.locals.installationId as string, (res.locals.outcome as string | undefined) ?? 'aborted', performance.now() - from));
  next();
}

const readBody = express.raw({ type: 'application/json', limit: MAX_BODY_BYTES, inflate: false });

webhooksRouter.post('/socialsell', measure, (req, res, next) => {
  res.locals.auth = readHeaders(req);
  next();
}, readBody, async (req, res) => {
  if (!Buffer.isBuffer(req.body)) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON with Content-Type: application/json.');
  try {
    const caller = await authenticate(res.locals.auth as ReturnType<typeof readHeaders>, req.body, (id) => { res.locals.installationId = id; });
    if (!(await withinRate(caller.installationId, caller.ratePerMinute))) {
      res.set('Retry-After', String(retryAfterSeconds(caller.ratePerMinute)));
      throw new AppError(429, 'RATE_LIMITED', `This installation may send ${caller.ratePerMinute} requests a minute. Wait, then retry.`);
    }
    const event = parseEvent(req.body);
    const result = await enqueue(caller.installationId, event); // committed from here on
    res.locals.outcome = result;
    res.status(202).json({ status: 'accepted', eventId: event.eventId, duplicate: result === 'duplicate' });
  } catch (e) {
    if (e instanceof AppError || e instanceof ZodError) throw e;
    console.error('webhook', e);
    res.set('Retry-After', '5');
    throw new AppError(503, 'UNAVAILABLE', 'The event could not be stored. Send it again shortly.');
  }
});

/**
 * Paying an accepted proposal or a ticket fee (docs/PAYMENTS.md). SocialSell's server calls these with the same
 * installation key and signature as events, and gets an answer straight away: the order to open the provider's
 * checkout with, the verified outcome, the current status, and (mock payments only) the simulated checkout. Each
 * names exactly one proposal (proposalId) or fee (feeId), or, with "combined": true, everything a ticket's customer
 * can pay now (ticketId and requesterId). "balance" says what that is, and why when it is nothing. All are safe to repeat.
 */
const ref = { proposalId: z.uuid().optional(), feeId: z.uuid().optional(), requesterId: z.string().min(1).max(200).optional(), ticketId: z.string().min(1).max(200).optional() };
const payable = { ...ref, combined: z.literal(true).optional() };
type Payable = PaymentRef & { combined?: true };
const oneOf = (d: Payable) => (d.combined ? !d.proposalId && !d.feeId && !!d.ticketId && !!d.requesterId : !!d.proposalId !== !!d.feeId);
const named = { message: 'Name either proposalId or feeId, or combined with ticketId and requesterId.', path: ['proposalId'] };
/** The combined call, or the one for a single proposal or fee. */
const either = <D extends Payable, R>(one: (i: string, d: Omit<D, 'combined'>) => Promise<R>, all: (i: string, d: Omit<D, 'combined' | 'proposalId' | 'feeId'> & GroupRef) => Promise<unknown>) =>
  (i: string, { combined, ...d }: D): Promise<unknown> => (combined ? all(i, d as unknown as Omit<D, 'combined' | 'proposalId' | 'feeId'> & GroupRef) : one(i, d));
const providerId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const paymentCalls = {
  order: { schema: z.strictObject(payable).refine(oneOf, named), run: either<Payable, unknown>(orderForInstallation, combinedOrder) },
  status: { schema: z.strictObject(payable).refine(oneOf, named), run: either<Payable, unknown>(statusForInstallation, combinedStatus) },
  balance: {
    schema: z.strictObject(ref).refine((d) => (d.proposalId || d.feeId ? !d.proposalId !== !d.feeId : !!d.ticketId), { message: 'Name ticketId, proposalId or feeId.', path: ['ticketId'] }),
    run: (installationId: string, d: PaymentRef) => balanceForInstallation(installationId, d),
  },
  verify: {
    schema: z.strictObject({ ...payable, orderId: providerId, providerPaymentId: providerId, signature: z.string().regex(/^[a-f0-9]{64}$/) }).refine(oneOf, named),
    run: either<Payable & { orderId: string; providerPaymentId: string; signature: string }, unknown>(verifyFromInstallation, verifyCombined),
  },
  'mock-checkout': {
    schema: z.strictObject({ ...payable, orderId: providerId, outcome: z.enum(['success', 'failure']), method: z.enum(PAYMENT_METHODS).optional(), bank: z.string().regex(/^[A-Z0-9_]{2,20}$/).optional() }).refine(oneOf, named),
    run: either<Payable & { orderId: string; outcome: 'success' | 'failure'; method?: string; bank?: string }, unknown>(mockCheckoutForInstallation, (i, d) => mockCheckoutCombined(i, d, config.payments.methods)),
  },
} as const;
for (const [name, call] of Object.entries(paymentCalls)) {
  webhooksRouter.post(`/socialsell/payments/${name}`, measure, (req, res, next) => {
    res.locals.auth = readHeaders(req);
    next();
  }, readBody, async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON with Content-Type: application/json.');
    const caller = await authenticate(res.locals.auth as ReturnType<typeof readHeaders>, req.body, (id) => { res.locals.installationId = id; });
    if (!(await withinRate(caller.installationId, caller.ratePerMinute))) {
      res.set('Retry-After', String(retryAfterSeconds(caller.ratePerMinute)));
      throw new AppError(429, 'RATE_LIMITED', `This installation may send ${caller.ratePerMinute} requests a minute. Wait, then retry.`);
    }
    let body: unknown;
    try { body = JSON.parse(req.body.toString('utf8')); } catch { throw new AppError(400, 'BAD_REQUEST', 'The body is not valid JSON.'); }
    const d = call.schema.parse(body);
    res.locals.outcome = `payment_${name}`;
    res.json(await (call.run as (i: string, x: typeof d) => Promise<unknown>)(caller.installationId, d));
  });
}

/**
 * A file the customer attached in SocialSell (docs/WEBHOOK.md, section 11): JSON with the file as base64, signed like
 * every other call. 201 when stored, 200 when the same file was already there, 404 TICKET_NOT_FOUND while the ticket
 * has not arrived yet (retry), 422 UPLOAD when the file is refused (do not retry).
 */
const BASE64_MAX = Math.ceil(UPLOAD.maxBytes / 3) * 4;
const fileSchema = z.strictObject({
  ticketId: z.string().min(1).max(200),
  requesterId: z.string().min(1).max(200),
  attachment: z.strictObject({
    id: z.string().min(1).max(200), fileName: z.string().min(1).max(255), contentType: z.string().min(1).max(120),
    size: z.number().int().positive().max(UPLOAD.maxBytes), sha256: z.string().regex(/^[a-fA-F0-9]{64}$/), content: z.string().min(1).max(BASE64_MAX),
  }),
});
webhooksRouter.post('/socialsell/attachments', measure, (req, res, next) => {
  res.locals.auth = readHeaders(req);
  next();
}, express.raw({ type: 'application/json', limit: BASE64_MAX + 64 * 1024, inflate: false }), async (req, res) => {
  if (!Buffer.isBuffer(req.body)) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON with Content-Type: application/json.');
  const caller = await authenticate(res.locals.auth as ReturnType<typeof readHeaders>, req.body, (id) => { res.locals.installationId = id; });
  if (!(await withinRate(caller.installationId, caller.ratePerMinute))) {
    res.set('Retry-After', String(retryAfterSeconds(caller.ratePerMinute)));
    throw new AppError(429, 'RATE_LIMITED', `This installation may send ${caller.ratePerMinute} requests a minute. Wait, then retry.`);
  }
  let body: unknown;
  try { body = JSON.parse(req.body.toString('utf8')); } catch { throw new AppError(400, 'BAD_REQUEST', 'The body is not valid JSON.'); }
  const r = await receiveCustomerFile(caller.installationId, fileSchema.parse(body));
  res.locals.outcome = `file_${r.status}`;
  res.status(r.status === 'stored' ? 201 : 200).json(r);
});

const removedFileSchema = z.strictObject({
  ticketId: z.string().min(1).max(200),
  requesterId: z.string().min(1).max(200),
  attachment: z.strictObject({
    id: z.string().min(1).max(200), careBridgeId: z.string().uuid().optional(), sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  }),
});
/** A file the customer removed in SocialSell, signed like the files themselves (docs/WEBHOOK.md, section 11). */
webhooksRouter.post('/socialsell/attachments/remove', measure, (req, res, next) => {
  res.locals.auth = readHeaders(req);
  next();
}, express.raw({ type: 'application/json', limit: '16kb', inflate: false }), async (req, res) => {
  if (!Buffer.isBuffer(req.body)) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON with Content-Type: application/json.');
  const caller = await authenticate(res.locals.auth as ReturnType<typeof readHeaders>, req.body, (id) => { res.locals.installationId = id; });
  if (!(await withinRate(caller.installationId, caller.ratePerMinute))) {
    res.set('Retry-After', String(retryAfterSeconds(caller.ratePerMinute)));
    throw new AppError(429, 'RATE_LIMITED', `This installation may send ${caller.ratePerMinute} requests a minute. Wait, then retry.`);
  }
  let body: unknown;
  try { body = JSON.parse(req.body.toString('utf8')); } catch { throw new AppError(400, 'BAD_REQUEST', 'The body is not valid JSON.'); }
  const r = await removeCustomerFile(caller.installationId, removedFileSchema.parse(body));
  res.locals.outcome = `file_${r.status}`;
  res.json(r);
});

/**
 * Payment providers' webhooks: /payments/<provider>, and /razorpay (the address Razorpay is set up with). The provider
 * checks the signature; each event ID is applied once. Anything other than a 2xx makes the provider try again.
 */
const providerHook = (name: string) => [express.raw({ type: '*/*', limit: '256kb', inflate: true }), async (req: Request, res: Response) => {
  if (!Buffer.isBuffer(req.body)) throw new AppError(400, 'BAD_REQUEST', 'Empty body.');
  const outcome = await handleProviderWebhook(name, req.body, (h) => req.get(h));
  res.json({ status: 'ok', outcome });
}] as const;
webhooksRouter.post('/razorpay', ...providerHook('razorpay'));
for (const name of PROVIDER_NAMES) webhooksRouter.post(`/payments/${name}`, ...providerHook(name));

/** Figures for an external monitor. Off unless METRICS_TOKEN is set. */
webhooksRouter.get('/metrics', async (req, res) => {
  const given = /^Bearer (\S+)$/.exec(req.get('authorization') ?? '')?.[1] ?? '';
  if (!config.metricsToken || !safeEqual(sha256(given), sha256(config.metricsToken))) throw new AppError(401, 'INVALID_CREDENTIALS', 'The metrics token is missing or invalid.');
  res.json(await monitor());
});

webhooksRouter.use((_req: Request) => { throw new AppError(404, 'NOT_FOUND', 'Unknown endpoint.'); });
webhooksRouter.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  res.locals.outcome = err instanceof Unauthenticated ? err.reason : toAppError(err).code.toLowerCase();
  next(err);
});
