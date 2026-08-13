import { db, table, save } from '../db.js';
import { queueEmail } from './email.js';
import { render, wrapEmail, buildMergeContext, EMAIL_TEMPLATES } from './templates.js';
import { invoiceBalance } from './pricing.js';

/**
 * Lifecycle automations — the unglamorous follow-up that decides whether a field
 * service business gets paid and gets rebooked.
 *
 * Each rule declares which records it applies to and how far ahead or behind the
 * trigger point it fires. Every send is recorded on the source record
 * (`automationLog`) so a rule can never mail the same customer twice for the
 * same event, even if the sweep runs every ten minutes for a week.
 */

const DAY = 86400000;
const daysUntil = (date, now) => Math.round((new Date(date).getTime() - now.getTime()) / DAY);
const daysSince = (date, now) => Math.round((now.getTime() - new Date(date).getTime()) / DAY);

export const AUTOMATION_RULES = [
  {
    id: 'appointment-reminder',
    name: 'Appointment reminder',
    description: 'Emails the customer the day before a scheduled visit with their arrival window.',
    defaultEnabled: true,
    templateId: 'tpl-appointment-reminder',
  },
  {
    id: 'on-the-way',
    name: 'Technician en route',
    description: 'Notifies the customer when a technician marks themselves en route.',
    defaultEnabled: true,
    templateId: null,
    eventDriven: true,
  },
  {
    id: 'review-request',
    name: 'Review request',
    description: 'Asks for a review two days after a job is completed.',
    defaultEnabled: true,
    templateId: 'tpl-review-request',
  },
  {
    id: 'invoice-reminder',
    name: 'Invoice payment reminder',
    description: 'Chases unpaid invoices at 3, 14, and 30 days past due.',
    defaultEnabled: true,
    templateId: null,
  },
  {
    id: 'estimate-followup',
    name: 'Estimate follow-up',
    description: 'Follows up on estimates that have been sent but not answered after 3 days.',
    defaultEnabled: true,
    templateId: null,
  },
  {
    id: 'agreement-due',
    name: 'Service agreement visit due',
    description: 'Reminds members when their next included maintenance visit comes due.',
    defaultEnabled: true,
    templateId: 'tpl-maintenance-due',
  },
];

const templateById = (id) => EMAIL_TEMPLATES.find((template) => template.id === id);

function alreadySent(record, ruleId, key) {
  if (!Array.isArray(record.automationLog)) return false;
  return record.automationLog.some((entry) => entry.ruleId === ruleId && entry.key === key);
}

function markSent(record, ruleId, key, emailId) {
  if (!Array.isArray(record.automationLog)) record.automationLog = [];
  record.automationLog.push({ ruleId, key, emailId, at: new Date().toISOString() });
  save();
}

function canEmail(customer) {
  return Boolean(customer && customer.email && customer.marketingOptIn !== false);
}

/** Transactional mail goes out even to marketing opt-outs — it's not marketing. */
function canEmailTransactional(customer) {
  return Boolean(customer && customer.email);
}

function send({ settings, customer, subject, bodyHtml, context, kind = 'transactional', relatedType, relatedId }) {
  const html = wrapEmail(settings.company, render(bodyHtml, context), { transactional: kind === 'transactional' });
  return queueEmail({
    to: customer.email,
    toName: customer.name,
    subject: render(subject, context),
    html,
    kind,
    customerId: customer.id,
    relatedType,
    relatedId,
  });
}

/**
 * Runs every enabled rule and returns what it queued. Safe to call repeatedly —
 * the automationLog makes it idempotent.
 */
export function runAutomations(options = {}) {
  const { now = new Date(), dryRun = false } = options;
  const data = db();
  const settings = data.settings;
  const enabled = settings.automations || {};
  const queued = [];

  const customerById = new Map(data.customers.map((customer) => [customer.id, customer]));
  const userById = new Map(data.users.map((user) => [user.id, user]));

  const record = (ruleId, entity, key, email, label) => {
    queued.push({ ruleId, emailId: email?.id, to: email?.to, subject: email?.subject, label });
    if (!dryRun) markSent(entity, ruleId, key, email?.id);
  };

  // ── Appointment reminders ────────────────────────────────────────────────
  if (enabled['appointment-reminder'] !== false) {
    const template = templateById('tpl-appointment-reminder');
    for (const job of data.jobs) {
      if (!job.scheduledStart || !['scheduled', 'dispatched'].includes(job.status)) continue;
      const days = daysUntil(job.scheduledStart, now);
      if (days !== 1) continue;
      const customer = customerById.get(job.customerId);
      if (!canEmailTransactional(customer)) continue;
      const key = job.scheduledStart.slice(0, 10);
      if (alreadySent(job, 'appointment-reminder', key)) continue;

      const context = buildMergeContext({
        company: settings.company,
        customer,
        job,
        technician: userById.get((job.assignedTo || [])[0]),
      });
      const email = dryRun
        ? { to: customer.email, subject: render(template.subject, context) }
        : send({ settings, customer, subject: template.subject, bodyHtml: template.body, context, relatedType: 'job', relatedId: job.id });
      record('appointment-reminder', job, key, email, `Reminder for ${job.number}`);
    }
  }

  // ── Review requests ──────────────────────────────────────────────────────
  if (enabled['review-request'] !== false) {
    const template = templateById('tpl-review-request');
    for (const job of data.jobs) {
      if (!['completed', 'invoiced'].includes(job.status) || !job.completedAt) continue;
      if (daysSince(job.completedAt, now) !== 2) continue;
      const customer = customerById.get(job.customerId);
      if (!canEmail(customer)) continue;
      if (alreadySent(job, 'review-request', 'once')) continue;

      const context = buildMergeContext({ company: settings.company, customer, job });
      const email = dryRun
        ? { to: customer.email, subject: render(template.subject, context) }
        : send({ settings, customer, subject: template.subject, bodyHtml: template.body, context, relatedType: 'job', relatedId: job.id });
      record('review-request', job, 'once', email, `Review request for ${job.number}`);
    }
  }

  // ── Invoice reminders ────────────────────────────────────────────────────
  if (enabled['invoice-reminder'] !== false) {
    for (const invoice of data.invoices) {
      if (['draft', 'void', 'paid'].includes(invoice.status) || !invoice.dueDate) continue;
      const { balance } = invoiceBalance(invoice);
      if (balance <= 0) continue;
      const overdue = daysSince(invoice.dueDate, now);
      const step = [3, 14, 30].find((days) => days === overdue);
      if (!step) continue;
      const customer = customerById.get(invoice.customerId);
      if (!canEmailTransactional(customer)) continue;
      if (alreadySent(invoice, 'invoice-reminder', `day-${step}`)) continue;

      const context = buildMergeContext({
        company: settings.company,
        customer,
        invoice: { ...invoice, balanceCents: balance, totalCents: invoiceBalance(invoice).total },
      });
      const tone =
        step === 3
          ? `<p>Just a friendly nudge &mdash; invoice <strong>{{invoice.number}}</strong> for <strong>{{invoice.balance}}</strong> came due on {{invoice.dueDate}}.</p>`
          : step === 14
            ? `<p>Invoice <strong>{{invoice.number}}</strong> is now two weeks past due with a balance of <strong>{{invoice.balance}}</strong>.</p>`
            : `<p>Invoice <strong>{{invoice.number}}</strong> is <strong>30 days past due</strong> with a balance of <strong>{{invoice.balance}}</strong>. Please get in touch so we can settle it or set up a payment plan.</p>`;
      const body = `<p>Hi {{customer.firstName|there}},</p>${tone}<p>You can reply to this email or call us at {{company.phone}}.</p><p>Thank you,<br>{{company.name}}</p>`;

      const email = dryRun
        ? { to: customer.email, subject: `Invoice ${invoice.number} is past due` }
        : send({ settings, customer, subject: `Invoice {{invoice.number}} is past due`, bodyHtml: body, context, relatedType: 'invoice', relatedId: invoice.id });
      record('invoice-reminder', invoice, `day-${step}`, email, `${step}-day reminder for ${invoice.number}`);
    }
  }

  // ── Estimate follow-ups ──────────────────────────────────────────────────
  if (enabled['estimate-followup'] !== false) {
    for (const estimate of data.estimates) {
      if (estimate.status !== 'sent' || !estimate.sentAt) continue;
      if (daysSince(estimate.sentAt, now) !== 3) continue;
      const customer = customerById.get(estimate.customerId);
      if (!canEmailTransactional(customer)) continue;
      if (alreadySent(estimate, 'estimate-followup', 'day-3')) continue;

      const context = buildMergeContext({
        company: settings.company,
        customer,
        estimate: { ...estimate, totalCents: estimate.totals?.total || 0 },
      });
      const body = `<p>Hi {{customer.firstName|there}},</p>
<p>Checking in on estimate <strong>{{estimate.number}}</strong> for <strong>{{estimate.total}}</strong> that we sent over a few days ago.</p>
<p>Happy to walk through the line items or adjust the scope &mdash; just reply here or call {{company.phone}}.</p>`;
      const email = dryRun
        ? { to: customer.email, subject: `Following up on estimate ${estimate.number}` }
        : send({ settings, customer, subject: 'Following up on estimate {{estimate.number}}', bodyHtml: body, context, relatedType: 'estimate', relatedId: estimate.id });
      record('estimate-followup', estimate, 'day-3', email, `Follow-up on ${estimate.number}`);
    }
  }

  // ── Service agreement visits ─────────────────────────────────────────────
  if (enabled['agreement-due'] !== false) {
    const template = templateById('tpl-maintenance-due');
    for (const agreement of data.agreements) {
      if (agreement.status !== 'active' || !agreement.nextServiceDate) continue;
      const days = daysUntil(agreement.nextServiceDate, now);
      if (days !== 14) continue;
      const customer = customerById.get(agreement.customerId);
      if (!canEmailTransactional(customer)) continue;
      const key = agreement.nextServiceDate.slice(0, 10);
      if (alreadySent(agreement, 'agreement-due', key)) continue;

      const context = buildMergeContext({ company: settings.company, customer });
      const email = dryRun
        ? { to: customer.email, subject: render(template.subject, context) }
        : send({ settings, customer, subject: template.subject, bodyHtml: template.body, context, relatedType: 'agreement', relatedId: agreement.id });
      record('agreement-due', agreement, key, email, `Maintenance due for ${customer.name}`);
    }
  }

  return { queued, count: queued.length, ranAt: now.toISOString() };
}

/** Fired from the job status endpoint when a tech goes en route. */
export function notifyOnTheWay(job, customer, technician) {
  const data = db();
  const settings = data.settings;
  if ((settings.automations || {})['on-the-way'] === false) return null;
  if (!canEmailTransactional(customer)) return null;
  if (alreadySent(job, 'on-the-way', job.scheduledStart || 'once')) return null;

  const context = buildMergeContext({ company: settings.company, customer, job, technician });
  const body = `<p>Hi {{customer.firstName|there}},</p>
<p><strong>{{job.technician|Your technician}}</strong> is on the way to you now for {{job.title}}.</p>
<p>If you need anything before they arrive, call {{company.phone}}.</p>`;
  const email = send({
    settings,
    customer,
    subject: '{{job.technician|Your technician}} is on the way',
    bodyHtml: body,
    context,
    relatedType: 'job',
    relatedId: job.id,
  });
  markSent(job, 'on-the-way', job.scheduledStart || 'once', email.id);
  return email;
}

/** Background sweep. Interval is generous — these are day-scale triggers. */
export function startAutomationTimer(intervalMinutes = 30) {
  const timer = setInterval(() => {
    try {
      runAutomations();
    } catch (err) {
      console.error('[automation] sweep failed:', err.message);
    }
  }, intervalMinutes * 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}
