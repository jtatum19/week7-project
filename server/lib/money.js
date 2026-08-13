/**
 * All money in this app is stored and computed in integer cents. Floating point
 * dollars accumulate rounding error across line items, tax, and payments, and a
 * one-cent drift on an invoice is a support ticket.
 */

export const toCents = (dollars) => Math.round(Number(dollars || 0) * 100);

export const toDollars = (cents) => Math.round(Number(cents || 0)) / 100;

export const formatMoney = (cents) =>
  (cents < 0 ? '-$' : '$') +
  (Math.abs(Math.round(cents)) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

export const sum = (values) => values.reduce((total, value) => total + (Number(value) || 0), 0);

/** Round-half-up on the absolute value so -0.5 and 0.5 both round away from zero. */
export function round(cents) {
  const value = Number(cents) || 0;
  return Math.sign(value) * Math.round(Math.abs(value));
}

/** Apply a percentage (e.g. 8.25) to a cent amount. */
export const percentOf = (cents, percent) => round((cents * (Number(percent) || 0)) / 100);
