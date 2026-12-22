// Which payment provider runs, and whether its settings are safe to run with. Payment is turned off, with the reasons,
// rather than run with a setup that could take real money by mistake or not record it:
// - the mock never runs in live mode, and never in production unless PAYMENT_ALLOW_MOCK_IN_PRODUCTION=true;
// - Razorpay needs its key pair, of the same kind (rzp_test_ / rzp_live_) as PAYMENT_MODE;
// - live mode also needs the webhook secret, so a customer who closes the page is still recorded.
import { config } from '../../config.ts';
import type { PaymentMode, ProviderName } from './types.ts';

export interface PaymentSetup {
  provider: ProviderName | 'none';
  mode: PaymentMode;
  /** Payment can be offered. */
  ready: boolean;
  /** Why it cannot (empty when ready or turned off on purpose). */
  problems: string[];
  /** Works, but worth fixing. */
  warnings: string[];
}

type Raw = typeof config.payments;

/** Pure, for tests: the same checks on any settings. */
export function checkSetup(s: Raw, isProd: boolean): PaymentSetup {
  const problems: string[] = [], warnings: string[] = [];
  const r = s.razorpay;
  if (s.provider === 'mock') {
    if (s.mode === 'live') problems.push('Mock payments only run in test mode. Set PAYMENT_MODE=test, or choose PAYMENT_PROVIDER=razorpay for live payments.');
    if (isProd && !s.allowMockInProduction) problems.push('Mock payments are off in production. Choose a real provider, or set PAYMENT_ALLOW_MOCK_IN_PRODUCTION=true on a private test deployment only.');
    if (isProd && s.allowMockInProduction) warnings.push('Mock payments are on in production: customers can "pay" without money changing hands. Use this only on a private test deployment.');
  } else if (s.provider === 'razorpay') {
    if (!r.keyId) problems.push('RAZORPAY_KEY_ID is not set.');
    if (!r.keySecret) problems.push('RAZORPAY_KEY_SECRET is not set.');
    const kind = r.keyId?.startsWith('rzp_live_') ? 'live' : r.keyId?.startsWith('rzp_test_') ? 'test' : null;
    if (kind && kind !== s.mode) problems.push(`RAZORPAY_KEY_ID is a ${kind} key but PAYMENT_MODE is ${s.mode}. Use the ${s.mode} key pair from the Razorpay dashboard.`);
    if (!r.webhookSecret) {
      if (s.mode === 'live') problems.push('Live mode needs RAZORPAY_WEBHOOK_SECRET and the Razorpay webhook set up (see docs/PAYMENTS.md), so payments are recorded even when the customer closes the page.');
      else warnings.push('RAZORPAY_WEBHOOK_SECRET is not set: Razorpay webhooks are refused, so payments are only confirmed when the customer returns from checkout.');
    }
    if (s.mode === 'live' && !isProd) warnings.push('Live mode outside production: real money will be taken.');
  } else if (s.mode === 'live') {
    warnings.push('PAYMENT_MODE=live has no effect while PAYMENT_PROVIDER=none.');
  }
  return { provider: s.provider, mode: s.mode, ready: s.provider !== 'none' && !problems.length, problems, warnings };
}

export const paymentSetup = () => checkSetup(config.payments, config.isProd);

/** Logged once at start-up, so a broken setup is seen before a customer meets it. */
export function logPaymentSetup() {
  const s = paymentSetup();
  if (s.provider === 'none') return;
  if (s.ready) console.log(`[payments] ${s.provider} (${s.mode} mode)`);
  for (const p of s.problems) console.error(`[payments] Payment is OFF: ${p}`);
  for (const w of s.warnings) console.warn(`[payments] ${w}`);
}
