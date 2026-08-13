import { uid } from './id.js';
import { str, num, bool, oneOf } from './validate.js';
import { find } from '../db.js';
import { badRequest } from './http.js';

export const LINE_TYPES = ['labor', 'material', 'service', 'equipment', 'fee', 'discount'];

/**
 * Normalizes a line item from the client. When `itemId` points at a price book
 * entry, the item's name, price, cost, and duration are pulled from the book so
 * a stale client can't quietly sell a $400 part for $4 — the client may still
 * override price and quantity, which is what field pricing adjustments require.
 */
export function normalizeLineItem(input, index = 0) {
  const source = input.itemId ? find('priceBook', input.itemId) : null;
  if (input.itemId && !source) throw badRequest(`Price book item ${input.itemId} not found`);

  const quantity = num(input.quantity, `lineItems[${index}].quantity`, { fallback: 1, min: -9999, max: 9999 });
  const unitPriceCents =
    input.unitPriceCents !== undefined && input.unitPriceCents !== null && input.unitPriceCents !== ''
      ? Math.round(num(input.unitPriceCents, `lineItems[${index}].unitPriceCents`, { min: -100000000, max: 100000000 }))
      : (source?.unitPriceCents ?? 0);

  return {
    id: str(input.id, 'lineItem.id') || uid(),
    itemId: source?.id || null,
    code: source?.code || str(input.code, `lineItems[${index}].code`, { max: 40 }),
    name: str(input.name ?? source?.name, `lineItems[${index}].name`, { required: true, max: 200 }),
    description: str(input.description ?? source?.description, `lineItems[${index}].description`, { max: 2000 }),
    type: oneOf(input.type ?? source?.type, `lineItems[${index}].type`, LINE_TYPES, 'service'),
    quantity,
    unit: str(input.unit ?? source?.unit, `lineItems[${index}].unit`, { max: 20 }) || 'ea',
    unitPriceCents,
    costCents: Math.round(
      input.costCents !== undefined && input.costCents !== null && input.costCents !== ''
        ? num(input.costCents, `lineItems[${index}].costCents`, { min: 0, max: 100000000 })
        : (source?.costCents ?? 0),
    ),
    taxable: bool(input.taxable ?? source?.taxable, true),
    estimatedMinutes: num(input.estimatedMinutes ?? source?.estimatedMinutes, `lineItems[${index}].estimatedMinutes`, {
      fallback: 0,
      min: 0,
      max: 10000,
    }),
    optional: bool(input.optional, false),
  };
}

export function normalizeLineItems(input, field = 'lineItems') {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw badRequest(`"${field}" must be an array`);
  return input.map((item, index) => normalizeLineItem(item, index));
}

export function normalizeDiscount(input) {
  if (!input || input.value === undefined || input.value === null || input.value === '' || Number(input.value) === 0) {
    return null;
  }
  const type = oneOf(input.type, 'discount.type', ['percent', 'fixed'], 'percent');
  return {
    type,
    value: num(input.value, 'discount.value', { min: 0, max: type === 'percent' ? 100 : 100000000 }),
    reason: str(input.reason, 'discount.reason', { max: 200 }),
  };
}
