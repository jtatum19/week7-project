import { round, percentOf } from './money.js';

/**
 * @typedef {Object} LineItem
 * @property {string} name
 * @property {number} quantity
 * @property {number} unitPriceCents
 * @property {number} [costCents]   unit cost, used for margin reporting
 * @property {boolean} [taxable]
 */

export const lineTotal = (item) =>
  round((Number(item.quantity) || 0) * (Number(item.unitPriceCents) || 0));

export const lineCost = (item) =>
  round((Number(item.quantity) || 0) * (Number(item.costCents) || 0));

/**
 * Computes a document total the way a customer reads it top to bottom:
 * subtotal, then discount, then tax on the discounted taxable portion, then
 * any non-taxable fees.
 *
 * Discount is applied proportionally across taxable and non-taxable lines
 * rather than off the top — taxing the pre-discount amount overcharges the
 * customer, and taxing after a full off-the-top discount undercharges the state.
 */
export function computeTotals(lineItems = [], options = {}) {
  const { taxRate = 0, discount = null } = options;

  const items = Array.isArray(lineItems) ? lineItems : [];
  let subtotal = 0;
  let taxableSubtotal = 0;
  let cost = 0;

  for (const item of items) {
    const total = lineTotal(item);
    subtotal += total;
    cost += lineCost(item);
    if (item.taxable !== false) taxableSubtotal += total;
  }

  let discountAmount = 0;
  if (discount && Number(discount.value) > 0) {
    discountAmount =
      discount.type === 'percent'
        ? percentOf(subtotal, Math.min(100, Number(discount.value)))
        : round(Number(discount.value));
    discountAmount = Math.min(discountAmount, subtotal); // never discount below zero
  }

  // Share of the discount that lands on taxable lines.
  const taxableShare = subtotal > 0 ? taxableSubtotal / subtotal : 0;
  const taxableAfterDiscount = Math.max(0, taxableSubtotal - round(discountAmount * taxableShare));
  const tax = percentOf(taxableAfterDiscount, taxRate);
  const total = Math.max(0, subtotal - discountAmount + tax);

  const grossProfit = subtotal - discountAmount - cost;
  return {
    subtotal: round(subtotal),
    discountAmount: round(discountAmount),
    taxableSubtotal: round(taxableAfterDiscount),
    taxRate: Number(taxRate) || 0,
    tax: round(tax),
    total: round(total),
    cost: round(cost),
    grossProfit: round(grossProfit),
    marginPercent: subtotal - discountAmount > 0
      ? Math.round((grossProfit / (subtotal - discountAmount)) * 1000) / 10
      : 0,
  };
}

export const paymentsTotal = (payments = []) =>
  round(payments.reduce((total, payment) => total + (Number(payment.amountCents) || 0), 0));

export function invoiceBalance(invoice) {
  const totals = computeTotals(invoice.lineItems, {
    taxRate: invoice.taxRate,
    discount: invoice.discount,
  });
  const paid = paymentsTotal(invoice.payments);
  return { ...totals, paid, balance: round(totals.total - paid) };
}

/**
 * Derives the status a customer would recognize. Explicit terminal states set by
 * a human (void, draft) always win over anything computed from the numbers.
 */
export function invoiceStatus(invoice, now = new Date()) {
  if (invoice.status === 'void') return 'void';

  // Money received outranks the workflow state. An invoice that was paid at the
  // door before anyone got around to sending it is paid, not a draft.
  const { total, paid } = invoiceBalance(invoice);
  if (total > 0 && paid >= total) return 'paid';
  if (paid > 0) return 'partial';

  if (invoice.status === 'draft') return 'draft';
  if (invoice.dueDate && new Date(invoice.dueDate) < now) return 'overdue';
  return invoice.status === 'sent' ? 'sent' : invoice.status || 'draft';
}

/** Days past due, floored at 0. Used by the A/R aging report. */
export function daysOverdue(invoice, now = new Date()) {
  if (!invoice.dueDate) return 0;
  const diff = now.getTime() - new Date(invoice.dueDate).getTime();
  return Math.max(0, Math.floor(diff / 86400000));
}

export const AGING_BUCKETS = ['current', '1-30', '31-60', '61-90', '90+'];

export function agingBucket(days) {
  if (days <= 0) return 'current';
  if (days <= 30) return '1-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}

/**
 * Estimated duration for a job from its line items, so scheduling doesn't
 * depend on a dispatcher guessing. Falls back to a one-hour default.
 */
export function estimateDuration(lineItems = [], fallbackMinutes = 60) {
  const minutes = lineItems.reduce(
    (total, item) => total + (Number(item.estimatedMinutes) || 0) * (Number(item.quantity) || 0),
    0,
  );
  if (minutes <= 0) return fallbackMinutes;
  return Math.max(15, Math.round(minutes / 15) * 15); // round to a 15-minute slot
}
