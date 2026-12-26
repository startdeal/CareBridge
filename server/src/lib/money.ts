// How many decimals each currency has. Amounts are stored with two; a payment provider counts in the smallest unit.
import type { Prisma } from './prisma.ts';
import { AppError } from './errors.ts';

const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE_DECIMAL = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);
export const exponent = (currency: string) => (ZERO_DECIMAL.has(currency) ? 0 : THREE_DECIMAL.has(currency) ? 3 : 2);

/** Refuses 100.50 in a currency without decimals (yen): the customer would be shown one amount and charged another. */
export function assertWholeAmount(amount: number | Prisma.Decimal | null | undefined, currency: string, field: string) {
  if (amount == null || exponent(currency) > 0 || Number.isInteger(Number(amount))) return;
  const message = `${currency} has no decimals. Enter a whole amount.`;
  throw new AppError(400, 'VALIDATION', message, { [field]: message });
}
