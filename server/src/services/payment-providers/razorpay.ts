// Razorpay (https://razorpay.com/docs/api/): orders, Checkout's signed result, capture, and signed webhooks.
import { createHmac } from 'node:crypto';
import { safeEqual } from '../../lib/crypto.ts';
import { AppError } from '../../lib/errors.ts';
import type { CheckoutResult, PaymentMode, PaymentProvider, ProviderPayment, WebhookEvent, WebhookNews } from './types.ts';

interface Settings { keyId: string; keySecret: string; webhookSecret: string | null; apiUrl: string }
interface RzPayment { id: string; order_id: string; amount: number; currency: string; status: string; amount_refunded?: number; error_description?: string | null; error_reason?: string | null; method?: string | null; bank?: string | null }

const hmac = (secret: string, data: string | Buffer) => createHmac('sha256', secret).update(data).digest('hex');
const invalid = () => new AppError(400, 'INVALID_PAYMENT_SIGNATURE', 'The payment could not be verified.');
const asPayment = (p: RzPayment): ProviderPayment => ({
  id: p.id, orderId: p.order_id, amountMinor: p.amount, currency: p.currency, refundedMinor: p.amount_refunded ?? 0,
  status: (['created', 'authorized', 'captured', 'failed', 'refunded'] as const).find((x) => x === p.status) ?? 'created',
  error: p.error_description || p.error_reason || null,
  ...paidWith(p),
});
/** How it was paid: the method and, for net banking, the bank code. The VPA, card and wallet details are not kept. */
const paidWith = (p: RzPayment) => ({ method: p.method ? String(p.method).slice(0, 30) : null, bank: p.method === 'netbanking' && p.bank ? String(p.bank).slice(0, 20) : null });
const BLOCK_NAMES: Record<string, string> = { upi: 'UPI (QR or app)', card: 'Credit or debit card', netbanking: 'Net banking', wallet: 'Wallet' };

export function razorpayProvider(s: Settings, mode: PaymentMode): PaymentProvider {
  /** Razorpay's API with the key pair. Errors carry Razorpay's description, never the keys. */
  async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let r: Response;
    try {
      r = await fetch(`${s.apiUrl}/v1${path}`, {
        method, signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Basic ${Buffer.from(`${s.keyId}:${s.keySecret}`).toString('base64')}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new AppError(502, 'PAYMENT_PROVIDER_UNAVAILABLE', `Razorpay could not be reached (${e instanceof Error ? e.message : 'network error'}). Try again shortly.`);
    }
    const json = await r.json().catch(() => null) as { error?: { description?: string } } | null;
    if (!r.ok) throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', `Razorpay refused the request: ${json?.error?.description ?? `HTTP ${r.status}`}`);
    return json as T;
  }
  const fetchPayment = async (id: string) => api<RzPayment>('GET', `/payments/${encodeURIComponent(id)}`);

  return {
    name: 'razorpay', mode, label: 'Razorpay', publicKey: s.keyId,

    // Orders API: amount in the smallest unit, currency, a unique receipt (max 40 characters) and notes. Capture follows
    // the account's capture setting (automatic by default in the Razorpay Dashboard); a payment still only authorised
    // when Checkout's result is verified is captured then (confirmCheckout).
    async createOrder(o) {
      const order = await api<{ id: string; amount: number; currency: string }>('POST', '/orders', { amount: o.amountMinor, currency: o.currency, receipt: o.receipt.slice(0, 40), notes: o.notes });
      return { id: order.id, amountMinor: order.amount, currency: order.currency };
    },

    // Checkout's signature is HMAC-SHA256(key secret, "order_id|payment_id"). The payment is then read from Razorpay.
    async confirmCheckout(r: CheckoutResult, order) {
      if (r.orderId !== order.orderId || !safeEqual(hmac(s.keySecret, `${r.orderId}|${r.paymentId}`), r.signature)) throw invalid();
      let p = await fetchPayment(r.paymentId);
      if (p.order_id !== order.orderId) throw invalid();
      if (p.status === 'authorized') p = await api<RzPayment>('POST', `/payments/${encodeURIComponent(p.id)}/capture`, { amount: p.amount, currency: p.currency });
      return asPayment(p);
    },

    // X-Razorpay-Signature is HMAC-SHA256(webhook secret, raw body); X-Razorpay-Event-Id names the event.
    async parseWebhook(raw, header): Promise<WebhookEvent> {
      if (!s.webhookSecret) throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', 'Razorpay webhooks are not set up in CareBridge (RAZORPAY_WEBHOOK_SECRET).');
      const sig = header('x-razorpay-signature');
      if (!sig || !safeEqual(hmac(s.webhookSecret, raw), sig)) throw new AppError(400, 'INVALID_SIGNATURE', 'The webhook signature is not valid.');
      const id = (header('x-razorpay-event-id') ?? '').slice(0, 200);
      if (!id) throw new AppError(400, 'BAD_REQUEST', 'X-Razorpay-Event-Id is missing.');
      let body: { event?: string; payload?: { payment?: { entity?: RzPayment }; refund?: { entity?: { payment_id?: string } } } };
      try { body = JSON.parse(raw.toString('utf8')); } catch { throw new AppError(400, 'BAD_REQUEST', 'The body is not JSON.'); }
      const type = String(body.event ?? '').slice(0, 100);
      const e = body.payload?.payment?.entity;
      let news: WebhookNews | null = null;
      if ((type === 'payment.captured' || type === 'order.paid') && e?.order_id) news = { kind: 'captured', orderId: e.order_id, paymentId: e.id, amountMinor: e.amount, currency: e.currency, ...paidWith(e) };
      else if (type === 'payment.failed' && e?.order_id) news = { kind: 'failed', orderId: e.order_id, paymentId: e.id, reason: e.error_description || e.error_reason || 'The payment failed.' };
      else if (type === 'refund.processed') {
        const paymentId = body.payload?.refund?.entity?.payment_id ?? e?.id;
        // The refunded total is read back from Razorpay, so it is always the real figure.
        if (paymentId) {
          const p = await fetchPayment(paymentId);
          news = { kind: 'refunds', paymentId, refundedMinor: p.amount_refunded ?? 0, ...(p.order_id && { payment: { orderId: p.order_id, amountMinor: p.amount, currency: p.currency, ...paidWith(p) } }) };
        }
      }
      return { id, type, news };
    },

    // Checkout's "config.display": one block per method, in the order given, and nothing else. UPI shows a QR code on
    // desktop and the customer's UPI apps on mobile (where the account has them); net banking lists the banks.
    checkoutOptions(methods) {
      return {
        config: {
          display: {
            blocks: Object.fromEntries(methods.map((m) => [m, { name: BLOCK_NAMES[m] ?? m, instruments: [{ method: m }] }])),
            sequence: methods.map((m) => `block.${m}`),
            preferences: { show_default_blocks: false },
          },
        },
        // Another attempt in the same checkout after a failure (on the same order).
        retry: { enabled: true, max_count: 4 },
      };
    },

    async refund(paymentId, amountMinor, notes) {
      const r = await api<{ id: string; status: string }>('POST', `/payments/${encodeURIComponent(paymentId)}/refund`, { amount: amountMinor, notes });
      // The refund is made: a failed read-back must not make it look refused (CareBridge then counts the amount it asked for).
      const p = await fetchPayment(paymentId).catch(() => null);
      return { id: r.id, status: r.status === 'processed' ? 'processed' : 'pending', refundedMinor: p?.amount_refunded ?? 0 };
    },
  };
}
