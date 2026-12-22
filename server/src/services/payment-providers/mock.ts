// The mock provider: a stand-in for a real payment service, for development and testing. It follows Razorpay's shape
// (orders, a checkout result signed with a key secret, signed webhooks), so the workflow runs exactly as it will
// with a real provider. Its secrets are derived from ENCRYPTION_KEY and never leave the server. No money moves.
//
// The simulated checkout (mockCheckout below) stands in for the customer paying in the provider's checkout: it is
// reached only through SocialSell's signed server-to-server call for the customer's own pending order, and what it
// returns is checked by confirmCheckout like any provider's result. Failures and refunds come as signed webhooks.
import { createHmac, randomBytes } from 'node:crypto';
import { config } from '../../config.ts';
import { safeEqual } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import type { CheckoutResult, PaymentProvider, ProviderPayment, WebhookEvent, WebhookNews } from './types.ts';

const secret = (purpose: string) => createHmac('sha256', config.encryptionKey).update(`carebridge-mock-payments:${purpose}`).digest('hex');
const hmac = (key: string, data: string | Buffer) => createHmac('sha256', key).update(data).digest('hex');
const id = (prefix: string) => `${prefix}Mock${randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, '')}`;

export const MOCK_PUBLIC_KEY = 'mock_test_public';

export function mockProvider(): PaymentProvider {
  return {
    name: 'mock', mode: 'test', label: 'Mock payments', publicKey: MOCK_PUBLIC_KEY,

    async createOrder(o) {
      return { id: id('order_'), amountMinor: o.amountMinor, currency: o.currency };
    },

    async confirmCheckout(r: CheckoutResult, order): Promise<ProviderPayment> {
      if (r.orderId !== order.orderId || !safeEqual(hmac(secret('key'), `${r.orderId}|${r.paymentId}`), r.signature)) {
        throw new AppError(400, 'INVALID_PAYMENT_SIGNATURE', 'The payment could not be verified.');
      }
      // The simulated checkout only ever pays an order in full.
      return { id: r.paymentId, orderId: order.orderId, status: 'captured', amountMinor: order.amountMinor, currency: order.currency, refundedMinor: 0, error: null };
    },

    async parseWebhook(raw, header): Promise<WebhookEvent> {
      const sig = header('x-mock-signature');
      if (!sig || !safeEqual(hmac(secret('webhook'), raw), sig)) throw new AppError(400, 'INVALID_SIGNATURE', 'The webhook signature is not valid.');
      const eventId = (header('x-mock-event-id') ?? '').slice(0, 200);
      if (!eventId) throw new AppError(400, 'BAD_REQUEST', 'X-Mock-Event-Id is missing.');
      let body: { event?: string; news?: WebhookNews };
      try { body = JSON.parse(raw.toString('utf8')); } catch { throw new AppError(400, 'BAD_REQUEST', 'The body is not JSON.'); }
      return { id: eventId, type: String(body.event ?? '').slice(0, 100), news: body.news ?? null };
    },

    // The simulated checkout offers the same methods, so the choice can be tried out.
    checkoutOptions(methods) {
      return { methods: [...methods] };
    },

    // Refunded at once, as a test refund would be.
    async refund(_paymentId, amountMinor) {
      return { id: id('rfnd_'), status: 'processed', refundedMinor: amountMinor };
    },
  };
}

/** The customer "pays" in the simulated checkout: a result signed like a real provider's, for confirmCheckout. */
export function mockCheckoutSuccess(orderId: string): CheckoutResult {
  const paymentId = id('pay_');
  return { orderId, paymentId, signature: hmac(secret('key'), `${orderId}|${paymentId}`) };
}

/** A webhook as the mock provider would send it, signed, for the same handler real webhooks go through. */
export function mockWebhook(event: string, news: WebhookNews, eventId = id('evt_')) {
  const raw = Buffer.from(JSON.stringify({ id: eventId, event, news })); // the ID in the body too: no two events read the same
  const headers: Record<string, string> = { 'x-mock-signature': hmac(secret('webhook'), raw), 'x-mock-event-id': eventId };
  return { raw, header: (name: string) => headers[name.toLowerCase()] };
}
