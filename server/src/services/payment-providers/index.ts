// The provider in use, from the settings (setup.ts). Switching provider or mode is a configuration change only.
import { config } from '../../config.ts';
import { AppError } from '../../lib/errors.ts';
import { mockProvider } from './mock.ts';
import { razorpayProvider } from './razorpay.ts';
import { paymentSetup } from './setup.ts';
import type { PaymentProvider, ProviderName } from './types.ts';

export { checkSetup, logPaymentSetup, paymentSetup, type PaymentSetup } from './setup.ts';
export type { CheckoutResult, PaymentMode, PaymentProvider, ProviderName, ProviderPayment, WebhookEvent, WebhookNews } from './types.ts';

export const PROVIDER_NAMES: readonly ProviderName[] = ['mock', 'razorpay'];

/** Payment cannot be offered: the setup's own reasons are logged and shown to admins, not to customers. */
export const notConfigured = () => new AppError(503, 'PAYMENTS_NOT_CONFIGURED', 'Online payment is not set up in CareBridge yet.');

function build(name: ProviderName): PaymentProvider {
  const { mode, razorpay: r } = config.payments;
  if (name === 'mock') return mockProvider();
  return razorpayProvider({ keyId: r.keyId!, keySecret: r.keySecret!, webhookSecret: r.webhookSecret, apiUrl: r.apiUrl }, mode);
}

/** The provider new payments go through. Throws PAYMENTS_NOT_CONFIGURED unless the setup is ready. */
export function activeProvider(): PaymentProvider {
  const s = paymentSetup();
  if (!s.ready || s.provider === 'none') throw notConfigured();
  return build(s.provider);
}

/**
 * The provider a payment record (or a webhook) belongs to. Only the configured one, in the configured mode: a payment
 * made under other settings is never confirmed with these.
 */
export function providerFor(name: string, mode?: string): PaymentProvider {
  const p = activeProvider();
  if (!mode && p.name !== name.toLowerCase()) throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', `${name} is not the payment provider in use.`);
  if (p.name !== name.toLowerCase() || (mode && p.mode !== mode)) {
    throw new AppError(409, 'PAYMENT_PROVIDER_CHANGED', `This payment was made with ${name.toLowerCase()}${mode ? ` (${mode} mode)` : ''}, which is no longer the payment setting. Start the payment again.`);
  }
  return p;
}
