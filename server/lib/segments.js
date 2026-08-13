/**
 * Segment rule engine for marketing.
 *
 * A segment is a group: { match: 'all' | 'any', rules: [...] }, where a rule is
 * { field, op, value } and may itself be a nested group. Rules run against an
 * enriched customer profile (see buildProfile) rather than the raw record, so a
 * marketer can target on things like "no service in 12 months" or "lifetime
 * value over $5,000" without those being stored fields.
 */

export const SEGMENT_FIELDS = [
  { field: 'type', label: 'Customer type', kind: 'enum', options: ['residential', 'commercial'] },
  { field: 'status', label: 'Status', kind: 'enum', options: ['active', 'lead', 'inactive'] },
  { field: 'city', label: 'City', kind: 'string' },
  { field: 'state', label: 'State', kind: 'string' },
  { field: 'postalCode', label: 'ZIP code', kind: 'string' },
  { field: 'tags', label: 'Tag', kind: 'array' },
  { field: 'source', label: 'Lead source', kind: 'string' },
  { field: 'lifetimeValue', label: 'Lifetime value ($)', kind: 'money' },
  { field: 'jobCount', label: 'Completed jobs', kind: 'number' },
  { field: 'openBalance', label: 'Open balance ($)', kind: 'money' },
  { field: 'daysSinceService', label: 'Days since last service', kind: 'number' },
  { field: 'daysSinceCreated', label: 'Days as a customer', kind: 'number' },
  { field: 'hasAgreement', label: 'Has service agreement', kind: 'boolean' },
  { field: 'hasOpenEstimate', label: 'Has open estimate', kind: 'boolean' },
  { field: 'equipmentTypes', label: 'Equipment type', kind: 'array' },
  { field: 'marketingOptIn', label: 'Subscribed to marketing', kind: 'boolean' },
];

export const OPERATORS = {
  eq: { label: 'is', apply: (a, b) => normalize(a) === normalize(b) },
  neq: { label: 'is not', apply: (a, b) => normalize(a) !== normalize(b) },
  contains: { label: 'contains', apply: (a, b) => normalize(a).includes(normalize(b)) },
  not_contains: { label: 'does not contain', apply: (a, b) => !normalize(a).includes(normalize(b)) },
  gt: { label: 'is greater than', apply: (a, b) => Number(a) > Number(b) },
  gte: { label: 'is at least', apply: (a, b) => Number(a) >= Number(b) },
  lt: { label: 'is less than', apply: (a, b) => Number(a) < Number(b) },
  lte: { label: 'is at most', apply: (a, b) => Number(a) <= Number(b) },
  includes: { label: 'includes', apply: (a, b) => toArray(a).some((v) => normalize(v) === normalize(b)) },
  not_includes: { label: 'does not include', apply: (a, b) => !toArray(a).some((v) => normalize(v) === normalize(b)) },
  is_true: { label: 'is yes', apply: (a) => a === true },
  is_false: { label: 'is no', apply: (a) => a !== true },
  is_empty: { label: 'is empty', apply: (a) => a === null || a === undefined || a === '' || (Array.isArray(a) && !a.length) },
  not_empty: { label: 'is not empty', apply: (a) => !(a === null || a === undefined || a === '' || (Array.isArray(a) && !a.length)) },
};

const normalize = (value) => String(value ?? '').trim().toLowerCase();
const toArray = (value) => (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]);

function evaluateRule(rule, profile) {
  if (rule.match && Array.isArray(rule.rules)) return evaluateGroup(rule, profile);
  const operator = OPERATORS[rule.op];
  if (!operator) return false;
  return Boolean(operator.apply(profile[rule.field], rule.value));
}

export function evaluateGroup(group, profile) {
  const rules = Array.isArray(group?.rules) ? group.rules : [];
  if (!rules.length) return true; // an empty segment means "everyone"
  return group.match === 'any'
    ? rules.some((rule) => evaluateRule(rule, profile))
    : rules.every((rule) => evaluateRule(rule, profile));
}

const daysBetween = (from, to) =>
  from ? Math.floor((to.getTime() - new Date(from).getTime()) / 86400000) : null;

/**
 * Flattens everything a marketer might segment on into one object. Derived
 * metrics are computed here once per customer rather than inside the rule loop.
 */
export function buildProfile(customer, context, now = new Date()) {
  const { jobs = [], invoices = [], estimates = [], agreements = [], assets = [], properties = [] } = context;

  const completed = jobs.filter((job) => job.status === 'completed' || job.status === 'invoiced');
  const lastService = completed
    .map((job) => job.completedAt || job.scheduledStart)
    .filter(Boolean)
    .sort()
    .pop();

  const lifetimeCents = invoices
    .filter((invoice) => invoice.status !== 'void')
    .reduce(
      (total, invoice) =>
        total + (invoice.payments || []).reduce((paid, payment) => paid + (payment.amountCents || 0), 0),
      0,
    );

  const openBalanceCents = invoices
    .filter((invoice) => !['void', 'draft', 'paid'].includes(invoice.status))
    .reduce((total, invoice) => total + (invoice.balanceCents || 0), 0);

  const primary = properties[0] || {};

  return {
    id: customer.id,
    name: customer.name,
    firstName: customer.firstName || String(customer.name || '').split(' ')[0],
    email: customer.email,
    type: customer.type,
    status: customer.status,
    source: customer.source,
    tags: customer.tags || [],
    city: customer.billingAddress?.city || primary.address?.city || '',
    state: customer.billingAddress?.state || primary.address?.state || '',
    postalCode: customer.billingAddress?.postalCode || primary.address?.postalCode || '',
    marketingOptIn: customer.marketingOptIn !== false,
    lifetimeValue: Math.round(lifetimeCents / 100),
    openBalance: Math.round(openBalanceCents / 100),
    jobCount: completed.length,
    lastServiceAt: lastService || null,
    daysSinceService: lastService ? daysBetween(lastService, now) : 99999,
    daysSinceCreated: daysBetween(customer.createdAt, now) ?? 0,
    hasAgreement: agreements.some((agreement) => agreement.status === 'active'),
    hasOpenEstimate: estimates.some((estimate) => ['sent', 'draft'].includes(estimate.status)),
    equipmentTypes: [...new Set(assets.map((asset) => asset.type).filter(Boolean))],
    propertyCount: properties.length,
  };
}

export const matchesSegment = (segment, profile) => evaluateGroup(segment, profile);

/** Human-readable description of a segment, shown on the campaign card. */
export function describeSegment(segment) {
  const rules = Array.isArray(segment?.rules) ? segment.rules : [];
  if (!rules.length) return 'All contacts';
  const joiner = segment.match === 'any' ? ' OR ' : ' AND ';
  return rules
    .map((rule) => {
      if (rule.match && Array.isArray(rule.rules)) return `(${describeSegment(rule)})`;
      const field = SEGMENT_FIELDS.find((item) => item.field === rule.field);
      const operator = OPERATORS[rule.op];
      const label = field?.label || rule.field;
      const opLabel = operator?.label || rule.op;
      const needsValue = !['is_true', 'is_false', 'is_empty', 'not_empty'].includes(rule.op);
      return needsValue ? `${label} ${opLabel} ${rule.value}` : `${label} ${opLabel}`;
    })
    .join(joiner);
}
