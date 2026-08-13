import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGroup, buildProfile, describeSegment, SEGMENT_FIELDS, OPERATORS } from '../server/lib/segments.js';
import { render, usedFields, wrapEmail, MERGE_FIELDS } from '../server/lib/templates.js';
import { injectTracking } from '../server/lib/email.js';
import { escapeHtml, isValidEmail, normalizePhone } from '../server/lib/validate.js';

const profile = (overrides = {}) => ({
  type: 'residential',
  status: 'active',
  city: 'Austin',
  tags: ['vip'],
  lifetimeValue: 2400,
  jobCount: 3,
  daysSinceService: 200,
  hasAgreement: false,
  marketingOptIn: true,
  equipmentTypes: ['Furnace', 'Split system'],
  ...overrides,
});

describe('segment rules', () => {
  test('an empty segment matches everyone', () => {
    assert.equal(evaluateGroup({ match: 'all', rules: [] }, profile()), true);
  });

  test('ALL requires every rule to pass', () => {
    const segment = {
      match: 'all',
      rules: [
        { field: 'daysSinceService', op: 'gt', value: 180 },
        { field: 'lifetimeValue', op: 'gte', value: 1000 },
      ],
    };
    assert.equal(evaluateGroup(segment, profile()), true);
    assert.equal(evaluateGroup(segment, profile({ lifetimeValue: 500 })), false);
  });

  test('ANY passes when a single rule matches', () => {
    const segment = {
      match: 'any',
      rules: [
        { field: 'lifetimeValue', op: 'gte', value: 999999 },
        { field: 'type', op: 'eq', value: 'residential' },
      ],
    };
    assert.equal(evaluateGroup(segment, profile()), true);
  });

  test('boolean operators read naturally', () => {
    assert.equal(evaluateGroup({ rules: [{ field: 'hasAgreement', op: 'is_false' }] }, profile()), true);
    assert.equal(evaluateGroup({ rules: [{ field: 'hasAgreement', op: 'is_true' }] }, profile()), false);
  });

  test('array fields support includes', () => {
    const segment = { rules: [{ field: 'equipmentTypes', op: 'includes', value: 'Furnace' }] };
    assert.equal(evaluateGroup(segment, profile()), true);
    assert.equal(evaluateGroup(segment, profile({ equipmentTypes: ['Heat pump'] })), false);
  });

  test('string comparison is case-insensitive', () => {
    assert.equal(evaluateGroup({ rules: [{ field: 'city', op: 'eq', value: 'AUSTIN' }] }, profile()), true);
  });

  test('nested groups compose', () => {
    // commercial OR (residential AND lapsed)
    const segment = {
      match: 'any',
      rules: [
        { field: 'type', op: 'eq', value: 'commercial' },
        {
          match: 'all',
          rules: [
            { field: 'type', op: 'eq', value: 'residential' },
            { field: 'daysSinceService', op: 'gt', value: 100 },
          ],
        },
      ],
    };
    assert.equal(evaluateGroup(segment, profile()), true);
    assert.equal(evaluateGroup(segment, profile({ daysSinceService: 10 })), false);
  });

  test('an unknown operator fails closed rather than matching everyone', () => {
    assert.equal(evaluateGroup({ rules: [{ field: 'city', op: 'nonsense', value: 'x' }] }, profile()), false);
  });

  test('every advertised field and operator is usable', () => {
    for (const field of SEGMENT_FIELDS) assert.ok(field.label, `${field.field} needs a label`);
    for (const [id, operator] of Object.entries(OPERATORS)) {
      assert.equal(typeof operator.apply, 'function', `${id} needs an apply()`);
    }
  });

  test('describeSegment produces something a human can read', () => {
    const text = describeSegment({
      match: 'all',
      rules: [{ field: 'daysSinceService', op: 'gt', value: 365 }],
    });
    assert.equal(text, 'Days since last service is greater than 365');
  });
});

describe('buildProfile', () => {
  test('derives lifetime value from payments, not invoiced totals', () => {
    const built = buildProfile(
      { id: 'c1', name: 'Jane Doe', createdAt: new Date(Date.now() - 100 * 86400000).toISOString() },
      {
        invoices: [
          { status: 'sent', payments: [{ amountCents: 50000 }] },
          { status: 'sent', payments: [] },
          { status: 'void', payments: [{ amountCents: 999999 }] },
        ],
        jobs: [],
      },
    );
    assert.equal(built.lifetimeValue, 500, 'unpaid and voided invoices contribute nothing');
  });

  test('counts only completed work as jobs', () => {
    const built = buildProfile(
      { id: 'c1', name: 'Jane Doe' },
      { jobs: [{ status: 'completed' }, { status: 'invoiced' }, { status: 'scheduled' }, { status: 'cancelled' }] },
    );
    assert.equal(built.jobCount, 2);
  });

  test('a customer who has never been serviced sorts as maximally lapsed', () => {
    const built = buildProfile({ id: 'c1', name: 'New Lead' }, { jobs: [] });
    assert.equal(built.daysSinceService, 99999);
    assert.equal(built.lastServiceAt, null);
  });

  test('derives a first name when none is stored', () => {
    const built = buildProfile({ id: 'c1', name: 'Maria Elena Castillo' }, {});
    assert.equal(built.firstName, 'Maria');
  });
});

describe('template rendering', () => {
  test('substitutes merge fields', () => {
    assert.equal(render('Hi {{customer.firstName}}', { customer: { firstName: 'Sam' } }), 'Hi Sam');
  });

  test('falls back to the default when a value is missing', () => {
    assert.equal(render('Hi {{customer.firstName|there}}', { customer: {} }), 'Hi there');
    assert.equal(render('Hi {{customer.firstName|there}}', { customer: { firstName: '' } }), 'Hi there');
  });

  test('an unknown field renders empty rather than leaking the token', () => {
    assert.equal(render('Hi {{nope.nothing}}!', {}), 'Hi !');
  });

  test('escapes HTML in merged values', () => {
    // A customer named with markup must not become executable content.
    const output = render('Hello {{customer.name}}', { customer: { name: '<script>alert(1)</script>' } });
    assert.ok(!output.includes('<script>'), 'raw script tags must not survive');
    assert.ok(output.includes('&lt;script&gt;'));
  });

  test('usedFields reports every token so typos can be surfaced', () => {
    const fields = usedFields('{{customer.firstName}} {{company.name}} {{customer.firstName}}');
    assert.deepEqual(fields.sort(), ['company.name', 'customer.firstName']);
  });

  test('every documented merge field is a valid token', () => {
    for (const field of MERGE_FIELDS) {
      assert.match(field.token, /^[a-z]+\.[a-zA-Z]+$/, `${field.token} is malformed`);
    }
  });
});

describe('email shell', () => {
  const company = { name: 'Acme Air', phone: '555', address: { line1: '1 Main', city: 'Austin', state: 'TX', postalCode: '78701' } };

  test('marketing mail carries an unsubscribe link and postal address', () => {
    const html = wrapEmail(company, '<p>Hi</p>', { unsubscribeUrl: 'https://example.com/u/1' });
    assert.ok(html.includes('Unsubscribe'), 'commercial email needs an opt-out');
    assert.ok(html.includes('1 Main'), 'CAN-SPAM requires a physical address');
  });

  test('transactional mail keeps the address but drops the opt-out', () => {
    const html = wrapEmail(company, '<p>Your receipt</p>', { transactional: true });
    assert.ok(!html.includes('Unsubscribe'), 'receipts are not marketing and must not offer opt-out');
    assert.ok(html.includes('1 Main'));
  });

  test('escapes the company name in the header', () => {
    const html = wrapEmail({ ...company, name: '<b>x</b>' }, '<p>Hi</p>');
    assert.ok(!html.includes('<b>x</b>'));
  });
});

describe('click and open tracking', () => {
  const email = { id: 'e1', trackingToken: 'tok' };

  test('rewrites http links through the click tracker', () => {
    const html = injectTracking('<a href="https://example.com/book">Book</a>', email, 'https://app.test');
    assert.ok(html.includes('https://app.test/t/c/e1/tok?url='));
    assert.ok(html.includes(encodeURIComponent('https://example.com/book')));
  });

  test('leaves mailto and tel links alone', () => {
    const html = injectTracking('<a href="mailto:a@b.com">Mail</a><a href="tel:5551234">Call</a>', email, 'https://app.test');
    assert.ok(html.includes('href="mailto:a@b.com"'));
    assert.ok(html.includes('href="tel:5551234"'));
  });

  test('appends an open pixel', () => {
    const html = injectTracking('<p>Hi</p>', email, 'https://app.test');
    assert.ok(html.includes('/t/o/e1/tok.png'));
  });

  test('fills in the unsubscribe placeholder', () => {
    const html = injectTracking('<a href="{{unsubscribe_url}}">Out</a>', email, 'https://app.test');
    assert.ok(html.includes('/t/u/e1/tok'));
    assert.ok(!html.includes('{{unsubscribe_url}}'));
  });
});

describe('validation helpers', () => {
  test('accepts real addresses and rejects malformed ones', () => {
    assert.ok(isValidEmail('a.b-c@example.co.uk'));
    assert.ok(!isValidEmail('no-at-sign'));
    assert.ok(!isValidEmail('two@@example.com'));
    assert.ok(!isValidEmail('trailing@dot.'));
  });

  test('phone comparison ignores formatting', () => {
    assert.equal(normalizePhone('(512) 555-0134'), '5125550134');
    assert.equal(normalizePhone('512.555.0134'), normalizePhone('+1 512 555 0134').slice(1));
  });

  test('escapeHtml neutralizes every dangerous character', () => {
    assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  });
});
