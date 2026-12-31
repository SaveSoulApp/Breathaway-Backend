import { PaymentGateway } from '@prisma/client';

/**
 * Branded numeric type representing BreathAway's internal `price * 100`
 * smallest-unit integer amount, preventing accidental mixing with major-unit
 * decimal amounts.
 */
export type SmallestUnitAmount = number & {
  readonly __brand: 'SmallestUnitAmount';
};

/**
 * Branded numeric type representing a major-unit currency decimal amount
 * (e.g., `49.99` USD or `500` JPY).
 */
export type MajorUnitAmount = number & {
  readonly __brand: 'MajorUnitAmount';
};

/**
 * Tags a validated internal integer amount as `SmallestUnitAmount`.
 */
export function asSmallestUnitAmount(amount: number): SmallestUnitAmount {
  return Math.round(amount) as SmallestUnitAmount;
}

/**
 * ISO-4217 currencies treated as zero-decimal by payment gateways
 * (e.g., ¥500 is transmitted as `500`, not `50000`).
 *
 * BreathAway's internal `computePromotionalPricing()` multiplies all prices
 * by 100, so zero-decimal currencies must be divided by 100 for smallest-unit
 * gateway APIs and multiplied by 100 when normalizing inbound webhooks.
 *
 * `UGX` and `ISK` are intentionally excluded for Stripe backward compatibility
 * (two-decimal representation ending in `00`).
 */
export const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

/**
 * ISO-4217 currencies represented in thousandths (3 decimal places) by Stripe.
 * Since BreathAway's internal pricing utility multiplies prices by 100, these
 * require `× 10` outbound and `÷ 10` inbound on smallest-unit gateway APIs.
 */
export const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD',
  'JOD',
  'KWD',
  'OMR',
  'TND',
]);

/**
 * Converts BreathAway's internal `price * 100` integer amount into the target
 * gateway's wire representation.
 *
 * - `mode === 'smallest'`: integer smallest-unit APIs (Stripe, Razorpay).
 * - `mode === 'decimal'`: major-unit decimal APIs (Cashfree).
 */
export function toGatewayUnitAmount(
  internalAmount: number,
  currency: string,
  mode: 'smallest' | 'decimal',
): number {
  const code = currency.toUpperCase();
  if (mode === 'decimal') {
    return internalAmountToMajorDecimal(internalAmount, code);
  }
  if (ZERO_DECIMAL_CURRENCIES.has(code)) {
    return Math.round(internalAmount / 100);
  }
  if (THREE_DECIMAL_CURRENCIES.has(code)) {
    return Math.round(internalAmount) * 10;
  }
  return Math.round(internalAmount);
}

/**
 * Converts a gateway webhook amount back to BreathAway's internal `price * 100`
 * integer representation (inverse of `toGatewayUnitAmount`).
 */
export function fromGatewayUnitAmount(
  gatewayAmount: number,
  currency: string | undefined,
  mode: 'smallest' | 'decimal',
): SmallestUnitAmount {
  if (mode === 'decimal') {
    return Math.round(gatewayAmount * 100) as SmallestUnitAmount;
  }
  const code = (currency ?? '').toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) {
    return Math.round(gatewayAmount * 100) as SmallestUnitAmount;
  }
  if (THREE_DECIMAL_CURRENCIES.has(code)) {
    return Math.round(gatewayAmount / 10) as SmallestUnitAmount;
  }
  return Math.round(gatewayAmount) as SmallestUnitAmount;
}

/**
 * Converts BreathAway's internal `price * 100` integer amount into a major-unit
 * decimal preserving full precision for zero-, two-, and three-decimal currencies.
 */
export function internalAmountToMajorDecimal(
  internalAmount: SmallestUnitAmount | number,
  currency?: string,
): MajorUnitAmount {
  const code = (currency ?? '').toUpperCase();
  const major = internalAmount / 100;
  if (ZERO_DECIMAL_CURRENCIES.has(code)) {
    return Math.round(major) as MajorUnitAmount;
  }
  if (THREE_DECIMAL_CURRENCIES.has(code)) {
    return Number(major.toFixed(3)) as MajorUnitAmount;
  }
  return Number(major.toFixed(2)) as MajorUnitAmount;
}

/**
 * Explicit currency compatibility guard per gateway.
 * Domestic Indian gateways (Razorpay, Cashfree) only operate reliably on
 * two-decimal currencies (primarily INR) until international non-2-decimal
 * support is explicitly configured and verified in merchant accounts.
 */
export function isCurrencySupportedByGateway(
  gateway: PaymentGateway,
  currency: string,
): boolean {
  const code = currency.toUpperCase();
  if (gateway === PaymentGateway.STRIPE) {
    return true;
  }
  if (
    gateway === PaymentGateway.RAZORPAY ||
    gateway === PaymentGateway.CASHFREE
  ) {
    return (
      !ZERO_DECIMAL_CURRENCIES.has(code) && !THREE_DECIMAL_CURRENCIES.has(code)
    );
  }
  return true;
}
