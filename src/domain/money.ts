import { AppError } from './errors.js';

export const CURRENCY = 'USD' as const;

/** Largest single request accepted: $1,000,000.00. */
export const MAX_REQUEST_CENTS = 100_000_000;

/**
 * Decimal dollars with at most two fraction digits, no sign, no exponent,
 * no leading zeros, no whitespace. e.g. "300", "300.5", "300.50".
 */
export const AMOUNT_PATTERN = /^(0|[1-9]\d{0,8})(\.\d{1,2})?$/;

export interface Money {
  cents: number;
  amount: string;
  currency: typeof CURRENCY;
}

/**
 * REQ-VAL-01: parse a decimal dollar string into integer cents using string
 * arithmetic only (no floating point), and enforce 0 < cents <= MAX.
 */
export function parseAmountToCents(input: string): number {
  if (!AMOUNT_PATTERN.test(input)) {
    throw new AppError(
      'VALIDATION_ERROR',
      'amount must be a positive USD decimal string with at most two decimals, e.g. "300.00".',
      { field: 'amount' },
    );
  }
  const [whole = '0', fraction = ''] = input.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (cents <= 0) {
    throw new AppError('VALIDATION_ERROR', 'amount must be greater than zero.', { field: 'amount' });
  }
  if (cents > MAX_REQUEST_CENTS) {
    throw new AppError('VALIDATION_ERROR', `amount must not exceed ${formatCents(MAX_REQUEST_CENTS)}.`, {
      field: 'amount',
    });
  }
  return cents;
}

export function formatCents(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new RangeError(`cents must be a safe integer: ${cents}`);
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const fraction = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${fraction}`;
}

export function money(cents: number): Money {
  return { cents, amount: formatCents(cents), currency: CURRENCY };
}
