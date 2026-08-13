import { db, table, save, find } from './db.js';
import { uid } from './lib/id.js';
import { computeTotals, invoiceBalance, invoiceStatus, daysOverdue, agingBucket } from './lib/pricing.js';
import { buildProfile } from './lib/segments.js';
import { defaultSettings } from './lib/defaults.js';

/**
 * Read-model layer. Records are stored normalized (a job holds a customerId, not
 * a customer), but every screen needs names, addresses, and money totals. These
 * helpers do that join in one place so the API and the reports can never disagree
 * about what a job's total is.
 */

export function settings() {
  const data = db();
  if (!data.settings) {
    data.settings = defaultSettings();
    save();
  }
  return data.settings;
}

export const byId = (name) => new Map(table(name).map((row) => [row.id, row]));

export function logActivity(type, message, meta = {}) {
  const entry = {
    id: uid(),
    type,
    message,
    ...meta,
    at: new Date().toISOString(),
  };
  const activity = table('activity');
  activity.unshift(entry);
  // Unbounded activity would grow the JSON file forever; 500 entries is plenty
  // for the dashboard feed and record timelines.
  if (activity.length > 500) activity.length = 500;
  save();
  return entry;
}

export function customerContext(customerId) {
  const data = db();
  return {
    jobs: data.jobs.filter((job) => job.customerId === customerId),
    invoices: data.invoices.filter((invoice) => invoice.customerId === customerId).map(hydrateInvoice),
    estimates: data.estimates.filter((estimate) => estimate.customerId === customerId).map(hydrateEstimate),
    agreements: data.agreements.filter((agreement) => agreement.customerId === customerId),
    properties: data.properties.filter((property) => property.customerId === customerId),
    assets: data.assets.filter((asset) => asset.customerId === customerId),
  };
}

export function hydrateCustomer(customer, context) {
  const ctx = context || customerContext(customer.id);
  const profile = buildProfile(customer, ctx);
  const lastJob = ctx.jobs
    .filter((job) => job.scheduledStart)
    .sort((a, b) => new Date(b.scheduledStart) - new Date(a.scheduledStart))[0];
  const nextJob = ctx.jobs
    .filter((job) => job.scheduledStart && new Date(job.scheduledStart) > new Date() && job.status !== 'cancelled')
    .sort((a, b) => new Date(a.scheduledStart) - new Date(b.scheduledStart))[0];

  return {
    ...customer,
    metrics: {
      lifetimeValueCents: profile.lifetimeValue * 100,
      openBalanceCents: ctx.invoices.reduce((total, invoice) => total + Math.max(0, invoice.balanceCents || 0), 0),
      jobCount: profile.jobCount,
      propertyCount: ctx.properties.length,
      lastServiceAt: profile.lastServiceAt,
      daysSinceService: profile.daysSinceService === 99999 ? null : profile.daysSinceService,
      hasAgreement: profile.hasAgreement,
      openEstimates: ctx.estimates.filter((estimate) => ['draft', 'sent'].includes(estimate.status)).length,
    },
    primaryProperty: ctx.properties[0] || null,
    lastJob: lastJob ? { id: lastJob.id, number: lastJob.number, title: lastJob.title, at: lastJob.scheduledStart, status: lastJob.status } : null,
    nextJob: nextJob ? { id: nextJob.id, number: nextJob.number, title: nextJob.title, at: nextJob.scheduledStart, status: nextJob.status } : null,
  };
}

export function hydrateJob(job) {
  const data = db();
  const customer = data.customers.find((item) => item.id === job.customerId);
  const property = data.properties.find((item) => item.id === job.propertyId);
  const technicians = (job.assignedTo || [])
    .map((userId) => data.users.find((user) => user.id === userId))
    .filter(Boolean)
    .map((user) => ({ id: user.id, name: user.name, color: user.color, phone: user.phone }));

  const totals = computeTotals(job.lineItems, {
    taxRate: job.taxRate ?? settings().billing.taxRate,
    discount: job.discount,
  });
  const loggedMinutes = (job.timeEntries || []).reduce((total, entry) => total + (entry.minutes || 0), 0);

  return {
    ...job,
    customerName: customer?.name || 'Unknown customer',
    customerPhone: customer?.phone || '',
    customerEmail: customer?.email || '',
    property: property
      ? { id: property.id, label: property.label, address: property.address, location: property.location, gateCode: property.gateCode }
      : null,
    location: property?.location || null,
    technicians,
    totals,
    loggedMinutes,
    invoiceId: data.invoices.find((invoice) => invoice.jobId === job.id)?.id || null,
  };
}

export function hydrateEstimate(estimate) {
  const data = db();
  const customer = data.customers.find((item) => item.id === estimate.customerId);
  const totals = computeTotals(estimate.lineItems, {
    taxRate: estimate.taxRate ?? settings().billing.taxRate,
    discount: estimate.discount,
  });
  const expired =
    estimate.status === 'sent' && estimate.validUntil && new Date(estimate.validUntil) < new Date();
  return {
    ...estimate,
    status: expired ? 'expired' : estimate.status,
    customerName: customer?.name || 'Unknown customer',
    customerEmail: customer?.email || '',
    totals,
    totalCents: totals.total,
    convertedJobId: data.jobs.find((job) => job.estimateId === estimate.id)?.id || null,
  };
}

export function hydrateInvoice(invoice) {
  const data = db();
  const customer = data.customers.find((item) => item.id === invoice.customerId);
  const figures = invoiceBalance(invoice);
  const status = invoiceStatus(invoice);
  const overdueDays = status === 'overdue' || (figures.balance > 0 && invoice.dueDate) ? daysOverdue(invoice) : 0;
  return {
    ...invoice,
    status,
    customerName: customer?.name || 'Unknown customer',
    customerEmail: customer?.email || '',
    totals: figures,
    totalCents: figures.total,
    paidCents: figures.paid,
    balanceCents: figures.balance,
    daysOverdue: overdueDays,
    agingBucket: agingBucket(overdueDays),
  };
}

/**
 * The technician shape the routing/dispatch engine expects, including the stops
 * already on their board for that day so insertion costs are realistic.
 */
export function technicianForDispatch(user, dateISO) {
  const data = db();
  const day = dateISO.slice(0, 10);
  const shop = settings().company.location;

  const existingStops = data.jobs
    .filter(
      (job) =>
        (job.assignedTo || []).includes(user.id) &&
        job.scheduledStart &&
        job.scheduledStart.slice(0, 10) === day &&
        !['cancelled', 'completed', 'invoiced'].includes(job.status),
    )
    .sort((a, b) => new Date(a.scheduledStart) - new Date(b.scheduledStart))
    .map((job) => jobAsStop(job))
    .filter((stop) => stop.location);

  return {
    id: user.id,
    name: user.name,
    skills: user.skills || [],
    homeLocation: user.startFromHome && user.homeLocation ? user.homeLocation : shop,
    startLocation: user.startFromHome && user.homeLocation ? user.homeLocation : shop,
    endLocation: user.returnToShop === false ? null : shop,
    startMinutes: user.startMinutes ?? null,
    endMinutes: user.endMinutes ?? null,
    existingStops,
  };
}

export function jobAsStop(job) {
  const property = db().properties.find((item) => item.id === job.propertyId);
  return {
    id: job.id,
    number: job.number,
    title: job.title,
    customerId: job.customerId,
    location: property?.location || null,
    address: property?.address || null,
    durationMinutes: job.durationMinutes || settings().business.defaultJobMinutes,
    priority: job.priority || 'normal',
    windowStart: job.windowStart || null,
    windowEnd: job.windowEnd || null,
    skillsRequired: job.skillsRequired || [],
    status: job.status,
  };
}

/** Recompute and cache balance on invoices, so segment rules can read it cheaply. */
export function refreshInvoiceCache(invoice) {
  const figures = invoiceBalance(invoice);
  invoice.balanceCents = figures.balance;
  invoice.totalCents = figures.total;
  invoice.status = invoiceStatus(invoice);
  save();
  return invoice;
}

export const requireRecord = (collection, id, label) => {
  const record = find(collection, id);
  if (!record) {
    const error = new Error(`${label || collection} not found`);
    error.status = 404;
    throw error;
  }
  return record;
};
