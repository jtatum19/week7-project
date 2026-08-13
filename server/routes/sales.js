import { Router, badRequest } from '../lib/http.js';
import { db, table, insert, update, remove } from '../db.js';
import { uid, nextNumber } from '../lib/id.js';
import { requireUser, requireRole } from '../lib/auth.js';
import { str, num, oneOf, isoDate, list, bool } from '../lib/validate.js';
import { normalizeLineItems, normalizeDiscount } from '../lib/lineitems.js';
import { computeTotals, estimateDuration } from '../lib/pricing.js';
import { PAYMENT_METHODS } from '../lib/defaults.js';
import {
  hydrateEstimate,
  hydrateInvoice,
  hydrateJob,
  logActivity,
  requireRecord,
  settings,
  refreshInvoiceCache,
} from '../services.js';
import { queueEmail, sendEmail } from '../lib/email.js';
import { render, wrapEmail, buildMergeContext, EMAIL_TEMPLATES } from '../lib/templates.js';

export const salesRouter = new Router();

const addDays = (days, from = new Date()) => {
  const date = new Date(from);
  date.setDate(date.getDate() + days);
  return date.toISOString();
};

const template = (id) => EMAIL_TEMPLATES.find((item) => item.id === id);

// ── Estimates ──────────────────────────────────────────────────────────────

salesRouter.get('/api/estimates', (req, { query }) => {
  requireUser(req);
  let rows = table('estimates').map(hydrateEstimate);
  const status = query.get('status');
  const customerId = query.get('customerId');
  const search = String(query.get('q') || '').toLowerCase().trim();
  if (status) rows = rows.filter((row) => status.split(',').includes(row.status));
  if (customerId) rows = rows.filter((row) => row.customerId === customerId);
  if (search) {
    rows = rows.filter((row) => `${row.number} ${row.title} ${row.customerName}`.toLowerCase().includes(search));
  }
  rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return { estimates: rows, total: rows.length };
});

salesRouter.get('/api/estimates/:id', (req, { params }) => {
  requireUser(req);
  return { estimate: hydrateEstimate(requireRecord('estimates', params.id, 'Estimate')) };
});

salesRouter.post('/api/estimates', async (req, { body }) => {
  const user = requireRole(req, 'dispatcher');
  const customer = requireRecord('customers', str(body.customerId, 'customerId', { required: true }), 'Customer');
  const config = settings();

  const estimate = {
    id: uid(),
    number: nextNumber('EST', table('estimates').map((row) => row.number), 1000),
    customerId: customer.id,
    propertyId: body.propertyId || db().properties.find((p) => p.customerId === customer.id)?.id || null,
    title: str(body.title, 'title', { required: true, max: 200 }),
    summary: str(body.summary, 'summary', { max: 5000 }),
    status: 'draft',
    lineItems: normalizeLineItems(body.lineItems),
    taxRate: customer.taxExempt ? 0 : num(body.taxRate, 'taxRate', { fallback: config.billing.taxRate, min: 0, max: 30 }),
    discount: normalizeDiscount(body.discount),
    // Good-better-best options are how estimates actually close in this trade.
    optionGroups: list(body.optionGroups, 'optionGroups', (group) => ({
      id: uid(),
      name: str(group.name, 'optionGroups[].name', { required: true, max: 120 }),
      selected: bool(group.selected, false),
      lineItems: normalizeLineItems(group.lineItems),
    })),
    validUntil: isoDate(body.validUntil, 'validUntil') || addDays(config.billing.estimateValidDays),
    terms: str(body.terms, 'terms', { max: 5000 }) || config.billing.invoiceFooter,
    depositPercent: num(body.depositPercent, 'depositPercent', { fallback: config.billing.depositPercent, min: 0, max: 100 }),
    automationLog: [],
    createdBy: user.id,
    createdAt: new Date().toISOString(),
    sentAt: null,
    decidedAt: null,
  };

  insert('estimates', estimate);
  logActivity('estimate.created', `${estimate.number} drafted for ${customer.name}`, {
    customerId: customer.id,
    estimateId: estimate.id,
  });
  return { estimate: hydrateEstimate(estimate) };
});

salesRouter.patch('/api/estimates/:id', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const existing = requireRecord('estimates', params.id, 'Estimate');
  if (['approved', 'declined'].includes(existing.status)) {
    throw badRequest(`This estimate was already ${existing.status} and can no longer be edited.`);
  }
  const patch = {};
  if (body.title !== undefined) patch.title = str(body.title, 'title', { required: true, max: 200 });
  if (body.summary !== undefined) patch.summary = str(body.summary, 'summary', { max: 5000 });
  if (body.lineItems !== undefined) patch.lineItems = normalizeLineItems(body.lineItems);
  if (body.discount !== undefined) patch.discount = normalizeDiscount(body.discount);
  if (body.taxRate !== undefined) patch.taxRate = num(body.taxRate, 'taxRate', { min: 0, max: 30 });
  if (body.validUntil !== undefined) patch.validUntil = isoDate(body.validUntil, 'validUntil');
  if (body.terms !== undefined) patch.terms = str(body.terms, 'terms', { max: 5000 });
  return { estimate: hydrateEstimate(update('estimates', existing.id, patch)) };
});

salesRouter.post('/api/estimates/:id/send', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const estimate = requireRecord('estimates', params.id, 'Estimate');
  const customer = requireRecord('customers', estimate.customerId, 'Customer');
  if (!customer.email) throw badRequest(`${customer.name} has no email address on file.`);

  const config = settings();
  const hydrated = hydrateEstimate(estimate);
  const tpl = template('tpl-estimate');
  const context = buildMergeContext({ company: config.company, customer, estimate: hydrated });
  const bodyHtml = str(body.body, 'body', { max: 50000 }) || tpl.body;
  const subject = str(body.subject, 'subject', { max: 300 }) || tpl.subject;

  const mail = queueEmail({
    to: customer.email,
    toName: customer.name,
    subject: render(subject, context),
    html: wrapEmail(config.company, render(bodyHtml, context) + renderDocumentTable(hydrated), { transactional: true }),
    kind: 'transactional',
    customerId: customer.id,
    relatedType: 'estimate',
    relatedId: estimate.id,
  });
  await sendEmail(mail, config, { baseUrl: config.company.appUrl });

  const updated = update('estimates', estimate.id, {
    status: estimate.status === 'draft' ? 'sent' : estimate.status,
    sentAt: new Date().toISOString(),
  });
  logActivity('estimate.sent', `${estimate.number} emailed to ${customer.email}`, {
    customerId: customer.id,
    estimateId: estimate.id,
  });
  return { estimate: hydrateEstimate(updated), email: { id: mail.id, to: mail.to, status: mail.status } };
});

salesRouter.post('/api/estimates/:id/decision', async (req, { params, body }) => {
  requireUser(req);
  const estimate = requireRecord('estimates', params.id, 'Estimate');
  const decision = oneOf(body.decision, 'decision', ['approved', 'declined']);
  if (['approved', 'declined'].includes(estimate.status)) {
    throw badRequest(`This estimate was already ${estimate.status}.`);
  }

  const patch = { status: decision, decidedAt: new Date().toISOString() };
  if (decision === 'approved' && body.signature) {
    patch.signature = {
      name: str(body.signature.name, 'signature.name', { required: true, max: 120 }),
      signedAt: new Date().toISOString(),
      image: str(body.signature.image, 'signature.image', { max: 500000 }),
    };
  }
  if (decision === 'declined') patch.declineReason = str(body.reason, 'reason', { max: 1000 });

  const updated = update('estimates', estimate.id, patch);
  logActivity(`estimate.${decision}`, `${estimate.number} ${decision}`, {
    customerId: estimate.customerId,
    estimateId: estimate.id,
  });
  return { estimate: hydrateEstimate(updated) };
});

/** Approved estimate → work order, carrying the priced scope across. */
salesRouter.post('/api/estimates/:id/convert', async (req, { params, body }) => {
  const user = requireRole(req, 'dispatcher');
  const estimate = requireRecord('estimates', params.id, 'Estimate');
  if (estimate.status === 'declined') throw badRequest('A declined estimate cannot be converted.');

  const existing = db().jobs.find((job) => job.estimateId === estimate.id);
  if (existing) throw badRequest(`Already converted to work order ${existing.number}.`);

  // Selected option group lines are appended to the base scope.
  const selectedOptions = (estimate.optionGroups || []).filter((group) => group.selected);
  const lineItems = [...estimate.lineItems, ...selectedOptions.flatMap((group) => group.lineItems)];

  const scheduledStart = isoDate(body.scheduledStart, 'scheduledStart');
  const job = {
    id: uid(),
    number: nextNumber('WO', table('jobs').map((row) => row.number), 3000),
    customerId: estimate.customerId,
    propertyId: estimate.propertyId,
    estimateId: estimate.id,
    title: estimate.title,
    description: estimate.summary,
    jobType: str(body.jobType, 'jobType', { max: 80 }) || 'Installation',
    priority: oneOf(body.priority, 'priority', ['emergency', 'high', 'normal', 'low'], 'normal'),
    status: scheduledStart ? 'scheduled' : 'unscheduled',
    scheduledStart,
    durationMinutes: estimateDuration(lineItems, settings().business.defaultJobMinutes),
    assignedTo: list(body.assignedTo, 'assignedTo', (id) => str(id, 'assignedTo[]')),
    skillsRequired: list(body.skillsRequired, 'skillsRequired', (skill) => str(skill, 'skill')),
    lineItems,
    taxRate: estimate.taxRate,
    discount: estimate.discount,
    checklist: [],
    timeEntries: [],
    notes: [],
    photos: [],
    automationLog: [],
    createdBy: user.id,
    createdAt: new Date().toISOString(),
    completedAt: null,
  };
  insert('jobs', job);
  if (estimate.status !== 'approved') update('estimates', estimate.id, { status: 'approved', decidedAt: new Date().toISOString() });

  logActivity('estimate.converted', `${estimate.number} → work order ${job.number}`, {
    customerId: estimate.customerId,
    estimateId: estimate.id,
    jobId: job.id,
  });
  return { job: hydrateJob(job), estimate: hydrateEstimate(requireRecord('estimates', estimate.id)) };
});

salesRouter.delete('/api/estimates/:id', (req, { params }) => {
  requireRole(req, 'admin');
  const estimate = requireRecord('estimates', params.id, 'Estimate');
  remove('estimates', estimate.id);
  return { deleted: true };
});

// ── Invoices ───────────────────────────────────────────────────────────────

salesRouter.get('/api/invoices', (req, { query }) => {
  requireUser(req);
  let rows = table('invoices').map(hydrateInvoice);
  const status = query.get('status');
  const customerId = query.get('customerId');
  const search = String(query.get('q') || '').toLowerCase().trim();
  if (status) rows = rows.filter((row) => status.split(',').includes(row.status));
  if (customerId) rows = rows.filter((row) => row.customerId === customerId);
  if (query.get('outstanding') === 'true') rows = rows.filter((row) => row.balanceCents > 0 && row.status !== 'void');
  if (search) rows = rows.filter((row) => `${row.number} ${row.customerName}`.toLowerCase().includes(search));
  rows.sort((a, b) => new Date(b.issuedAt || b.createdAt) - new Date(a.issuedAt || a.createdAt));
  return { invoices: rows, total: rows.length };
});

salesRouter.get('/api/invoices/:id', (req, { params }) => {
  requireUser(req);
  return { invoice: hydrateInvoice(requireRecord('invoices', params.id, 'Invoice')) };
});

salesRouter.post('/api/invoices', async (req, { body }) => {
  const user = requireRole(req, 'dispatcher');
  const config = settings();

  let job = null;
  let customerId = body.customerId;
  let lineItems = normalizeLineItems(body.lineItems);
  let taxRate = body.taxRate !== undefined ? num(body.taxRate, 'taxRate', { min: 0, max: 30 }) : config.billing.taxRate;
  let discount = normalizeDiscount(body.discount);

  if (body.jobId) {
    job = requireRecord('jobs', body.jobId, 'Work order');
    const already = db().invoices.find((invoice) => invoice.jobId === job.id && invoice.status !== 'void');
    if (already) throw badRequest(`${job.number} is already on invoice ${already.number}.`);
    customerId = job.customerId;
    // Billing the work as performed: the job's line items are the source of truth.
    if (!lineItems.length) lineItems = job.lineItems || [];
    taxRate = job.taxRate ?? taxRate;
    discount = discount || job.discount || null;
  }

  const customer = requireRecord('customers', str(customerId, 'customerId', { required: true }), 'Customer');
  if (!lineItems.length) throw badRequest('An invoice needs at least one line item.');

  const termsDays = num(body.paymentTermsDays, 'paymentTermsDays', {
    fallback: customer.paymentTermsDays ?? config.billing.paymentTermsDays,
    min: 0,
    max: 180,
  });

  const invoice = {
    id: uid(),
    number: nextNumber('INV', table('invoices').map((row) => row.number), 2000),
    customerId: customer.id,
    jobId: job?.id || null,
    propertyId: job?.propertyId || body.propertyId || null,
    status: 'draft',
    lineItems,
    taxRate: customer.taxExempt ? 0 : taxRate,
    discount,
    payments: [],
    notes: str(body.notes, 'notes', { max: 5000 }),
    footer: str(body.footer, 'footer', { max: 2000 }) || config.billing.invoiceFooter,
    issuedAt: new Date().toISOString(),
    dueDate: isoDate(body.dueDate, 'dueDate') || addDays(termsDays),
    paymentTermsDays: termsDays,
    automationLog: [],
    createdBy: user.id,
    createdAt: new Date().toISOString(),
  };

  insert('invoices', invoice);
  refreshInvoiceCache(invoice);
  if (job && job.status === 'completed') update('jobs', job.id, { status: 'invoiced' });

  logActivity('invoice.created', `${invoice.number} created for ${customer.name}`, {
    customerId: customer.id,
    invoiceId: invoice.id,
    jobId: job?.id,
  });
  return { invoice: hydrateInvoice(invoice) };
});

salesRouter.patch('/api/invoices/:id', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const invoice = requireRecord('invoices', params.id, 'Invoice');
  if (invoice.status === 'void') throw badRequest('A voided invoice cannot be edited.');
  if ((invoice.payments || []).length && body.lineItems !== undefined) {
    throw badRequest('This invoice has payments applied. Void it and reissue instead of editing the line items.');
  }
  const patch = {};
  if (body.lineItems !== undefined) patch.lineItems = normalizeLineItems(body.lineItems);
  if (body.discount !== undefined) patch.discount = normalizeDiscount(body.discount);
  if (body.taxRate !== undefined) patch.taxRate = num(body.taxRate, 'taxRate', { min: 0, max: 30 });
  if (body.dueDate !== undefined) patch.dueDate = isoDate(body.dueDate, 'dueDate');
  if (body.notes !== undefined) patch.notes = str(body.notes, 'notes', { max: 5000 });
  if (body.footer !== undefined) patch.footer = str(body.footer, 'footer', { max: 2000 });
  const updated = update('invoices', invoice.id, patch);
  return { invoice: hydrateInvoice(refreshInvoiceCache(updated)) };
});

salesRouter.post('/api/invoices/:id/send', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const invoice = requireRecord('invoices', params.id, 'Invoice');
  const customer = requireRecord('customers', invoice.customerId, 'Customer');
  if (!customer.email) throw badRequest(`${customer.name} has no email address on file.`);
  if (invoice.status === 'void') throw badRequest('A voided invoice cannot be sent.');

  const config = settings();
  const hydrated = hydrateInvoice(invoice);
  const tpl = template('tpl-invoice');
  const context = buildMergeContext({ company: config.company, customer, invoice: hydrated });

  const mail = queueEmail({
    to: customer.email,
    toName: customer.name,
    subject: render(str(body.subject, 'subject', { max: 300 }) || tpl.subject, context),
    html: wrapEmail(
      config.company,
      render(str(body.body, 'body', { max: 50000 }) || tpl.body, context) + renderDocumentTable(hydrated),
      { transactional: true },
    ),
    kind: 'transactional',
    customerId: customer.id,
    relatedType: 'invoice',
    relatedId: invoice.id,
  });
  await sendEmail(mail, config, { baseUrl: config.company.appUrl });

  const updated = update('invoices', invoice.id, {
    status: invoice.status === 'draft' ? 'sent' : invoice.status,
    sentAt: new Date().toISOString(),
  });
  logActivity('invoice.sent', `${invoice.number} emailed to ${customer.email}`, {
    customerId: customer.id,
    invoiceId: invoice.id,
  });
  return { invoice: hydrateInvoice(refreshInvoiceCache(updated)), email: { id: mail.id, status: mail.status } };
});

salesRouter.post('/api/invoices/:id/payments', async (req, { params, body }) => {
  const user = requireRole(req, 'dispatcher');
  const invoice = requireRecord('invoices', params.id, 'Invoice');
  if (invoice.status === 'void') throw badRequest('Cannot take payment on a voided invoice.');

  const hydrated = hydrateInvoice(invoice);
  const amountCents = Math.round(num(body.amountCents, 'amountCents', { required: true, min: 1, max: 100000000 }));
  if (amountCents > hydrated.balanceCents) {
    throw badRequest(
      `Payment of ${amountCents / 100} exceeds the remaining balance of ${hydrated.balanceCents / 100}.`,
    );
  }

  const payment = {
    id: uid(),
    amountCents,
    method: oneOf(body.method, 'method', PAYMENT_METHODS, 'card'),
    reference: str(body.reference, 'reference', { max: 120 }),
    note: str(body.note, 'note', { max: 500 }),
    receivedAt: isoDate(body.receivedAt, 'receivedAt') || new Date().toISOString(),
    recordedBy: user.id,
  };
  if (!Array.isArray(invoice.payments)) invoice.payments = [];
  invoice.payments.push(payment);
  update('invoices', invoice.id, { payments: invoice.payments });
  refreshInvoiceCache(invoice);

  logActivity('payment.received', `Payment of $${(amountCents / 100).toFixed(2)} on ${invoice.number}`, {
    customerId: invoice.customerId,
    invoiceId: invoice.id,
  });
  return { payment, invoice: hydrateInvoice(invoice) };
});

salesRouter.post('/api/invoices/:id/void', async (req, { params, body }) => {
  requireRole(req, 'admin');
  const invoice = requireRecord('invoices', params.id, 'Invoice');
  if ((invoice.payments || []).length) {
    throw badRequest('This invoice has payments applied. Refund them before voiding.');
  }
  const updated = update('invoices', invoice.id, {
    status: 'void',
    voidReason: str(body.reason, 'reason', { max: 1000 }),
    voidedAt: new Date().toISOString(),
  });
  // Release the work order so it can be re-billed correctly.
  if (invoice.jobId) {
    const job = db().jobs.find((item) => item.id === invoice.jobId);
    if (job && job.status === 'invoiced') update('jobs', job.id, { status: 'completed' });
  }
  logActivity('invoice.void', `${invoice.number} voided`, { customerId: invoice.customerId, invoiceId: invoice.id });
  return { invoice: hydrateInvoice(updated) };
});

/**
 * A plain HTML table of the document's lines, appended to outbound estimate and
 * invoice emails so the customer sees the detail without opening an attachment.
 */
function renderDocumentTable(document) {
  const escape = (value) =>
    String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const money = (cents) => `$${(cents / 100).toFixed(2)}`;
  const totals = document.totals || computeTotals(document.lineItems, { taxRate: document.taxRate, discount: document.discount });

  const rows = (document.lineItems || [])
    .map(
      (item) => `<tr>
        <td style="padding:8px 6px;border-bottom:1px solid #eef2f6;">${escape(item.name)}${
          item.description ? `<div style="color:#64748b;font-size:12px;">${escape(item.description)}</div>` : ''
        }</td>
        <td align="right" style="padding:8px 6px;border-bottom:1px solid #eef2f6;">${item.quantity}</td>
        <td align="right" style="padding:8px 6px;border-bottom:1px solid #eef2f6;">${money(item.unitPriceCents)}</td>
        <td align="right" style="padding:8px 6px;border-bottom:1px solid #eef2f6;">${money(item.quantity * item.unitPriceCents)}</td>
      </tr>`,
    )
    .join('');

  const line = (label, value, bold = false) =>
    `<tr><td colspan="3" align="right" style="padding:4px 6px;color:#64748b;">${label}</td>
     <td align="right" style="padding:4px 6px;${bold ? 'font-weight:700;font-size:16px;' : ''}">${value}</td></tr>`;

  return `
  <table cellpadding="0" cellspacing="0" width="100%" style="margin-top:22px;border-collapse:collapse;font-size:14px;">
    <thead><tr style="background:#f8fafc;">
      <th align="left" style="padding:8px 6px;color:#475569;font-size:12px;text-transform:uppercase;">Item</th>
      <th align="right" style="padding:8px 6px;color:#475569;font-size:12px;">Qty</th>
      <th align="right" style="padding:8px 6px;color:#475569;font-size:12px;">Rate</th>
      <th align="right" style="padding:8px 6px;color:#475569;font-size:12px;">Amount</th>
    </tr></thead>
    <tbody>${rows}</tbody>
    <tfoot>
      ${line('Subtotal', money(totals.subtotal))}
      ${totals.discountAmount ? line('Discount', `-${money(totals.discountAmount)}`) : ''}
      ${line(`Tax (${totals.taxRate}%)`, money(totals.tax))}
      ${line('Total', money(totals.total), true)}
      ${totals.paid ? line('Paid', `-${money(totals.paid)}`) : ''}
      ${totals.balance !== undefined && totals.paid ? line('Balance due', money(totals.balance), true) : ''}
    </tfoot>
  </table>`;
}
