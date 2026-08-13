import { escapeHtml } from './validate.js';
import { formatMoney } from './money.js';

/**
 * Merge-field rendering for emails and documents.
 *
 * Fields look like {{customer.firstName}} with an optional default:
 * {{customer.firstName|there}}. Values are HTML-escaped by default — customer
 * names and job notes are user-supplied, and an unescaped merge is how a CRM
 * ends up mailing broken markup (or worse) to its own customer list.
 */

const FIELD_RE = /\{\{\s*([\w.]+)\s*(?:\|\s*([^}]*))?\}\}/g;

function resolve(path, context) {
  return path.split('.').reduce((value, key) => (value == null ? undefined : value[key]), context);
}

export function render(template, context, { escape = true } = {}) {
  if (typeof template !== 'string') return '';
  return template.replace(FIELD_RE, (_match, path, fallback) => {
    let value = resolve(path, context);
    if (value === undefined || value === null || value === '') value = fallback ?? '';
    if (typeof value === 'number') value = String(value);
    if (Array.isArray(value)) value = value.join(', ');
    return escape ? escapeHtml(value) : String(value);
  });
}

/** Every merge field referenced by a template — used to warn about typos. */
export function usedFields(template) {
  const fields = new Set();
  String(template || '').replace(FIELD_RE, (_m, path) => fields.add(path));
  return [...fields];
}

export const MERGE_FIELDS = [
  { token: 'customer.firstName', description: "Customer's first name" },
  { token: 'customer.name', description: 'Full customer or company name' },
  { token: 'customer.email', description: 'Customer email address' },
  { token: 'customer.city', description: 'Customer city' },
  { token: 'customer.lastServiceDate', description: 'Date of last completed service' },
  { token: 'customer.lifetimeValue', description: 'Total paid to date' },
  { token: 'company.name', description: 'Your company name' },
  { token: 'company.phone', description: 'Your phone number' },
  { token: 'company.email', description: 'Your reply-to address' },
  { token: 'company.website', description: 'Your website' },
  { token: 'job.title', description: 'Work order title' },
  { token: 'job.scheduledDate', description: 'Scheduled date' },
  { token: 'job.arrivalWindow', description: 'Promised arrival window' },
  { token: 'job.technician', description: 'Assigned technician' },
  { token: 'invoice.number', description: 'Invoice number' },
  { token: 'invoice.total', description: 'Invoice total' },
  { token: 'invoice.balance', description: 'Amount still due' },
  { token: 'invoice.dueDate', description: 'Payment due date' },
  { token: 'estimate.number', description: 'Estimate number' },
  { token: 'estimate.total', description: 'Estimate total' },
];

const shell = (company, body, footer) => `<!doctype html>
<html><body style="margin:0;padding:0;background:#f4f6f8;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2933;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(16,24,40,.1);">
        <tr><td style="background:#0f4c81;padding:20px 28px;color:#fff;font-size:18px;font-weight:600;">${escapeHtml(company.name)}</td></tr>
        <tr><td style="padding:28px;font-size:15px;line-height:1.6;">${body}</td></tr>
        <tr><td style="padding:18px 28px;background:#f8fafc;color:#64748b;font-size:12px;line-height:1.5;border-top:1px solid #e2e8f0;">
          ${footer}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

/**
 * Wraps campaign body content in a responsive email shell. Uses table layout and
 * inline styles because that is still what renders reliably in Outlook and Gmail.
 */
export function wrapEmail(company, bodyHtml, { unsubscribeUrl = '#', transactional = false } = {}) {
  const address = [company.address?.line1, company.address?.city, company.address?.state, company.address?.postalCode]
    .filter(Boolean)
    .map(escapeHtml)
    .join(', ');

  // CAN-SPAM requires a physical address and an opt-out on commercial mail.
  // Transactional mail (receipts, appointment reminders) is exempt from opt-out
  // but we still show the address.
  const footer = transactional
    ? `${escapeHtml(company.name)} &middot; ${address}<br>${escapeHtml(company.phone || '')}`
    : `${escapeHtml(company.name)} &middot; ${address}<br>
       You are receiving this because you are a customer of ${escapeHtml(company.name)}.<br>
       <a href="${escapeHtml(unsubscribeUrl)}" style="color:#64748b;">Unsubscribe</a>`;

  return shell(company, bodyHtml, footer);
}

/** Built-in starting points so a new account isn't staring at a blank editor. */
export const EMAIL_TEMPLATES = [
  {
    id: 'tpl-maintenance-due',
    name: 'Maintenance reminder',
    category: 'campaign',
    subject: '{{customer.firstName|Neighbor}}, your system is due for service',
    body: `<p>Hi {{customer.firstName|there}},</p>
<p>Our records show it has been a while since we last serviced your equipment. Regular maintenance keeps efficiency up and prevents the kind of failure that always seems to happen on the hottest day of the year.</p>
<p><strong>Book now and save 15% on a full system tune-up.</strong></p>
<p><a href="{{company.website}}" style="display:inline-block;background:#0f4c81;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:600;">Schedule my tune-up</a></p>
<p>Or just reply to this email and we'll find a time that works.</p>
<p>&mdash; The team at {{company.name}}</p>`,
  },
  {
    id: 'tpl-winback',
    name: 'Win-back offer',
    category: 'campaign',
    subject: "We'd love to see you again, {{customer.firstName|friend}}",
    body: `<p>Hi {{customer.firstName|there}},</p>
<p>It's been a while since your last visit with {{company.name}}, and we'd like to earn your business back.</p>
<p>Here's <strong>$50 off</strong> your next service call &mdash; no strings, no expiration games.</p>
<p>Just mention code <strong>WELCOME50</strong> when you book.</p>
<p>Give us a call at {{company.phone}} whenever you're ready.</p>`,
  },
  {
    id: 'tpl-appointment-reminder',
    name: 'Appointment reminder',
    category: 'transactional',
    subject: 'Reminder: {{company.name}} visit on {{job.scheduledDate}}',
    body: `<p>Hi {{customer.firstName|there}},</p>
<p>This is a reminder of your upcoming appointment:</p>
<table cellpadding="6" style="border-collapse:collapse;font-size:14px;">
  <tr><td style="color:#64748b;">Service</td><td><strong>{{job.title}}</strong></td></tr>
  <tr><td style="color:#64748b;">Date</td><td><strong>{{job.scheduledDate}}</strong></td></tr>
  <tr><td style="color:#64748b;">Arrival window</td><td><strong>{{job.arrivalWindow}}</strong></td></tr>
  <tr><td style="color:#64748b;">Technician</td><td><strong>{{job.technician|To be assigned}}</strong></td></tr>
</table>
<p>Need to reschedule? Call us at {{company.phone}}.</p>`,
  },
  {
    id: 'tpl-invoice',
    name: 'Invoice delivery',
    category: 'transactional',
    subject: 'Invoice {{invoice.number}} from {{company.name}}',
    body: `<p>Hi {{customer.firstName|there}},</p>
<p>Thank you for your business. Your invoice <strong>{{invoice.number}}</strong> for <strong>{{invoice.total}}</strong> is attached below.</p>
<p>Amount due: <strong>{{invoice.balance}}</strong><br>Due date: <strong>{{invoice.dueDate}}</strong></p>
<p>Questions about this invoice? Reply to this email and we'll sort it out.</p>`,
  },
  {
    id: 'tpl-estimate',
    name: 'Estimate delivery',
    category: 'transactional',
    subject: 'Your estimate {{estimate.number}} from {{company.name}}',
    body: `<p>Hi {{customer.firstName|there}},</p>
<p>Thanks for having us out. Your estimate <strong>{{estimate.number}}</strong> totals <strong>{{estimate.total}}</strong>.</p>
<p>The pricing is good for 30 days. Reply to approve and we'll get you on the schedule.</p>`,
  },
  {
    id: 'tpl-review-request',
    name: 'Review request',
    category: 'transactional',
    subject: 'How did we do, {{customer.firstName|there}}?',
    body: `<p>Hi {{customer.firstName|there}},</p>
<p>Thanks for trusting {{company.name}} with {{job.title}}. If we did right by you, a quick review helps other neighbors find us.</p>
<p><a href="{{company.website}}" style="display:inline-block;background:#0f4c81;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:600;">Leave a review</a></p>
<p>And if anything fell short, reply to this email &mdash; it comes straight to us.</p>`,
  },
];

/** Context object handed to render() so all templates see the same field names. */
export function buildMergeContext({ company, customer, job, invoice, estimate, technician }) {
  return {
    company: {
      name: company?.name || '',
      phone: company?.phone || '',
      email: company?.email || '',
      website: company?.website || '',
    },
    customer: customer
      ? {
          name: customer.name || '',
          firstName: customer.firstName || String(customer.name || '').split(' ')[0],
          email: customer.email || '',
          city: customer.billingAddress?.city || customer.city || '',
          lastServiceDate: customer.lastServiceAt
            ? new Date(customer.lastServiceAt).toLocaleDateString('en-US')
            : '',
          lifetimeValue: formatMoney((customer.lifetimeValue || 0) * 100),
        }
      : {},
    job: job
      ? {
          title: job.title || '',
          scheduledDate: job.scheduledStart
            ? new Date(job.scheduledStart).toLocaleDateString('en-US', {
                weekday: 'long',
                month: 'long',
                day: 'numeric',
              })
            : '',
          arrivalWindow: job.arrivalWindow || '',
          technician: technician?.name || '',
        }
      : {},
    invoice: invoice
      ? {
          number: invoice.number || '',
          total: formatMoney(invoice.totalCents || 0),
          balance: formatMoney(invoice.balanceCents || 0),
          dueDate: invoice.dueDate ? new Date(invoice.dueDate).toLocaleDateString('en-US') : '',
        }
      : {},
    estimate: estimate
      ? {
          number: estimate.number || '',
          total: formatMoney(estimate.totalCents || 0),
        }
      : {},
  };
}
