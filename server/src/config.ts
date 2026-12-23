import 'dotenv/config';
import path from 'node:path';
import { z } from 'zod';

/** Payment methods checkout can offer: UPI (QR and apps), cards, net banking, wallets. */
export const PAYMENT_METHODS = ['upi', 'card', 'netbanking', 'wallet'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** An empty line such as "RAZORPAY_KEY_ID=" in .env means "not set". */
const blank = <T extends z.ZodType>(t: T) => z.preprocess((v) => (typeof v === 'string' && !v.trim() ? undefined : v), t.optional());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4100),
  HOST: z.string().optional(),
  APP_ORIGIN: z.url().default('http://localhost:5180'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'ENCRYPTION_KEY must be 32 bytes, base64 encoded'),
  UPLOAD_DIR: z.string().default('../uploads'),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  ALLOW_PRIVATE_WEBHOOKS: z.enum(['true', 'false']).optional(),
  RUN_WORKER: z.enum(['true', 'false']).default('true'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  DB_POOL_MAX: z.coerce.number().int().min(2).max(200).default(20),
  METRICS_TOKEN: z.string().min(20, 'METRICS_TOKEN must be at least 20 characters').optional(),
  // Payments for accepted proposals (docs/PAYMENTS.md). Which provider, and test or live. Checked in
  // services/payment-providers/setup.ts: a setup that is not safe turns payment off with a clear reason.
  PAYMENT_PROVIDER: blank(z.enum(['none', 'mock', 'razorpay'], 'PAYMENT_PROVIDER must be none, mock or razorpay')),
  PAYMENT_MODE: blank(z.enum(['test', 'live'], 'PAYMENT_MODE must be test or live')),
  PAYMENT_ALLOW_MOCK_IN_PRODUCTION: blank(z.enum(['true', 'false'])),
  // The payment methods offered in checkout, in this order (Razorpay shows only those the account is approved for).
  PAYMENT_METHODS: z.string().default('upi,card,netbanking').transform((v, ctx) => {
    const list = [...new Set(v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean))];
    const bad = list.filter((x) => !(PAYMENT_METHODS as readonly string[]).includes(x));
    if (bad.length || !list.length) ctx.addIssue({ code: 'custom', message: `PAYMENT_METHODS must list some of ${PAYMENT_METHODS.join(', ')} (got "${v}")` });
    return list as PaymentMethod[];
  }),
  // Razorpay. Server-side only; never sent to a browser except the public key ID.
  RAZORPAY_KEY_ID: blank(z.string().trim().regex(/^rzp_(test|live)_[A-Za-z0-9]+$/, 'RAZORPAY_KEY_ID must look like rzp_test_... or rzp_live_...')),
  RAZORPAY_KEY_SECRET: blank(z.string().trim().min(8, 'RAZORPAY_KEY_SECRET looks too short')),
  RAZORPAY_WEBHOOK_SECRET: blank(z.string().trim().min(8, 'RAZORPAY_WEBHOOK_SECRET looks too short')),
  RAZORPAY_API_URL: z.url().default('https://api.razorpay.com'),
  // The map Admin uses to set the office location (docs/API.md, attendance section). The browser loads the map images straight from
  // this provider, so follow its usage policy; "none" turns the images off (coordinates can still be typed in).
  MAP_TILE_URL: z.string().trim().default('https://tile.openstreetmap.org/{z}/{x}/{y}.png').refine((v) => v === 'none' || tileOrigin(v) !== null, 'MAP_TILE_URL must be an https address containing {z}, {x} and {y} (with no placeholder in the host name), or none'),
  MAP_ATTRIBUTION: z.string().trim().min(1).max(200).default('© OpenStreetMap contributors'),
  MAP_ATTRIBUTION_URL: z.url({ protocol: /^https$/ }).default('https://www.openstreetmap.org/copyright'),
  MAP_LINK_URL: z.string().trim().default('https://www.openstreetmap.org/?mlat={lat}&mlon={lon}#map=17/{lat}/{lon}').refine((v) => v === 'none' || (v.startsWith('https://') && v.includes('{lat}') && v.includes('{lon}')), 'MAP_LINK_URL must be an https address containing {lat} and {lon}, or none'),
  MAP_MAX_ZOOM: z.coerce.number().int().min(1).max(22).default(19),
});

/** Where map images come from, for the Content Security Policy: null unless the address is a usable https template. */
function tileOrigin(v: string) {
  if (!['{z}', '{x}', '{y}'].every((p) => v.includes(p))) return null;
  try { const u = new URL(v.replace(/\{[a-z]+\}/g, '0')); return u.protocol === 'https:' && !v.slice(0, v.indexOf(u.host) + u.host.length).includes('{') ? u.origin : null; } catch { return null; }
}

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid configuration (see server/.env.example):');
  for (const i of parsed.error.issues) console.error(`  ${i.path.join('.')}: ${i.message}`);
  process.exit(1);
}
const env = parsed.data;
// Settings that would quietly run a public server with development behaviour (simulated payments, private webhook
// addresses allowed) or block every browser change: refused at start, with the fix named.
{
  const stop = (m: string) => { console.error(`Invalid configuration (see server/.env.example): ${m}`); process.exit(1); };
  if (!process.env.NODE_ENV?.trim() && env.APP_ORIGIN.startsWith('https://')) stop('NODE_ENV is not set, but APP_ORIGIN is an https address. Set NODE_ENV=production for a public server (or NODE_ENV=development to keep development behaviour).');
  if (env.NODE_ENV === 'production' && !process.env.APP_ORIGIN?.trim()) stop('APP_ORIGIN is required in production: the address people open CareBridge at, such as https://support.example.com.');
}

export const config = {
  env: env.NODE_ENV,
  isProd: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  port: env.PORT,
  /** Development stays on this machine; production accepts connections from the reverse proxy. */
  host: env.HOST ?? (env.NODE_ENV === 'production' ? '0.0.0.0' : 'localhost'),
  appOrigin: new URL(env.APP_ORIGIN).origin,
  secureCookies: env.APP_ORIGIN.startsWith('https://'),
  databaseUrl: env.DATABASE_URL,
  encryptionKey: Buffer.from(env.ENCRYPTION_KEY, 'base64'),
  uploadDir: path.resolve(env.UPLOAD_DIR),
  trustProxy: env.TRUST_PROXY,
  allowPrivateWebhooks: env.ALLOW_PRIVATE_WEBHOOKS ? env.ALLOW_PRIVATE_WEBHOOKS === 'true' : env.NODE_ENV !== 'production',
  /** Whether the API process also runs the background work. Turn off when workers run on their own. */
  runWorker: env.RUN_WORKER === 'true',
  workerConcurrency: env.WORKER_CONCURRENCY,
  dbPoolMax: env.DB_POOL_MAX,
  metricsToken: env.METRICS_TOKEN,
  /** Raw payment settings. Read them through paymentSetup(), which validates them. */
  payments: {
    methods: env.PAYMENT_METHODS,
    // Unset: Razorpay if its keys are there (as before), otherwise the mock outside production and nothing in it.
    provider: env.PAYMENT_PROVIDER ?? (env.RAZORPAY_KEY_ID || env.RAZORPAY_KEY_SECRET ? 'razorpay' : env.NODE_ENV === 'production' ? 'none' : 'mock'),
    mode: env.PAYMENT_MODE ?? 'test',
    allowMockInProduction: env.PAYMENT_ALLOW_MOCK_IN_PRODUCTION === 'true',
    razorpay: {
      keyId: env.RAZORPAY_KEY_ID ?? null,
      keySecret: env.RAZORPAY_KEY_SECRET ?? null,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET ?? null,
      apiUrl: env.RAZORPAY_API_URL.replace(/\/+$/, ''),
    },
  } as { methods: PaymentMethod[]; provider: 'none' | 'mock' | 'razorpay'; mode: 'test' | 'live'; allowMockInProduction: boolean; razorpay: { keyId: string | null; keySecret: string | null; webhookSecret: string | null; apiUrl: string } },
  /** The map provider, sent to the browser as it is (none of it is secret). */
  map: {
    tileUrl: env.MAP_TILE_URL === 'none' ? null : env.MAP_TILE_URL,
    tileOrigin: env.MAP_TILE_URL === 'none' ? null : tileOrigin(env.MAP_TILE_URL),
    attribution: env.MAP_ATTRIBUTION,
    attributionUrl: env.MAP_ATTRIBUTION_URL,
    linkUrl: env.MAP_LINK_URL === 'none' ? null : env.MAP_LINK_URL,
    maxZoom: env.MAP_MAX_ZOOM,
  },
  session: { idleMs: 12 * 3600_000, absoluteMs: 7 * 24 * 3600_000 },
};

if (config.isProd && !config.secureCookies) console.warn('WARNING: APP_ORIGIN is not https, so session cookies are not marked Secure.');
if (config.isProd && !config.trustProxy) console.warn('WARNING: TRUST_PROXY is 0. Behind a reverse proxy, set it to the number of proxies, or sign-in limits and audit IP addresses apply to the proxy instead of each person.');
