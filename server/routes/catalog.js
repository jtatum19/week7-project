import { Router, badRequest } from '../lib/http.js';
import { db, table, insert, update, remove } from '../db.js';
import { uid, nextNumber } from '../lib/id.js';
import { requireUser, requireRole } from '../lib/auth.js';
import { str, num, bool, oneOf, isoDate, list } from '../lib/validate.js';
import { LINE_TYPES } from '../lib/lineitems.js';
import { logActivity, requireRecord, settings } from '../services.js';

export const catalogRouter = new Router();

// ── Price book & inventory ─────────────────────────────────────────────────

const withStock = (item) => ({
  ...item,
  marginPercent:
    item.unitPriceCents > 0
      ? Math.round(((item.unitPriceCents - (item.costCents || 0)) / item.unitPriceCents) * 1000) / 10
      : 0,
  lowStock: item.trackInventory && (item.qtyOnHand || 0) <= (item.reorderPoint || 0),
});

catalogRouter.get('/api/pricebook', (req, { query }) => {
  requireUser(req);
  let rows = table('priceBook');
  const category = query.get('category');
  const type = query.get('type');
  const search = String(query.get('q') || '').toLowerCase().trim();
  if (category) rows = rows.filter((row) => row.category === category);
  if (type) rows = rows.filter((row) => row.type === type);
  if (query.get('lowStock') === 'true') {
    rows = rows.filter((row) => row.trackInventory && (row.qtyOnHand || 0) <= (row.reorderPoint || 0));
  }
  if (search) {
    rows = rows.filter((row) => `${row.code} ${row.name} ${row.description}`.toLowerCase().includes(search));
  }
  const items = rows.map(withStock).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return {
    items,
    categories: [...new Set(table('priceBook').map((row) => row.category).filter(Boolean))].sort(),
    lowStockCount: table('priceBook').filter((row) => row.trackInventory && (row.qtyOnHand || 0) <= (row.reorderPoint || 0)).length,
  };
});

function itemPayload(body, existing = {}) {
  return {
    code: str(body.code ?? existing.code, 'code', { max: 40 }) || nextNumber('SKU', table('priceBook').map((row) => row.code), 100),
    name: str(body.name ?? existing.name, 'name', { required: true, max: 200 }),
    description: str(body.description ?? existing.description, 'description', { max: 2000 }),
    category: str(body.category ?? existing.category, 'category', { max: 80 }) || 'General',
    type: oneOf(body.type ?? existing.type, 'type', LINE_TYPES, 'service'),
    unit: str(body.unit ?? existing.unit, 'unit', { max: 20 }) || 'ea',
    unitPriceCents: Math.round(num(body.unitPriceCents ?? existing.unitPriceCents, 'unitPriceCents', { fallback: 0, min: 0, max: 100000000 })),
    costCents: Math.round(num(body.costCents ?? existing.costCents, 'costCents', { fallback: 0, min: 0, max: 100000000 })),
    taxable: bool(body.taxable ?? existing.taxable, true),
    estimatedMinutes: num(body.estimatedMinutes ?? existing.estimatedMinutes, 'estimatedMinutes', { fallback: 0, min: 0, max: 10000 }),
    skillsRequired: list(body.skillsRequired ?? existing.skillsRequired, 'skillsRequired', (skill) => str(skill, 'skill', { max: 40 })),
    trackInventory: bool(body.trackInventory ?? existing.trackInventory, false),
    qtyOnHand: num(body.qtyOnHand ?? existing.qtyOnHand, 'qtyOnHand', { fallback: 0, min: -99999, max: 99999 }),
    reorderPoint: num(body.reorderPoint ?? existing.reorderPoint, 'reorderPoint', { fallback: 0, min: 0, max: 99999 }),
    preferredVendor: str(body.preferredVendor ?? existing.preferredVendor, 'preferredVendor', { max: 120 }),
    active: bool(body.active ?? existing.active, true),
  };
}

catalogRouter.post('/api/pricebook', async (req, { body }) => {
  requireRole(req, 'dispatcher');
  const item = { id: uid(), ...itemPayload(body), createdAt: new Date().toISOString() };
  return { item: withStock(insert('priceBook', item)) };
});

catalogRouter.patch('/api/pricebook/:id', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const existing = requireRecord('priceBook', params.id, 'Price book item');
  return { item: withStock(update('priceBook', existing.id, itemPayload(body, existing))) };
});

catalogRouter.post('/api/pricebook/:id/adjust', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const item = requireRecord('priceBook', params.id, 'Price book item');
  if (!item.trackInventory) throw badRequest(`${item.name} is not inventory-tracked.`);
  const delta = num(body.delta, 'delta', { required: true, min: -99999, max: 99999 });
  const updated = update('priceBook', item.id, { qtyOnHand: (item.qtyOnHand || 0) + delta });
  logActivity('inventory.adjusted', `${item.name} ${delta > 0 ? '+' : ''}${delta} (${str(body.reason, 'reason', { max: 200 }) || 'manual adjustment'})`, {});
  return { item: withStock(updated) };
});

catalogRouter.delete('/api/pricebook/:id', (req, { params }) => {
  requireRole(req, 'admin');
  const item = requireRecord('priceBook', params.id, 'Price book item');
  // Historical documents reference this item; deactivate rather than delete so
  // past invoices keep their meaning.
  const referenced = [...db().jobs, ...db().estimates, ...db().invoices].some((doc) =>
    (doc.lineItems || []).some((line) => line.itemId === item.id),
  );
  if (referenced) {
    update('priceBook', item.id, { active: false });
    return { deactivated: true, deleted: false };
  }
  remove('priceBook', item.id);
  return { deleted: true };
});

// ── Service agreements (recurring maintenance plans) ───────────────────────

const FREQUENCIES = {
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
  annual: 12,
};

const addMonths = (iso, months) => {
  const date = new Date(iso);
  date.setMonth(date.getMonth() + months);
  return date.toISOString();
};

catalogRouter.get('/api/agreements', (req, { query }) => {
  requireUser(req);
  const customers = new Map(db().customers.map((customer) => [customer.id, customer]));
  let rows = table('agreements').map((agreement) => ({
    ...agreement,
    customerName: customers.get(agreement.customerId)?.name || 'Unknown customer',
    dueInDays: agreement.nextServiceDate
      ? Math.round((new Date(agreement.nextServiceDate) - Date.now()) / 86400000)
      : null,
  }));
  const status = query.get('status');
  if (status) rows = rows.filter((row) => row.status === status);
  if (query.get('due') === 'true') rows = rows.filter((row) => row.dueInDays !== null && row.dueInDays <= 30);
  rows.sort((a, b) => (a.dueInDays ?? 9999) - (b.dueInDays ?? 9999));

  const active = table('agreements').filter((row) => row.status === 'active');
  return {
    agreements: rows,
    summary: {
      active: active.length,
      // Recurring revenue is the number that makes these businesses sellable.
      annualRecurringCents: active.reduce((total, row) => total + (row.annualPriceCents || 0), 0),
      dueSoon: rows.filter((row) => row.dueInDays !== null && row.dueInDays <= 30 && row.status === 'active').length,
    },
  };
});

catalogRouter.post('/api/agreements', async (req, { body }) => {
  requireRole(req, 'dispatcher');
  const customer = requireRecord('customers', str(body.customerId, 'customerId', { required: true }), 'Customer');
  const frequency = oneOf(body.frequency, 'frequency', Object.keys(FREQUENCIES), 'semiannual');
  const startsAt = isoDate(body.startsAt, 'startsAt') || new Date().toISOString();

  const agreement = {
    id: uid(),
    number: nextNumber('SA', table('agreements').map((row) => row.number), 500),
    customerId: customer.id,
    propertyId: body.propertyId || db().properties.find((p) => p.customerId === customer.id)?.id || null,
    planName: str(body.planName, 'planName', { max: 120 }) || 'Comfort Club',
    frequency,
    visitsPerYear: Math.round(12 / FREQUENCIES[frequency]),
    annualPriceCents: Math.round(num(body.annualPriceCents, 'annualPriceCents', { fallback: 0, min: 0, max: 100000000 })),
    billingCycle: oneOf(body.billingCycle, 'billingCycle', ['monthly', 'annual'], 'annual'),
    discountPercent: num(body.discountPercent, 'discountPercent', { fallback: 15, min: 0, max: 100 }),
    benefits: list(body.benefits, 'benefits', (benefit) => str(benefit, 'benefit', { max: 200 })),
    status: 'active',
    startsAt,
    renewsAt: addMonths(startsAt, 12),
    nextServiceDate: isoDate(body.nextServiceDate, 'nextServiceDate') || addMonths(startsAt, FREQUENCIES[frequency]),
    lastServiceDate: null,
    automationLog: [],
    createdAt: new Date().toISOString(),
  };
  insert('agreements', agreement);
  logActivity('agreement.created', `${customer.name} joined ${agreement.planName}`, { customerId: customer.id });
  return { agreement };
});

catalogRouter.patch('/api/agreements/:id', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const existing = requireRecord('agreements', params.id, 'Agreement');
  const patch = {};
  if (body.status !== undefined) patch.status = oneOf(body.status, 'status', ['active', 'paused', 'cancelled', 'expired']);
  if (body.nextServiceDate !== undefined) patch.nextServiceDate = isoDate(body.nextServiceDate, 'nextServiceDate');
  if (body.planName !== undefined) patch.planName = str(body.planName, 'planName', { max: 120 });
  if (body.annualPriceCents !== undefined) patch.annualPriceCents = Math.round(num(body.annualPriceCents, 'annualPriceCents', { min: 0, max: 100000000 }));
  if (body.benefits !== undefined) patch.benefits = list(body.benefits, 'benefits', (benefit) => str(benefit, 'benefit', { max: 200 }));
  return { agreement: update('agreements', existing.id, patch) };
});

/** Turn a due maintenance visit into an actual unscheduled work order. */
catalogRouter.post('/api/agreements/:id/generate-visit', async (req, { params }) => {
  const user = requireRole(req, 'dispatcher');
  const agreement = requireRecord('agreements', params.id, 'Agreement');
  const customer = requireRecord('customers', agreement.customerId, 'Customer');
  const config = settings();

  const job = {
    id: uid(),
    number: nextNumber('WO', table('jobs').map((row) => row.number), 3000),
    customerId: customer.id,
    propertyId: agreement.propertyId,
    agreementId: agreement.id,
    title: `${agreement.planName} maintenance visit`,
    description: `Scheduled maintenance included in the ${agreement.planName} agreement.`,
    jobType: 'Maintenance',
    priority: 'normal',
    status: 'unscheduled',
    scheduledStart: null,
    durationMinutes: 90,
    assignedTo: [],
    skillsRequired: ['hvac-service'],
    lineItems: [],
    taxRate: config.billing.taxRate,
    discount: agreement.discountPercent ? { type: 'percent', value: agreement.discountPercent, reason: agreement.planName } : null,
    checklist: [
      'Replace air filter',
      'Check refrigerant charge',
      'Clean condenser coil',
      'Inspect electrical connections',
      'Test thermostat calibration',
      'Flush condensate drain',
    ].map((text) => ({ id: uid(), text, done: false })),
    timeEntries: [],
    notes: [],
    photos: [],
    automationLog: [],
    createdBy: user.id,
    createdAt: new Date().toISOString(),
    completedAt: null,
  };
  insert('jobs', job);

  update('agreements', agreement.id, {
    lastServiceDate: agreement.nextServiceDate,
    nextServiceDate: addMonths(agreement.nextServiceDate || new Date().toISOString(), FREQUENCIES[agreement.frequency] || 6),
  });
  logActivity('agreement.visit', `Generated ${job.number} from ${agreement.planName}`, { customerId: customer.id, jobId: job.id });
  return { jobId: job.id, number: job.number };
});
