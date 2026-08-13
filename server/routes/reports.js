import { Router } from '../lib/http.js';
import { db, table } from '../db.js';
import { requireUser } from '../lib/auth.js';
import { num, str } from '../lib/validate.js';
import { invoiceBalance, invoiceStatus, daysOverdue, agingBucket, AGING_BUCKETS, computeTotals } from '../lib/pricing.js';
import { campaignStats } from '../lib/email.js';
import { hydrateJob, settings } from '../services.js';
import { clockToMinutes } from '../lib/routing.js';

export const reportsRouter = new Router();

const monthKey = (value) => new Date(value).toISOString().slice(0, 7);
const daysAgo = (n) => new Date(Date.now() - n * 86400000);

const isRevenueInvoice = (invoice) => invoice.status !== 'void' && invoice.status !== 'draft';

/** Cash collected in a window — payments, not invoiced totals. */
function collected(invoices, from, to) {
  return invoices
    .filter(isRevenueInvoice)
    .flatMap((invoice) => invoice.payments || [])
    .filter((payment) => {
      const at = new Date(payment.receivedAt);
      return at >= from && at <= to;
    })
    .reduce((total, payment) => total + payment.amountCents, 0);
}

reportsRouter.get('/api/reports/dashboard', (req) => {
  requireUser(req);
  const data = db();
  const now = new Date();
  const todayKey = now.toISOString().slice(0, 10);
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);

  const jobsToday = data.jobs.filter((job) => job.scheduledStart?.slice(0, 10) === todayKey && job.status !== 'cancelled');
  const openInvoices = data.invoices.filter((invoice) => {
    const status = invoiceStatus(invoice);
    return !['void', 'draft', 'paid'].includes(status);
  });

  const monthRevenue = collected(data.invoices, startOfMonth, now);
  const lastMonthRevenue = collected(data.invoices, startOfLastMonth, endOfLastMonth);
  const lastMonthToDate = collected(
    data.invoices,
    startOfLastMonth,
    new Date(startOfLastMonth.getFullYear(), startOfLastMonth.getMonth(), now.getDate(), 23, 59, 59),
  );

  const outstanding = openInvoices.reduce((total, invoice) => total + invoiceBalance(invoice).balance, 0);
  const overdue = openInvoices
    .filter((invoice) => daysOverdue(invoice) > 0)
    .reduce((total, invoice) => total + invoiceBalance(invoice).balance, 0);

  const openEstimates = data.estimates.filter((estimate) => ['draft', 'sent'].includes(estimate.status));
  const pipeline = openEstimates.reduce(
    (total, estimate) => total + computeTotals(estimate.lineItems, { taxRate: estimate.taxRate, discount: estimate.discount }).total,
    0,
  );

  const decided = data.estimates.filter((estimate) => ['approved', 'declined'].includes(estimate.status));
  const approved = decided.filter((estimate) => estimate.status === 'approved');

  const completedThisMonth = data.jobs.filter(
    (job) => job.completedAt && new Date(job.completedAt) >= startOfMonth,
  );

  return {
    kpis: {
      revenueThisMonthCents: monthRevenue,
      revenueLastMonthCents: lastMonthRevenue,
      revenueChangePercent: lastMonthToDate > 0 ? Math.round(((monthRevenue - lastMonthToDate) / lastMonthToDate) * 1000) / 10 : null,
      outstandingCents: outstanding,
      overdueCents: overdue,
      pipelineCents: pipeline,
      jobsToday: jobsToday.length,
      jobsCompletedToday: jobsToday.filter((job) => ['completed', 'invoiced'].includes(job.status)).length,
      unscheduledJobs: data.jobs.filter((job) => !job.scheduledStart && !['cancelled', 'completed', 'invoiced'].includes(job.status)).length,
      activeCustomers: data.customers.filter((customer) => customer.status === 'active').length,
      newCustomers30d: data.customers.filter((customer) => new Date(customer.createdAt) >= daysAgo(30)).length,
      openEstimates: openEstimates.length,
      closeRatePercent: decided.length ? Math.round((approved.length / decided.length) * 1000) / 10 : 0,
      averageTicketCents: completedThisMonth.length
        ? Math.round(
            completedThisMonth.reduce(
              (total, job) => total + computeTotals(job.lineItems, { taxRate: job.taxRate, discount: job.discount }).total,
              0,
            ) / completedThisMonth.length,
          )
        : 0,
      activeAgreements: data.agreements.filter((agreement) => agreement.status === 'active').length,
      recurringRevenueCents: data.agreements
        .filter((agreement) => agreement.status === 'active')
        .reduce((total, agreement) => total + (agreement.annualPriceCents || 0), 0),
    },
    today: jobsToday.map(hydrateJob).sort((a, b) => new Date(a.scheduledStart) - new Date(b.scheduledStart)),
    attention: buildAttentionList(data),
    activity: table('activity').slice(0, 20),
  };
});

/**
 * "What needs a human today" — the list a dispatcher actually opens the app for.
 */
function buildAttentionList(data) {
  const items = [];
  const now = new Date();

  for (const invoice of data.invoices) {
    const days = daysOverdue(invoice);
    const { balance } = invoiceBalance(invoice);
    if (days >= 30 && balance > 0 && !['void', 'draft'].includes(invoice.status)) {
      items.push({
        kind: 'invoice',
        severity: days >= 60 ? 'high' : 'medium',
        id: invoice.id,
        label: `${invoice.number} is ${days} days past due`,
        amountCents: balance,
      });
    }
  }

  for (const job of data.jobs) {
    if (!job.scheduledStart) continue;
    if (['completed', 'invoiced', 'cancelled'].includes(job.status)) continue;
    if (new Date(job.scheduledStart) < now && job.status === 'scheduled') {
      items.push({ kind: 'job', severity: 'medium', id: job.id, label: `${job.number} was scheduled but never started` });
    }
    if (!(job.assignedTo || []).length && new Date(job.scheduledStart) <= new Date(Date.now() + 86400000)) {
      items.push({ kind: 'job', severity: 'high', id: job.id, label: `${job.number} is scheduled with no technician assigned` });
    }
  }

  for (const job of data.jobs) {
    if (job.status === 'completed' && (job.lineItems || []).length && !data.invoices.some((invoice) => invoice.jobId === job.id)) {
      items.push({ kind: 'job', severity: 'high', id: job.id, label: `${job.number} is complete but not invoiced` });
    }
  }

  for (const estimate of data.estimates) {
    if (estimate.status !== 'sent' || !estimate.sentAt) continue;
    const age = Math.round((now - new Date(estimate.sentAt)) / 86400000);
    if (age >= 7) {
      items.push({ kind: 'estimate', severity: 'medium', id: estimate.id, label: `${estimate.number} sent ${age} days ago with no response` });
    }
  }

  const lowStock = data.priceBook.filter((item) => item.trackInventory && (item.qtyOnHand || 0) <= (item.reorderPoint || 0));
  for (const item of lowStock.slice(0, 5)) {
    items.push({ kind: 'inventory', severity: 'low', id: item.id, label: `${item.name} is at ${item.qtyOnHand} (reorder at ${item.reorderPoint})` });
  }

  const order = { high: 0, medium: 1, low: 2 };
  items.sort((a, b) => order[a.severity] - order[b.severity] || (b.amountCents || 0) - (a.amountCents || 0));

  // Cap each category. A company with 40 aged invoices would otherwise fill the
  // whole list with those and bury the job that has nobody assigned to it today.
  const perKind = { invoice: 5, job: 6, estimate: 3, inventory: 3 };
  const taken = {};
  return items
    .filter((item) => {
      taken[item.kind] = (taken[item.kind] || 0) + 1;
      return taken[item.kind] <= (perKind[item.kind] ?? 5);
    })
    .slice(0, 15);
}

reportsRouter.get('/api/reports/revenue', (req, { query }) => {
  requireUser(req);
  const months = num(query.get('months'), 'months', { fallback: 12, min: 1, max: 36 });
  const data = db();
  const buckets = new Map();

  const now = new Date();
  for (let i = months - 1; i >= 0; i -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth() - i, 1);
    buckets.set(date.toISOString().slice(0, 7), { month: date.toISOString().slice(0, 7), collectedCents: 0, invoicedCents: 0, jobs: 0, newCustomers: 0 });
  }

  for (const invoice of data.invoices.filter(isRevenueInvoice)) {
    const invoiced = buckets.get(monthKey(invoice.issuedAt || invoice.createdAt));
    if (invoiced) invoiced.invoicedCents += invoiceBalance(invoice).total;
    for (const payment of invoice.payments || []) {
      const bucket = buckets.get(monthKey(payment.receivedAt));
      if (bucket) bucket.collectedCents += payment.amountCents;
    }
  }
  for (const job of data.jobs) {
    if (!job.completedAt) continue;
    const bucket = buckets.get(monthKey(job.completedAt));
    if (bucket) bucket.jobs += 1;
  }
  for (const customer of data.customers) {
    const bucket = buckets.get(monthKey(customer.createdAt));
    if (bucket) bucket.newCustomers += 1;
  }

  const series = [...buckets.values()];

  // Revenue by job type shows where the money actually comes from, which is
  // usually not where owners think it comes from.
  const byType = new Map();
  for (const job of data.jobs.filter((item) => ['completed', 'invoiced'].includes(item.status))) {
    const totals = computeTotals(job.lineItems, { taxRate: 0, discount: job.discount });
    const entry = byType.get(job.jobType) || { jobType: job.jobType || 'Other', revenueCents: 0, jobs: 0 };
    entry.revenueCents += totals.subtotal - totals.discountAmount;
    entry.jobs += 1;
    byType.set(job.jobType, entry);
  }

  return {
    series,
    byJobType: [...byType.values()].sort((a, b) => b.revenueCents - a.revenueCents),
    totals: {
      collectedCents: series.reduce((total, month) => total + month.collectedCents, 0),
      invoicedCents: series.reduce((total, month) => total + month.invoicedCents, 0),
      jobs: series.reduce((total, month) => total + month.jobs, 0),
    },
  };
});

reportsRouter.get('/api/reports/receivables', (req) => {
  requireUser(req);
  const data = db();
  const customers = new Map(data.customers.map((customer) => [customer.id, customer]));

  const rows = data.invoices
    .filter((invoice) => !['void', 'draft'].includes(invoiceStatus(invoice)))
    .map((invoice) => ({ invoice, figures: invoiceBalance(invoice), days: daysOverdue(invoice) }))
    .filter((row) => row.figures.balance > 0);

  const buckets = Object.fromEntries(AGING_BUCKETS.map((bucket) => [bucket, { bucket, amountCents: 0, count: 0 }]));
  for (const row of rows) {
    const bucket = buckets[agingBucket(row.days)];
    bucket.amountCents += row.figures.balance;
    bucket.count += 1;
  }

  const byCustomer = new Map();
  for (const row of rows) {
    const customer = customers.get(row.invoice.customerId);
    const entry = byCustomer.get(row.invoice.customerId) || {
      customerId: row.invoice.customerId,
      name: customer?.name || 'Unknown',
      phone: customer?.phone || '',
      balanceCents: 0,
      oldestDays: 0,
      invoices: 0,
    };
    entry.balanceCents += row.figures.balance;
    entry.oldestDays = Math.max(entry.oldestDays, row.days);
    entry.invoices += 1;
    byCustomer.set(row.invoice.customerId, entry);
  }

  return {
    aging: AGING_BUCKETS.map((bucket) => buckets[bucket]),
    totalOutstandingCents: rows.reduce((total, row) => total + row.figures.balance, 0),
    byCustomer: [...byCustomer.values()].sort((a, b) => b.balanceCents - a.balanceCents),
    invoices: rows
      .sort((a, b) => b.days - a.days)
      .slice(0, 100)
      .map((row) => ({
        id: row.invoice.id,
        number: row.invoice.number,
        customerName: customers.get(row.invoice.customerId)?.name || 'Unknown',
        balanceCents: row.figures.balance,
        totalCents: row.figures.total,
        dueDate: row.invoice.dueDate,
        daysOverdue: row.days,
        bucket: agingBucket(row.days),
      })),
  };
});

reportsRouter.get('/api/reports/technicians', (req, { query }) => {
  requireUser(req);
  const data = db();
  const days = num(query.get('days'), 'days', { fallback: 30, min: 1, max: 365 });
  const since = daysAgo(days);
  const config = settings();
  const capacityPerDay = clockToMinutes(config.business.dayEnd) - clockToMinutes(config.business.dayStart);
  const workDays = Math.max(1, Math.round((days * config.business.workDays.length) / 7));

  const techs = data.users.filter((user) => user.role === 'tech');
  const rows = techs.map((tech) => {
    const jobs = data.jobs.filter(
      (job) => (job.assignedTo || []).includes(tech.id) && job.completedAt && new Date(job.completedAt) >= since,
    );
    const revenue = jobs.reduce((total, job) => {
      const totals = computeTotals(job.lineItems, { taxRate: 0, discount: job.discount });
      return total + totals.subtotal - totals.discountAmount;
    }, 0);
    const loggedMinutes = jobs.reduce(
      (total, job) => total + (job.timeEntries || []).reduce((sum, entry) => sum + (entry.minutes || 0), 0),
      0,
    );
    const scheduledMinutes = jobs.reduce((total, job) => total + (job.durationMinutes || 0), 0);

    return {
      technicianId: tech.id,
      name: tech.name,
      color: tech.color,
      jobsCompleted: jobs.length,
      revenueCents: revenue,
      revenuePerJobCents: jobs.length ? Math.round(revenue / jobs.length) : 0,
      loggedHours: Math.round((loggedMinutes / 60) * 10) / 10,
      scheduledHours: Math.round((scheduledMinutes / 60) * 10) / 10,
      // Billable utilization against theoretical capacity for the period.
      utilizationPercent: Math.round((scheduledMinutes / (capacityPerDay * workDays)) * 1000) / 10,
      // Did the work take longer than it was sold for?
      estimateAccuracyPercent: scheduledMinutes > 0 ? Math.round((loggedMinutes / scheduledMinutes) * 1000) / 10 : 0,
    };
  });

  return { days, technicians: rows.sort((a, b) => b.revenueCents - a.revenueCents) };
});

reportsRouter.get('/api/reports/sales', (req) => {
  requireUser(req);
  const data = db();

  const byStatus = {};
  for (const estimate of data.estimates) {
    byStatus[estimate.status] = byStatus[estimate.status] || { status: estimate.status, count: 0, valueCents: 0 };
    byStatus[estimate.status].count += 1;
    byStatus[estimate.status].valueCents += computeTotals(estimate.lineItems, {
      taxRate: estimate.taxRate,
      discount: estimate.discount,
    }).total;
  }

  const decided = data.estimates.filter((estimate) => ['approved', 'declined'].includes(estimate.status));
  const approved = decided.filter((estimate) => estimate.status === 'approved');

  const bySource = new Map();
  for (const customer of data.customers) {
    const source = customer.source || 'Unknown';
    const entry = bySource.get(source) || { source, customers: 0, revenueCents: 0 };
    entry.customers += 1;
    entry.revenueCents += data.invoices
      .filter((invoice) => invoice.customerId === customer.id)
      .reduce((total, invoice) => total + (invoice.payments || []).reduce((paid, payment) => paid + payment.amountCents, 0), 0);
    bySource.set(source, entry);
  }

  const topCustomers = data.customers
    .map((customer) => ({
      id: customer.id,
      name: customer.name,
      type: customer.type,
      revenueCents: data.invoices
        .filter((invoice) => invoice.customerId === customer.id)
        .reduce((total, invoice) => total + (invoice.payments || []).reduce((paid, payment) => paid + payment.amountCents, 0), 0),
      jobs: data.jobs.filter((job) => job.customerId === customer.id && ['completed', 'invoiced'].includes(job.status)).length,
    }))
    .sort((a, b) => b.revenueCents - a.revenueCents)
    .slice(0, 15);

  return {
    pipeline: Object.values(byStatus),
    closeRatePercent: decided.length ? Math.round((approved.length / decided.length) * 1000) / 10 : 0,
    averageEstimateCents: data.estimates.length
      ? Math.round(
          data.estimates.reduce(
            (total, estimate) => total + computeTotals(estimate.lineItems, { taxRate: estimate.taxRate, discount: estimate.discount }).total,
            0,
          ) / data.estimates.length,
        )
      : 0,
    bySource: [...bySource.values()].sort((a, b) => b.revenueCents - a.revenueCents),
    topCustomers,
  };
});

reportsRouter.get('/api/reports/marketing', (req) => {
  requireUser(req);
  const campaigns = table('campaigns')
    .filter((campaign) => campaign.status === 'sent')
    .map((campaign) => ({
      id: campaign.id,
      name: campaign.name,
      subject: campaign.subject,
      sentAt: campaign.sentAt,
      ...campaignStats(campaign.id),
    }))
    .sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt));

  const emails = table('emails');
  const transactional = emails.filter((email) => email.kind === 'transactional');
  const customers = db().customers;

  return {
    campaigns,
    totals: {
      campaignsSent: campaigns.length,
      emailsDelivered: emails.filter((email) => email.status === 'sent').length,
      transactionalSent: transactional.filter((email) => email.status === 'sent').length,
      averageOpenRate: campaigns.length
        ? Math.round((campaigns.reduce((total, campaign) => total + campaign.openRate, 0) / campaigns.length) * 10) / 10
        : 0,
      averageClickRate: campaigns.length
        ? Math.round((campaigns.reduce((total, campaign) => total + campaign.clickRate, 0) / campaigns.length) * 10) / 10
        : 0,
      subscribers: customers.filter((customer) => customer.marketingOptIn !== false && customer.email).length,
      unsubscribed: customers.filter((customer) => customer.marketingOptIn === false).length,
      reachable: customers.filter((customer) => Boolean(customer.email)).length,
    },
  };
});

/** CSV export — every reporting screen has an "export" button for a reason. */
reportsRouter.get('/api/reports/export/:kind', (req, { params }) => {
  requireUser(req);
  const kind = str(params.kind, 'kind', { required: true });
  const data = db();
  const escape = (value) => {
    const text = String(value ?? '');
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const toCsv = (headers, rows) =>
    [headers.join(','), ...rows.map((row) => row.map(escape).join(','))].join('\n');

  if (kind === 'customers') {
    return {
      filename: 'customers.csv',
      csv: toCsv(
        ['Name', 'Type', 'Status', 'Email', 'Phone', 'City', 'Source', 'Marketing opt-in'],
        data.customers.map((customer) => [
          customer.name, customer.type, customer.status, customer.email, customer.phone,
          customer.billingAddress?.city, customer.source, customer.marketingOptIn !== false,
        ]),
      ),
    };
  }
  if (kind === 'invoices') {
    return {
      filename: 'invoices.csv',
      csv: toCsv(
        ['Number', 'Customer', 'Status', 'Issued', 'Due', 'Total', 'Paid', 'Balance'],
        data.invoices.map((invoice) => {
          const figures = invoiceBalance(invoice);
          const customer = data.customers.find((item) => item.id === invoice.customerId);
          return [
            invoice.number, customer?.name, invoiceStatus(invoice), invoice.issuedAt?.slice(0, 10),
            invoice.dueDate?.slice(0, 10), (figures.total / 100).toFixed(2),
            (figures.paid / 100).toFixed(2), (figures.balance / 100).toFixed(2),
          ];
        }),
      ),
    };
  }
  if (kind === 'jobs') {
    return {
      filename: 'work-orders.csv',
      csv: toCsv(
        ['Number', 'Customer', 'Title', 'Type', 'Status', 'Scheduled', 'Duration (min)', 'Total'],
        data.jobs.map((job) => {
          const customer = data.customers.find((item) => item.id === job.customerId);
          const totals = computeTotals(job.lineItems, { taxRate: job.taxRate, discount: job.discount });
          return [
            job.number, customer?.name, job.title, job.jobType, job.status,
            job.scheduledStart?.slice(0, 16).replace('T', ' '), job.durationMinutes,
            (totals.total / 100).toFixed(2),
          ];
        }),
      ),
    };
  }
  return { filename: null, csv: '', error: `Unknown export "${kind}"` };
});
