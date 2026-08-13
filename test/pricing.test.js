import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTotals,
  invoiceBalance,
  invoiceStatus,
  daysOverdue,
  agingBucket,
  estimateDuration,
  lineTotal,
} from '../server/lib/pricing.js';
import { toCents, percentOf, round } from '../server/lib/money.js';

const item = (overrides) => ({ name: 'Item', quantity: 1, unitPriceCents: 10000, taxable: true, ...overrides });

describe('computeTotals', () => {
  test('sums line items and applies tax to taxable lines only', () => {
    const totals = computeTotals(
      [item({ unitPriceCents: 10000 }), item({ unitPriceCents: 5000, taxable: false })],
      { taxRate: 10 },
    );
    assert.equal(totals.subtotal, 15000);
    assert.equal(totals.tax, 1000, 'tax applies to the $100 taxable line only');
    assert.equal(totals.total, 16000);
  });

  test('multiplies quantity by unit price', () => {
    const totals = computeTotals([item({ quantity: 3, unitPriceCents: 2500 })], { taxRate: 0 });
    assert.equal(totals.subtotal, 7500);
  });

  test('applies a percentage discount before tax', () => {
    const totals = computeTotals([item({ unitPriceCents: 100000 })], {
      taxRate: 10,
      discount: { type: 'percent', value: 10 },
    });
    assert.equal(totals.discountAmount, 10000);
    assert.equal(totals.tax, 9000, 'tax is charged on the discounted amount, not the list price');
    assert.equal(totals.total, 99000);
  });

  test('spreads a discount proportionally across taxable and non-taxable lines', () => {
    // $1000 taxable + $1000 non-taxable, 10% off the whole document.
    // Only half the discount may reduce the taxable base.
    const totals = computeTotals(
      [item({ unitPriceCents: 100000 }), item({ unitPriceCents: 100000, taxable: false })],
      { taxRate: 10, discount: { type: 'percent', value: 10 } },
    );
    assert.equal(totals.discountAmount, 20000);
    assert.equal(totals.taxableSubtotal, 90000, 'taxable base drops by its half of the discount');
    assert.equal(totals.tax, 9000);
    assert.equal(totals.total, 189000);
  });

  test('a fixed discount never pushes the total below zero', () => {
    const totals = computeTotals([item({ unitPriceCents: 5000 })], {
      taxRate: 8.25,
      discount: { type: 'fixed', value: 999999 },
    });
    assert.equal(totals.discountAmount, 5000);
    assert.equal(totals.total, 0);
  });

  test('reports cost, gross profit, and margin', () => {
    const totals = computeTotals([item({ unitPriceCents: 20000, costCents: 8000 })], { taxRate: 0 });
    assert.equal(totals.cost, 8000);
    assert.equal(totals.grossProfit, 12000);
    assert.equal(totals.marginPercent, 60);
  });

  test('handles an empty document', () => {
    const totals = computeTotals([], { taxRate: 8.25 });
    assert.equal(totals.subtotal, 0);
    assert.equal(totals.total, 0);
    assert.equal(totals.marginPercent, 0);
  });

  test('rounds to whole cents rather than accumulating fractions', () => {
    // Three lines that each produce a fractional cent of tax.
    const totals = computeTotals(
      [item({ unitPriceCents: 333 }), item({ unitPriceCents: 333 }), item({ unitPriceCents: 333 })],
      { taxRate: 8.25 },
    );
    assert.equal(totals.subtotal, 999);
    assert.equal(totals.tax, 82, '999 * 8.25% = 82.4175 → 82');
    assert.ok(Number.isInteger(totals.total));
  });
});

describe('invoice balance and status', () => {
  const baseInvoice = (overrides) => ({
    status: 'sent',
    lineItems: [item({ unitPriceCents: 100000 })],
    taxRate: 0,
    payments: [],
    dueDate: new Date(Date.now() + 86400000).toISOString(),
    ...overrides,
  });

  test('balance is total minus payments', () => {
    const figures = invoiceBalance(baseInvoice({ payments: [{ amountCents: 40000 }] }));
    assert.equal(figures.total, 100000);
    assert.equal(figures.paid, 40000);
    assert.equal(figures.balance, 60000);
  });

  test('a fully paid invoice reads as paid', () => {
    assert.equal(invoiceStatus(baseInvoice({ payments: [{ amountCents: 100000 }] })), 'paid');
  });

  test('a partly paid invoice reads as partial', () => {
    assert.equal(invoiceStatus(baseInvoice({ payments: [{ amountCents: 1 }] })), 'partial');
  });

  test('payment outranks draft — money received is money received', () => {
    // An invoice paid at the door before anyone sent it must not read as a draft.
    const invoice = baseInvoice({ status: 'draft', payments: [{ amountCents: 100000 }] });
    assert.equal(invoiceStatus(invoice), 'paid');
  });

  test('an unpaid invoice past its due date reads as overdue', () => {
    const invoice = baseInvoice({ dueDate: new Date(Date.now() - 5 * 86400000).toISOString() });
    assert.equal(invoiceStatus(invoice), 'overdue');
    assert.equal(daysOverdue(invoice), 5);
  });

  test('void always wins, even with payments recorded', () => {
    assert.equal(invoiceStatus(baseInvoice({ status: 'void', payments: [{ amountCents: 100000 }] })), 'void');
  });

  test('a due date in the future is not overdue', () => {
    assert.equal(daysOverdue(baseInvoice()), 0);
  });
});

describe('aging buckets', () => {
  test('maps day counts to the buckets an A/R report expects', () => {
    assert.equal(agingBucket(0), 'current');
    assert.equal(agingBucket(1), '1-30');
    assert.equal(agingBucket(30), '1-30');
    assert.equal(agingBucket(31), '31-60');
    assert.equal(agingBucket(90), '61-90');
    assert.equal(agingBucket(91), '90+');
  });
});

describe('estimateDuration', () => {
  test('sums estimated minutes across quantities and rounds to a 15-minute slot', () => {
    const minutes = estimateDuration([
      { quantity: 2, estimatedMinutes: 20 },
      { quantity: 1, estimatedMinutes: 25 },
    ]);
    assert.equal(minutes, 60, '65 minutes rounds to the nearest quarter hour');
  });

  test('falls back to a default when nothing carries a duration', () => {
    assert.equal(estimateDuration([{ quantity: 1, estimatedMinutes: 0 }], 90), 90);
  });
});

describe('money helpers', () => {
  test('converts dollars to cents without float drift', () => {
    assert.equal(toCents(19.99), 1999);
    assert.equal(toCents(0.1 + 0.2), 30);
  });

  test('percentOf rounds to whole cents', () => {
    assert.equal(percentOf(999, 8.25), 82);
  });

  test('round pushes halves away from zero in both directions', () => {
    assert.equal(round(0.5), 1);
    assert.equal(round(-0.5), -1);
  });

  test('lineTotal handles missing values', () => {
    assert.equal(lineTotal({}), 0);
  });
});
