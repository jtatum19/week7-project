import { Router, notFound, badRequest } from '../lib/http.js';
import { db, table, insert, update, remove, find } from '../db.js';
import { uid } from '../lib/id.js';
import { requireUser, requireRole } from '../lib/auth.js';
import { str, num, bool, list, oneOf, email as emailField, isoDate, normalizePhone } from '../lib/validate.js';
import { hydrateCustomer, customerContext, logActivity, requireRecord } from '../services.js';

export const crmRouter = new Router();

const CUSTOMER_TYPES = ['residential', 'commercial'];
const CUSTOMER_STATUSES = ['lead', 'active', 'inactive'];

const address = (input = {}) => ({
  line1: str(input.line1, 'address.line1', { max: 200 }),
  line2: str(input.line2, 'address.line2', { max: 200 }),
  city: str(input.city, 'address.city', { max: 120 }),
  state: str(input.state, 'address.state', { max: 60 }),
  postalCode: str(input.postalCode, 'address.postalCode', { max: 20 }),
});

const location = (input) => {
  if (!input || input.lat === undefined || input.lat === null || input.lat === '') return null;
  return {
    lat: num(input.lat, 'location.lat', { min: -90, max: 90, required: true }),
    lng: num(input.lng, 'location.lng', { min: -180, max: 180, required: true }),
  };
};

// ── Customers ──────────────────────────────────────────────────────────────

crmRouter.get('/api/customers', (req, { query }) => {
  requireUser(req);
  const search = String(query.get('q') || '').trim().toLowerCase();
  const status = query.get('status');
  const type = query.get('type');
  const tag = query.get('tag');
  const digits = normalizePhone(search);

  let rows = table('customers');
  if (status) rows = rows.filter((row) => row.status === status);
  if (type) rows = rows.filter((row) => row.type === type);
  if (tag) rows = rows.filter((row) => (row.tags || []).includes(tag));
  if (search) {
    rows = rows.filter((row) => {
      const haystack = [row.name, row.company, row.email, row.notes].filter(Boolean).join(' ').toLowerCase();
      const phoneMatch = digits.length >= 4 && normalizePhone(row.phone).includes(digits);
      return haystack.includes(search) || phoneMatch;
    });
  }

  const sort = query.get('sort') || 'name';
  const hydrated = rows.map((row) => hydrateCustomer(row));
  hydrated.sort((a, b) => {
    if (sort === 'value') return b.metrics.lifetimeValueCents - a.metrics.lifetimeValueCents;
    if (sort === 'recent') return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    if (sort === 'balance') return b.metrics.openBalanceCents - a.metrics.openBalanceCents;
    return String(a.name).localeCompare(String(b.name));
  });

  const limit = num(query.get('limit'), 'limit', { fallback: 200, min: 1, max: 1000 });
  return { customers: hydrated.slice(0, limit), total: hydrated.length };
});

function customerPayload(body, existing = {}) {
  const name = str(body.name ?? existing.name, 'name', { required: true, max: 200 });
  return {
    name,
    firstName: str(body.firstName ?? existing.firstName, 'firstName', { max: 80 }) || name.split(' ')[0],
    company: str(body.company ?? existing.company, 'company', { max: 200 }),
    type: oneOf(body.type ?? existing.type, 'type', CUSTOMER_TYPES, 'residential'),
    status: oneOf(body.status ?? existing.status, 'status', CUSTOMER_STATUSES, 'active'),
    email: emailField(body.email ?? existing.email, 'email'),
    phone: str(body.phone ?? existing.phone, 'phone', { max: 40 }),
    altPhone: str(body.altPhone ?? existing.altPhone, 'altPhone', { max: 40 }),
    billingAddress: address(body.billingAddress ?? existing.billingAddress),
    tags: list(body.tags ?? existing.tags, 'tags', (tag) => str(tag, 'tag', { max: 40 })),
    source: str(body.source ?? existing.source, 'source', { max: 80 }),
    notes: str(body.notes ?? existing.notes, 'notes', { max: 5000 }),
    marketingOptIn: bool(body.marketingOptIn ?? existing.marketingOptIn, true),
    preferredContact: oneOf(body.preferredContact ?? existing.preferredContact, 'preferredContact', ['email', 'phone', 'text'], 'email'),
    paymentTermsDays: num(body.paymentTermsDays ?? existing.paymentTermsDays, 'paymentTermsDays', { fallback: 15, min: 0, max: 180 }),
    taxExempt: bool(body.taxExempt ?? existing.taxExempt, false),
  };
}

crmRouter.post('/api/customers', async (req, { body }) => {
  requireUser(req);
  const customer = {
    id: uid(),
    ...customerPayload(body),
    createdAt: new Date().toISOString(),
  };
  insert('customers', customer);

  // A customer is nearly always created together with the address being serviced.
  if (body.property) {
    insert('properties', {
      id: uid(),
      customerId: customer.id,
      label: str(body.property.label, 'property.label', { max: 120 }) || 'Primary',
      address: address(body.property.address || body.billingAddress),
      location: location(body.property.location),
      gateCode: str(body.property.gateCode, 'property.gateCode', { max: 60 }),
      notes: str(body.property.notes, 'property.notes', { max: 2000 }),
      createdAt: new Date().toISOString(),
    });
  }

  logActivity('customer.created', `New customer ${customer.name}`, { customerId: customer.id });
  return { customer: hydrateCustomer(customer) };
});

crmRouter.get('/api/customers/:id', (req, { params }) => {
  requireUser(req);
  const customer = requireRecord('customers', params.id, 'Customer');
  const context = customerContext(customer.id);
  return {
    customer: hydrateCustomer(customer, context),
    properties: context.properties,
    assets: context.assets,
    jobs: context.jobs.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)),
    invoices: context.invoices,
    estimates: context.estimates,
    agreements: context.agreements,
    emails: table('emails')
      .filter((mail) => mail.customerId === customer.id)
      .slice(-25)
      .reverse()
      .map(({ html, ...rest }) => rest),
  };
});

crmRouter.patch('/api/customers/:id', async (req, { params, body }) => {
  requireUser(req);
  const existing = requireRecord('customers', params.id, 'Customer');
  const updated = update('customers', params.id, customerPayload(body, existing));
  return { customer: hydrateCustomer(updated) };
});

crmRouter.delete('/api/customers/:id', (req, { params }) => {
  requireRole(req, 'admin');
  const customer = requireRecord('customers', params.id, 'Customer');
  const data = db();
  // Refuse rather than silently orphan financial records.
  const openWork = data.jobs.filter(
    (job) => job.customerId === customer.id && !['completed', 'invoiced', 'cancelled'].includes(job.status),
  );
  if (openWork.length) {
    throw badRequest(`${customer.name} has ${openWork.length} open work order(s). Close or cancel them first.`);
  }
  const unpaid = data.invoices.filter(
    (invoice) => invoice.customerId === customer.id && (invoice.balanceCents || 0) > 0 && invoice.status !== 'void',
  );
  if (unpaid.length) {
    throw badRequest(`${customer.name} has ${unpaid.length} unpaid invoice(s) and cannot be deleted.`);
  }

  for (const property of data.properties.filter((item) => item.customerId === customer.id)) {
    remove('properties', property.id);
  }
  for (const asset of data.assets.filter((item) => item.customerId === customer.id)) {
    remove('assets', asset.id);
  }
  remove('customers', customer.id);
  logActivity('customer.deleted', `Deleted customer ${customer.name}`, {});
  return { deleted: true };
});

// ── Properties (service locations) ─────────────────────────────────────────

crmRouter.post('/api/customers/:id/properties', async (req, { params, body }) => {
  requireUser(req);
  requireRecord('customers', params.id, 'Customer');
  const property = {
    id: uid(),
    customerId: params.id,
    label: str(body.label, 'label', { max: 120 }) || 'Service location',
    address: address(body.address),
    location: location(body.location),
    gateCode: str(body.gateCode, 'gateCode', { max: 60 }),
    accessNotes: str(body.accessNotes, 'accessNotes', { max: 2000 }),
    notes: str(body.notes, 'notes', { max: 2000 }),
    squareFeet: num(body.squareFeet, 'squareFeet', { fallback: 0, min: 0, max: 1000000 }),
    yearBuilt: num(body.yearBuilt, 'yearBuilt', { fallback: 0, min: 0, max: 2200 }),
    createdAt: new Date().toISOString(),
  };
  return { property: insert('properties', property) };
});

crmRouter.patch('/api/properties/:id', async (req, { params, body }) => {
  requireUser(req);
  const existing = requireRecord('properties', params.id, 'Property');
  const patch = {};
  if (body.label !== undefined) patch.label = str(body.label, 'label', { max: 120 });
  if (body.address !== undefined) patch.address = address(body.address);
  if (body.location !== undefined) patch.location = location(body.location);
  if (body.gateCode !== undefined) patch.gateCode = str(body.gateCode, 'gateCode', { max: 60 });
  if (body.accessNotes !== undefined) patch.accessNotes = str(body.accessNotes, 'accessNotes', { max: 2000 });
  if (body.notes !== undefined) patch.notes = str(body.notes, 'notes', { max: 2000 });
  return { property: update('properties', existing.id, patch) };
});

crmRouter.delete('/api/properties/:id', (req, { params }) => {
  requireRole(req, 'dispatcher');
  const property = requireRecord('properties', params.id, 'Property');
  const attached = db().jobs.filter((job) => job.propertyId === property.id);
  if (attached.length) throw badRequest(`This location is referenced by ${attached.length} work order(s).`);
  remove('properties', property.id);
  return { deleted: true };
});

// ── Equipment / assets ─────────────────────────────────────────────────────

crmRouter.get('/api/assets', (req, { query }) => {
  requireUser(req);
  const customerId = query.get('customerId');
  const rows = customerId ? table('assets').filter((asset) => asset.customerId === customerId) : table('assets');
  return { assets: rows };
});

crmRouter.post('/api/assets', async (req, { body }) => {
  requireUser(req);
  const property = requireRecord('properties', str(body.propertyId, 'propertyId', { required: true }), 'Property');
  const asset = {
    id: uid(),
    customerId: property.customerId,
    propertyId: property.id,
    type: str(body.type, 'type', { required: true, max: 80 }),
    make: str(body.make, 'make', { max: 80 }),
    model: str(body.model, 'model', { max: 80 }),
    serial: str(body.serial, 'serial', { max: 120 }),
    installedAt: isoDate(body.installedAt, 'installedAt'),
    warrantyExpiresAt: isoDate(body.warrantyExpiresAt, 'warrantyExpiresAt'),
    filterSize: str(body.filterSize, 'filterSize', { max: 40 }),
    tonnage: str(body.tonnage, 'tonnage', { max: 20 }),
    location: str(body.location, 'location', { max: 120 }),
    notes: str(body.notes, 'notes', { max: 2000 }),
    createdAt: new Date().toISOString(),
  };
  return { asset: insert('assets', asset) };
});

crmRouter.patch('/api/assets/:id', async (req, { params, body }) => {
  requireUser(req);
  requireRecord('assets', params.id, 'Equipment');
  const patch = {};
  for (const field of ['type', 'make', 'model', 'serial', 'filterSize', 'tonnage', 'location', 'notes']) {
    if (body[field] !== undefined) patch[field] = str(body[field], field, { max: 2000 });
  }
  for (const field of ['installedAt', 'warrantyExpiresAt']) {
    if (body[field] !== undefined) patch[field] = isoDate(body[field], field);
  }
  return { asset: update('assets', params.id, patch) };
});

crmRouter.delete('/api/assets/:id', (req, { params }) => {
  requireUser(req);
  requireRecord('assets', params.id, 'Equipment');
  remove('assets', params.id);
  return { deleted: true };
});
