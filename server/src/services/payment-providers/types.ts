// The contract between the payment workflow (services/payments.ts) and a payment provider. The workflow (orders per
// proposal or ticket fee, payment records, statuses, duplicates, SocialSell sync, notifications) never names a provider; a provider
// only talks to its payment service. Adding one means implementing this interface and listing it in index.ts.

import type { PaymentMethod } from '../../config.ts';

export type ProviderName = 'mock' | 'razorpay';
export type PaymentMode = 'test' | 'live';
export type { PaymentMethod };

/** A payment as the provider reports it. Amounts are in the currency's smallest unit (paise for INR). */
export interface ProviderPayment {
  id: string;
  orderId: string;
  status: 'created' | 'authorized' | 'captured' | 'failed' | 'refunded';
  amountMinor: number;
  currency: string;
  refundedMinor: number;
  error: string | null;
  /** How it was paid (upi, card, netbanking, wallet...) and the bank code for net banking. Never card or account details. */
  method?: string | null;
  bank?: string | null;
}

/** What a verified provider webhook means for a payment record. */
export type WebhookNews =
  | { kind: 'captured'; orderId: string; paymentId: string; amountMinor: number; currency: string; method?: string | null; bank?: string | null }
  | { kind: 'failed'; orderId: string; paymentId: string | null; reason: string }
  /** `payment`: the refunded payment itself, where the provider tells, in case its own news has not arrived. */
  | { kind: 'refunds'; paymentId: string; refundedMinor: number; payment?: { orderId: string; amountMinor: number; currency: string; method?: string | null; bank?: string | null } };

export interface WebhookEvent {
  /** The provider's event ID, for applying each event once. */
  id: string;
  type: string;
  /** Null for events the workflow does not use. */
  news: WebhookNews | null;
}

/** The result a provider's checkout hands the browser after a payment, to be checked on the server. */
export interface CheckoutResult { orderId: string; paymentId: string; signature: string }

export interface PaymentProvider {
  readonly name: ProviderName;
  readonly mode: PaymentMode;
  /** Shown on payments and in activity entries. */
  readonly label: string;
  /** The public identifier the browser checkout needs (Razorpay's key ID). Never a secret. */
  readonly publicKey: string;
  createOrder(o: { amountMinor: number; currency: string; receipt: string; notes: Record<string, string> }): Promise<{ id: string; amountMinor: number; currency: string }>;
  /**
   * Checks a checkout result for one of our orders and returns the payment as the provider has it, captured if it was
   * only authorised. Throws INVALID_PAYMENT_SIGNATURE (400) for a forged or mismatched result.
   */
  confirmCheckout(result: CheckoutResult, order: { orderId: string; amountMinor: number; currency: string }): Promise<ProviderPayment>;
  /**
   * Verifies a webhook request (signature over the raw body) and says what it means. Throws INVALID_SIGNATURE (400)
   * before reading anything if the signature is wrong.
   */
  parseWebhook(raw: Buffer, header: (name: string) => string | undefined): Promise<WebhookEvent>;
  /**
   * Options for the browser checkout beyond the order itself: which payment methods to show, in this order. Public,
   * never a secret. The customer picks the method (and the bank, for net banking) in the checkout.
   */
  checkoutOptions(methods: readonly PaymentMethod[]): Record<string, unknown>;
  /**
   * Refunds a captured payment (amountMinor of it). "processed" means the money is on its way back; "pending" means
   * the provider will confirm later (by webhook). refundedMinor is the payment's refunded total afterwards, as the
   * provider has it.
   */
  refund(paymentId: string, amountMinor: number, notes: Record<string, string>): Promise<{ id: string; status: 'processed' | 'pending'; refundedMinor: number }>;
}
