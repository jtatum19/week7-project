import { Router, badRequest } from '../lib/http.js';
import { db, table, insert, update, remove, save } from '../db.js';
import { uid } from '../lib/id.js';
import { requireUser, requireRole } from '../lib/auth.js';
import { str, num, oneOf, isoDate, bool, isPlainObject } from '../lib/validate.js';
import { buildProfile, evaluateGroup, describeSegment, SEGMENT_FIELDS, OPERATORS } from '../lib/segments.js';
import { render, wrapEmail, buildMergeContext, EMAIL_TEMPLATES, MERGE_FIELDS, usedFields } from '../lib/templates.js';
import { queueEmail, processQueue, sendEmail, campaignStats, isSuppressed, suppress } from '../lib/email.js';
import { customerContext, settings, logActivity, requireRecord } from '../services.js';
import { runAutomations, AUTOMATION_RULES } from '../lib/automation.js';

export const marketingRouter = new Router();

/** Everyone who could receive marketing, with their segmentation profile. */
function audience() {
  const data = db();
  const jobsBy = groupBy(data.jobs, 'customerId');
  const invoicesBy = groupBy(data.invoices, 'customerId');
  const estimatesBy = groupBy(data.estimates, 'customerId');
  const agreementsBy = groupBy(data.agreements, 'customerId');
  const assetsBy = groupBy(data.assets, 'customerId');
  const propertiesBy = groupBy(data.properties, 'customerId');

  return data.customers.map((customer) => ({
    customer,
    profile: buildProfile(customer, {
      jobs: jobsBy.get(customer.id) || [],
      invoices: invoicesBy.get(customer.id) || [],
      estimates: estimatesBy.get(customer.id) || [],
      agreements: agreementsBy.get(customer.id) || [],
      assets: assetsBy.get(customer.id) || [],
      properties: propertiesBy.get(customer.id) || [],
    }),
  }));
}

function groupBy(rows, key) {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row[key])) map.set(row[key], []);
    map.get(row[key]).push(row);
  }
  return map;
}

function normalizeSegment(input) {
  if (!input || !isPlainObject(input)) return { match: 'all', rules: [] };
  const match = input.match === 'any' ? 'any' : 'all';
  const rules = (Array.isArray(input.rules) ? input.rules : []).map((rule) => {
    if (rule.match && Array.isArray(rule.rules)) return normalizeSegment(rule);
    const field = str(rule.field, 'rule.field', { required: true, max: 60 });
    if (!SEGMENT_FIELDS.some((item) => item.field === field)) throw badRequest(`Unknown segment field "${field}"`);
    const op = str(rule.op, 'rule.op', { required: true, max: 30 });
    if (!OPERATORS[op]) throw badRequest(`Unknown operator "${op}"`);
    return { field, op, value: rule.value ?? '' };
  });
  return { match, rules };
}

/** Recipients for a segment, minus opt-outs and suppressed addresses. */
function resolveRecipients(segment, { includeOptOuts = false } = {}) {
  const config = settings();
  const matched = audience().filter((entry) => evaluateGroup(segment, entry.profile));
  const eligible = [];
  const skipped = [];

  for (const entry of matched) {
    if (!entry.customer.email) {
      skipped.push({ customerId: entry.customer.id, name: entry.customer.name, reason: 'No email address' });
    } else if (!includeOptOuts && entry.customer.marketingOptIn === false) {
      skipped.push({ customerId: entry.customer.id, name: entry.customer.name, reason: 'Unsubscribed' });
    } else if (isSuppressed(entry.customer.email, config)) {
      skipped.push({ customerId: entry.customer.id, name: entry.customer.name, reason: 'Suppressed (bounced or unsubscribed)' });
    } else {
      eligible.push(entry);
    }
  }
  return { eligible, skipped, matchedCount: matched.length };
}

// ── Segments ───────────────────────────────────────────────────────────────

marketingRouter.get('/api/marketing/fields', (req) => {
  requireUser(req);
  return {
    segmentFields: SEGMENT_FIELDS,
    operators: Object.entries(OPERATORS).map(([id, op]) => ({ id, label: op.label })),
    mergeFields: MERGE_FIELDS,
    templates: EMAIL_TEMPLATES,
    automationRules: AUTOMATION_RULES,
  };
});

marketingRouter.post('/api/marketing/preview-segment', async (req, { body }) => {
  requireUser(req);
  const segment = normalizeSegment(body.segment);
  const { eligible, skipped, matchedCount } = resolveRecipients(segment, { includeOptOuts: bool(body.includeOptOuts, false) });
  return {
    description: describeSegment(segment),
    matched: matchedCount,
    reachable: eligible.length,
    skipped: skipped.slice(0, 25),
    skippedCount: skipped.length,
    sample: eligible.slice(0, 12).map((entry) => ({
      id: entry.customer.id,
      name: entry.customer.name,
      email: entry.customer.email,
      lifetimeValue: entry.profile.lifetimeValue,
      daysSinceService: entry.profile.daysSinceService === 99999 ? null : entry.profile.daysSinceService,
      jobCount: entry.profile.jobCount,
    })),
  };
});

// ── Campaigns ──────────────────────────────────────────────────────────────

marketingRouter.get('/api/marketing/campaigns', (req) => {
  requireUser(req);
  const campaigns = table('campaigns')
    .map((campaign) => ({
      ...campaign,
      segmentDescription: describeSegment(campaign.segment),
      stats: campaignStats(campaign.id),
    }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const sent = campaigns.filter((campaign) => campaign.status === 'sent');
  return {
    campaigns,
    summary: {
      total: campaigns.length,
      sent: sent.length,
      totalDelivered: sent.reduce((total, campaign) => total + campaign.stats.sent, 0),
      averageOpenRate: sent.length
        ? Math.round((sent.reduce((total, campaign) => total + campaign.stats.openRate, 0) / sent.length) * 10) / 10
        : 0,
      averageClickRate: sent.length
        ? Math.round((sent.reduce((total, campaign) => total + campaign.stats.clickRate, 0) / sent.length) * 10) / 10
        : 0,
    },
  };
});

marketingRouter.get('/api/marketing/campaigns/:id', (req, { params }) => {
  requireUser(req);
  const campaign = requireRecord('campaigns', params.id, 'Campaign');
  const emails = table('emails')
    .filter((email) => email.campaignId === campaign.id)
    .map(({ html, ...rest }) => rest);
  return {
    campaign: { ...campaign, segmentDescription: describeSegment(campaign.segment), stats: campaignStats(campaign.id) },
    recipients: emails,
  };
});

function campaignPayload(body, existing = {}) {
  const bodyHtml = str(body.body ?? existing.body, 'body', { required: true, max: 100000 });
  const unknown = usedFields(bodyHtml)
    .concat(usedFields(body.subject ?? existing.subject ?? ''))
    .filter((field) => !MERGE_FIELDS.some((item) => item.token === field) && field !== 'unsubscribe_url');

  return {
    name: str(body.name ?? existing.name, 'name', { required: true, max: 200 }),
    subject: str(body.subject ?? existing.subject, 'subject', { required: true, max: 300 }),
    preheader: str(body.preheader ?? existing.preheader, 'preheader', { max: 300 }),
    body: bodyHtml,
    segment: body.segment !== undefined ? normalizeSegment(body.segment) : existing.segment || { match: 'all', rules: [] },
    scheduledFor: body.scheduledFor !== undefined ? isoDate(body.scheduledFor, 'scheduledFor') : existing.scheduledFor ?? null,
    // Surfaced as a warning rather than an error: a typo'd merge field silently
    // renders as an empty string, which is exactly the bug nobody catches.
    unknownMergeFields: unknown,
  };
}

marketingRouter.post('/api/marketing/campaigns', async (req, { body }) => {
  const user = requireRole(req, 'dispatcher');
  const campaign = {
    id: uid(),
    status: 'draft',
    ...campaignPayload(body),
    createdBy: user.id,
    createdAt: new Date().toISOString(),
    sentAt: null,
  };
  insert('campaigns', campaign);
  return { campaign: { ...campaign, segmentDescription: describeSegment(campaign.segment), stats: campaignStats(campaign.id) } };
});

marketingRouter.patch('/api/marketing/campaigns/:id', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const existing = requireRecord('campaigns', params.id, 'Campaign');
  if (existing.status === 'sent') throw badRequest('A campaign that has been sent cannot be edited. Duplicate it instead.');
  const campaign = update('campaigns', existing.id, campaignPayload(body, existing));
  return { campaign: { ...campaign, segmentDescription: describeSegment(campaign.segment), stats: campaignStats(campaign.id) } };
});

marketingRouter.post('/api/marketing/campaigns/:id/preview', async (req, { params, body }) => {
  requireUser(req);
  const campaign = requireRecord('campaigns', params.id, 'Campaign');
  const config = settings();

  const customerId = str(body.customerId, 'customerId');
  const customer = customerId
    ? requireRecord('customers', customerId, 'Customer')
    : resolveRecipients(campaign.segment).eligible[0]?.customer;

  const profile = customer
    ? buildProfile(customer, customerContext(customer.id))
    : { name: 'Sample Customer', firstName: 'Sample' };

  const context = buildMergeContext({ company: config.company, customer: { ...customer, ...profile } });
  return {
    subject: render(campaign.subject, context),
    html: wrapEmail(config.company, render(campaign.body, context), { unsubscribeUrl: '#preview' }),
    previewFor: customer ? { id: customer.id, name: customer.name, email: customer.email } : null,
  };
});

marketingRouter.post('/api/marketing/campaigns/:id/test', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const campaign = requireRecord('campaigns', params.id, 'Campaign');
  const config = settings();
  const to = str(body.to, 'to', { required: true, max: 320 });

  const sample = resolveRecipients(campaign.segment).eligible[0];
  const context = buildMergeContext({
    company: config.company,
    customer: sample ? { ...sample.customer, ...sample.profile } : { name: 'Sample Customer', firstName: 'Sample' },
  });

  const mail = queueEmail({
    to,
    subject: `[TEST] ${render(campaign.subject, context)}`,
    html: wrapEmail(config.company, render(campaign.body, context)),
    kind: 'test',
    campaignId: null,
  });
  // Send this one message directly rather than draining the shared queue.
  await sendEmail(mail, config, { baseUrl: config.company.appUrl });
  return { sent: true, emailId: mail.id };
});

marketingRouter.post('/api/marketing/campaigns/:id/send', async (req, { params, body }) => {
  requireRole(req, 'dispatcher');
  const campaign = requireRecord('campaigns', params.id, 'Campaign');
  if (campaign.status === 'sent') throw badRequest('This campaign has already been sent.');

  const config = settings();
  const { eligible, skipped } = resolveRecipients(campaign.segment);
  if (!eligible.length) throw badRequest('No reachable recipients match this segment.');

  const limit = num(body.limit, 'limit', { fallback: config.email.dailySendLimit || 2000, min: 1, max: 100000 });
  const batch = eligible.slice(0, limit);

  for (const entry of batch) {
    const context = buildMergeContext({
      company: config.company,
      customer: { ...entry.customer, ...entry.profile },
    });
    queueEmail({
      to: entry.customer.email,
      toName: entry.customer.name,
      subject: render(campaign.subject, context),
      html: wrapEmail(config.company, render(campaign.body, context), { unsubscribeUrl: '{{unsubscribe_url}}' }),
      kind: 'campaign',
      campaignId: campaign.id,
      customerId: entry.customer.id,
    });
  }

  update('campaigns', campaign.id, {
    status: 'sending',
    sentAt: new Date().toISOString(),
    skippedCount: skipped.length,
  });
  const result = await processQueue(config, {
    limit: batch.length,
    baseUrl: config.company.appUrl,
    campaignId: campaign.id,
  });
  const finished = update('campaigns', campaign.id, { status: 'sent' });

  logActivity('campaign.sent', `Campaign "${campaign.name}" sent to ${result.sent} recipient(s)`, {});
  return {
    campaign: { ...finished, stats: campaignStats(campaign.id) },
    delivery: result,
    skipped: skipped.slice(0, 25),
    skippedCount: skipped.length,
  };
});

marketingRouter.delete('/api/marketing/campaigns/:id', (req, { params }) => {
  requireRole(req, 'admin');
  const campaign = requireRecord('campaigns', params.id, 'Campaign');
  if (campaign.status === 'sent') throw badRequest('Sent campaigns are kept for reporting and cannot be deleted.');
  remove('campaigns', campaign.id);
  return { deleted: true };
});

// ── Outbox & automations ───────────────────────────────────────────────────

marketingRouter.get('/api/marketing/outbox', (req, { query }) => {
  requireUser(req);
  const kind = query.get('kind');
  const status = query.get('status');
  let rows = table('emails');
  if (kind) rows = rows.filter((email) => email.kind === kind);
  if (status) rows = rows.filter((email) => email.status === status);
  const limit = num(query.get('limit'), 'limit', { fallback: 100, min: 1, max: 500 });
  return {
    emails: rows.slice(-limit).reverse().map(({ html, ...rest }) => rest),
    total: rows.length,
  };
});

marketingRouter.get('/api/marketing/outbox/:id', (req, { params }) => {
  requireUser(req);
  return { email: requireRecord('emails', params.id, 'Email') };
});

marketingRouter.get('/api/marketing/automations', (req) => {
  requireUser(req);
  const config = settings();
  return {
    rules: AUTOMATION_RULES.map((rule) => ({
      ...rule,
      enabled: config.automations?.[rule.id] !== false,
      sentCount: table('emails').filter((email) => email.relatedType && email.kind === 'transactional').length,
    })),
  };
});

marketingRouter.patch('/api/marketing/automations/:id', async (req, { params, body }) => {
  requireRole(req, 'admin');
  const rule = AUTOMATION_RULES.find((item) => item.id === params.id);
  if (!rule) throw badRequest('Unknown automation rule');
  const config = settings();
  if (!config.automations) config.automations = {};
  config.automations[rule.id] = bool(body.enabled, true);
  save();
  return { rule: { ...rule, enabled: config.automations[rule.id] } };
});

marketingRouter.post('/api/marketing/automations/run', async (req, { body }) => {
  requireRole(req, 'dispatcher');
  const dryRun = bool(body.dryRun, false);
  const result = runAutomations({ dryRun });
  if (!dryRun && result.count) {
    await processQueue(settings(), { limit: 200, baseUrl: settings().company.appUrl });
  }
  return { ...result, dryRun };
});

marketingRouter.post('/api/marketing/unsubscribe', async (req, { body }) => {
  requireUser(req);
  const customer = requireRecord('customers', str(body.customerId, 'customerId', { required: true }), 'Customer');
  update('customers', customer.id, { marketingOptIn: false });
  if (customer.email) suppress(customer.email, settings(), 'manual');
  return { unsubscribed: true };
});

marketingRouter.post('/api/marketing/resubscribe', async (req, { body }) => {
  requireUser(req);
  const customer = requireRecord('customers', str(body.customerId, 'customerId', { required: true }), 'Customer');
  update('customers', customer.id, { marketingOptIn: true });
  const config = settings();
  if (customer.email && Array.isArray(config.email.suppressionList)) {
    config.email.suppressionList = config.email.suppressionList.filter(
      (address) => address.toLowerCase() !== customer.email.toLowerCase(),
    );
    save();
  }
  return { resubscribed: true };
});
