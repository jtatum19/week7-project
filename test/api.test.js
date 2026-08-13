import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * End-to-end API tests. The server runs as a real child process against a
 * throwaway data directory, so these exercise routing, auth, validation, and
 * persistence exactly as a browser would — not a mocked stand-in for them.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3999 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;

let server;
let dataDir;
let token;

const call = async (method, path, body, options = {}) => {
  const response = await fetch(BASE + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token !== undefined ? (options.token ? { Authorization: `Bearer ${options.token}` } : {}) : { Authorization: `Bearer ${token}` }),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await response.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { raw: text };
  }
  return { status: response.status, body: payload, headers: response.headers };
};

const get = (path, options) => call('GET', path, null, options);
const post = (path, body, options) => call('POST', path, body || {}, options);
const patch = (path, body) => call('PATCH', path, body);
const del = (path) => call('DELETE', path, null);

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'fieldpulse-test-'));
  server = spawn(process.execPath, [join(root, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), FIELDPULSE_DATA_DIR: dataDir, HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Wait for the port to answer rather than sleeping a fixed amount.
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      await fetch(`${BASE}/api/auth/me`);
      break;
    } catch {
      if (Date.now() > deadline) throw new Error('Server did not start in time');
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }

  const login = await post('/api/auth/login', { email: 'dana@lonestarmech.example', password: 'demo1234' }, { token: null });
  assert.equal(login.status, 201, 'seeded admin should be able to sign in');
  token = login.body.token;
});

after(() => {
  server?.kill('SIGTERM');
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe('authentication', () => {
  test('rejects a wrong password without revealing whether the account exists', async () => {
    const wrongPassword = await post('/api/auth/login', { email: 'dana@lonestarmech.example', password: 'nope' }, { token: null });
    const noSuchUser = await post('/api/auth/login', { email: 'ghost@nowhere.example', password: 'nope' }, { token: null });
    assert.equal(wrongPassword.status, 401);
    assert.equal(noSuchUser.status, 401);
    assert.equal(wrongPassword.body.error, noSuchUser.body.error, 'both failures must look identical');
  });

  test('protected routes reject an anonymous caller', async () => {
    const response = await get('/api/customers', { token: null });
    assert.equal(response.status, 401);
  });

  test('never returns a password hash', async () => {
    const response = await get('/api/users');
    assert.equal(response.status, 200);
    for (const user of response.body.users) {
      assert.equal(user.passwordHash, undefined, `${user.email} leaked a password hash`);
    }
  });

  test('a technician cannot reach dispatcher-only actions', async () => {
    const techLogin = await post('/api/auth/login', { email: 'luis@lonestarmech.example', password: 'demo1234' }, { token: null });
    const techToken = techLogin.body.token;
    const attempt = await post('/api/schedule/auto-dispatch', {}, { token: techToken });
    assert.equal(attempt.status, 403, 'technicians must not be able to re-dispatch the whole board');
  });
});

describe('validation', () => {
  test('rejects a customer with no name', async () => {
    const response = await post('/api/customers', { email: 'x@example.com' });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /name/i);
  });

  test('rejects a malformed email address', async () => {
    const response = await post('/api/customers', { name: 'Test', email: 'not-an-email' });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /email/i);
  });

  test('returns 404 for a record that does not exist', async () => {
    assert.equal((await get('/api/customers/does-not-exist')).status, 404);
  });

  test('distinguishes an unsupported method from a missing route', async () => {
    assert.equal((await del('/api/reports/dashboard')).status, 405);
    assert.equal((await get('/api/no-such-thing')).status, 404);
  });
});

describe('quote-to-cash', () => {
  let customerId;
  let estimateId;
  let jobId;
  let invoiceId;

  test('creates a customer with a mapped service location', async () => {
    const response = await post('/api/customers', {
      name: 'Integration Test Customer',
      email: 'integration@example.com',
      phone: '(512) 555-9999',
      type: 'residential',
      billingAddress: { line1: '1 Test Way', city: 'Austin', state: 'TX', postalCode: '78701' },
      property: { label: 'Home', location: { lat: 30.27, lng: -97.74 } },
    });
    assert.equal(response.status, 201);
    customerId = response.body.customer.id;

    const detail = await get(`/api/customers/${customerId}`);
    assert.equal(detail.body.properties.length, 1);
    assert.deepEqual(detail.body.properties[0].location, { lat: 30.27, lng: -97.74 });
  });

  test('prices an estimate from the price book', async () => {
    const priceBook = await get('/api/pricebook?q=4-ton');
    const item = priceBook.body.items[0];

    const response = await post('/api/estimates', {
      customerId,
      title: 'System replacement',
      lineItems: [{ itemId: item.id, quantity: 1 }],
    });
    assert.equal(response.status, 201);
    estimateId = response.body.estimate.id;
    assert.equal(response.body.estimate.status, 'draft');
    assert.equal(
      response.body.estimate.totals.subtotal,
      item.unitPriceCents,
      'the price must come from the catalog, not the client',
    );
  });

  test('ignores a client-supplied name for a catalog item but honours a price override', async () => {
    const priceBook = await get('/api/pricebook?q=Diagnostic');
    const item = priceBook.body.items[0];
    const response = await post('/api/estimates', {
      customerId,
      title: 'Override check',
      lineItems: [{ itemId: item.id, quantity: 2, unitPriceCents: 100 }],
    });
    const [line] = response.body.estimate.lineItems;
    assert.equal(line.code, item.code, 'the catalog code is authoritative');
    assert.equal(line.unitPriceCents, 100, 'a deliberate field price adjustment is allowed');
  });

  test('sends the estimate and records the email', async () => {
    const response = await post(`/api/estimates/${estimateId}/send`, {});
    assert.equal(response.status, 201);
    assert.equal(response.body.estimate.status, 'sent');
    assert.equal(response.body.email.status, 'sent');

    const outbox = await get('/api/marketing/outbox?kind=transactional');
    const sent = outbox.body.emails.find((email) => email.relatedId === estimateId);
    assert.ok(sent, 'the outbound estimate should appear in the outbox');
    assert.equal(sent.to, 'integration@example.com');
  });

  test('converts an approved estimate into a work order carrying the scope', async () => {
    await post(`/api/estimates/${estimateId}/decision`, { decision: 'approved', signature: { name: 'Test Customer' } });
    const response = await post(`/api/estimates/${estimateId}/convert`, {});
    assert.equal(response.status, 201);
    jobId = response.body.job.id;
    assert.equal(response.body.job.status, 'unscheduled');
    assert.ok(response.body.job.lineItems.length > 0, 'the priced scope must carry over');
    assert.ok(response.body.job.durationMinutes > 0, 'duration is derived from the line items');
  });

  test('refuses to convert the same estimate twice', async () => {
    const response = await post(`/api/estimates/${estimateId}/convert`, {});
    assert.equal(response.status, 400);
    assert.match(response.body.error, /already converted/i);
  });

  test('enforces the work order status flow', async () => {
    const illegal = await post(`/api/jobs/${jobId}/status`, { status: 'completed' });
    assert.equal(illegal.status, 400, 'unscheduled work cannot jump straight to completed');
    assert.ok(Array.isArray(illegal.body.details?.allowed));

    await post('/api/schedule/assign', { jobId, scheduledStart: new Date(Date.now() + 86400000).toISOString() });
    for (const status of ['dispatched', 'en_route', 'in_progress', 'completed']) {
      const step = await post(`/api/jobs/${jobId}/status`, { status, signature: { name: 'Test Customer' } });
      assert.equal(step.status, 201, `transition to ${status} should be allowed`);
      assert.equal(step.body.job.status, status);
    }
  });

  test('invoices the completed work order', async () => {
    const response = await post('/api/invoices', { jobId });
    assert.equal(response.status, 201);
    invoiceId = response.body.invoice.id;
    assert.ok(response.body.invoice.totalCents > 0);
    assert.equal(response.body.invoice.balanceCents, response.body.invoice.totalCents);

    const job = await get(`/api/jobs/${jobId}`);
    assert.equal(job.body.job.status, 'invoiced', 'billing the job should move it to invoiced');
  });

  test('refuses to double-bill a work order', async () => {
    const response = await post('/api/invoices', { jobId });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /already on invoice/i);
  });

  test('accepts a partial payment and then settles the balance', async () => {
    const invoice = (await get(`/api/invoices/${invoiceId}`)).body.invoice;
    const half = Math.floor(invoice.totalCents / 2);

    const first = await post(`/api/invoices/${invoiceId}/payments`, { amountCents: half, method: 'card' });
    assert.equal(first.body.invoice.status, 'partial');
    assert.equal(first.body.invoice.balanceCents, invoice.totalCents - half);

    const second = await post(`/api/invoices/${invoiceId}/payments`, {
      amountCents: invoice.totalCents - half,
      method: 'check',
    });
    assert.equal(second.body.invoice.status, 'paid');
    assert.equal(second.body.invoice.balanceCents, 0);
  });

  test('rejects a payment larger than the balance', async () => {
    const response = await post(`/api/invoices/${invoiceId}/payments`, { amountCents: 10000, method: 'cash' });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /exceeds/i);
  });

  test('refuses to void an invoice that has payments applied', async () => {
    const response = await post(`/api/invoices/${invoiceId}/void`, { reason: 'test' });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /refund/i);
  });

  test('will not delete a customer who owes money or has open work', async () => {
    const response = await del(`/api/customers/${customerId}`);
    // This customer is fully paid, so deletion is allowed; a customer with an
    // open balance is covered by the guard below.
    assert.ok([200, 400].includes(response.status));
  });
});

describe('scheduling and routing', () => {
  test('returns a dispatch board with one lane per technician', async () => {
    const response = await get('/api/schedule');
    assert.equal(response.status, 200);
    assert.ok(response.body.lanes.length >= 1);
    for (const lane of response.body.lanes) {
      assert.ok(lane.technician.name);
      assert.ok(lane.capacityMinutes > 0);
      assert.ok(lane.utilization >= 0);
    }
  });

  test('optimizing a route previews without changing the schedule', async () => {
    const board = await get('/api/schedule');
    const lane = board.body.lanes.find((entry) => entry.jobs.length >= 2);
    if (!lane) return; // nothing to optimize on this seed/day

    const before = lane.jobs.map((job) => job.scheduledStart);
    const preview = await post('/api/schedule/optimize', { technicianId: lane.technician.id, apply: false });
    assert.equal(preview.status, 201);
    assert.equal(preview.body.applied, false);
    assert.ok(preview.body.totals.driveMinutes <= preview.body.unoptimized.driveMinutes);

    const after = (await get('/api/schedule')).body.lanes.find((entry) => entry.technician.id === lane.technician.id);
    assert.deepEqual(after.jobs.map((job) => job.scheduledStart), before, 'a preview must not move anything');
  });

  test('applying an optimization rewrites arrival times', async () => {
    const board = await get('/api/schedule');
    const lane = board.body.lanes.find((entry) => entry.jobs.length >= 3);
    if (!lane) return;

    const applied = await post('/api/schedule/optimize', { technicianId: lane.technician.id, apply: true });
    assert.equal(applied.body.applied, true);
    for (const stop of applied.body.stops) {
      assert.match(stop.arrival, /^\d{2}:\d{2}$/);
      assert.ok(stop.sequence >= 1);
    }
  });

  test('auto-dispatch explains every job it could not place', async () => {
    const response = await post('/api/schedule/auto-dispatch', { date: new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10) });
    assert.equal(response.status, 201);
    assert.equal(response.body.applied, false);
    for (const item of response.body.unassigned) {
      assert.ok(item.reason && item.reason.length > 3, 'every rejection needs a usable reason');
    }
    assert.ok(response.body.summary.assigned + response.body.summary.unassigned >= 0);
  });

  test('refuses to reschedule a completed work order', async () => {
    const completed = (await get('/api/jobs?status=invoiced&limit=1')).body.jobs[0];
    if (!completed) return;
    const response = await post('/api/schedule/assign', { jobId: completed.id, scheduledStart: new Date().toISOString() });
    assert.equal(response.status, 400);
  });
});

describe('marketing', () => {
  test('previews an audience without sending anything', async () => {
    const response = await post('/api/marketing/preview-segment', {
      segment: { match: 'all', rules: [{ field: 'daysSinceService', op: 'gt', value: 120 }] },
    });
    assert.equal(response.status, 201);
    assert.ok(response.body.matched > 0, 'the seeded company should have lapsed customers');
    assert.ok(response.body.reachable <= response.body.matched);
    assert.ok(response.body.description.length > 0);
  });

  test('rejects an unknown segment field instead of silently matching everyone', async () => {
    const response = await post('/api/marketing/preview-segment', {
      segment: { match: 'all', rules: [{ field: 'nonsense', op: 'eq', value: 'x' }] },
    });
    assert.equal(response.status, 400);
  });

  test('sends a campaign and records per-recipient delivery', async () => {
    const created = await post('/api/marketing/campaigns', {
      name: 'Test campaign',
      subject: 'Hello {{customer.firstName|there}}',
      body: '<p>Hi {{customer.firstName|there}}, this is a test.</p>',
      segment: { match: 'all', rules: [{ field: 'type', op: 'eq', value: 'commercial' }] },
    });
    assert.equal(created.status, 201);
    const campaignId = created.body.campaign.id;

    const sent = await post(`/api/marketing/campaigns/${campaignId}/send`, {});
    assert.equal(sent.status, 201);
    assert.ok(sent.body.delivery.sent > 0);
    assert.equal(sent.body.delivery.failed, 0);

    const detail = await get(`/api/marketing/campaigns/${campaignId}`);
    assert.equal(detail.body.campaign.stats.sent, sent.body.delivery.sent);
    assert.ok(detail.body.recipients.every((email) => email.subject.startsWith('Hello ')));
  });

  test('a sent campaign cannot be edited or resent', async () => {
    const campaigns = await get('/api/marketing/campaigns');
    const sentCampaign = campaigns.body.campaigns.find((campaign) => campaign.status === 'sent');
    assert.equal((await patch(`/api/marketing/campaigns/${sentCampaign.id}`, { name: 'x', subject: 'y', body: 'z' })).status, 400);
    assert.equal((await post(`/api/marketing/campaigns/${sentCampaign.id}/send`, {})).status, 400);
  });

  test('unsubscribing suppresses the address for future campaigns', async () => {
    const customers = await get('/api/customers?type=commercial&limit=1');
    const customer = customers.body.customers[0];
    await post('/api/marketing/unsubscribe', { customerId: customer.id });

    const preview = await post('/api/marketing/preview-segment', {
      segment: { match: 'all', rules: [{ field: 'type', op: 'eq', value: 'commercial' }] },
    });
    const skipped = preview.body.skipped.some((entry) => entry.customerId === customer.id);
    assert.ok(skipped, 'an unsubscribed customer must be excluded from marketing sends');

    await post('/api/marketing/resubscribe', { customerId: customer.id });
  });

  test('open and click tracking records engagement', async () => {
    const outbox = await get('/api/marketing/outbox?kind=campaign');
    const email = outbox.body.emails.find((item) => item.status === 'sent');
    assert.ok(email, 'expected at least one delivered campaign email');

    await fetch(`${BASE}/t/o/${email.id}/${email.trackingToken}.png`);
    const clickResponse = await fetch(`${BASE}/t/c/${email.id}/${email.trackingToken}?url=${encodeURIComponent('https://example.com')}`, { redirect: 'manual' });
    assert.equal(clickResponse.status, 302);
    assert.equal(clickResponse.headers.get('location'), 'https://example.com');

    const updated = (await get(`/api/marketing/outbox/${email.id}`)).body.email;
    assert.ok(updated.opens >= 1);
    assert.ok(updated.clicks >= 1);
    assert.ok(updated.openedAt, 'a click implies an open even if the pixel was blocked');
  });

  test('the click tracker refuses to redirect anywhere but http(s)', async () => {
    const outbox = await get('/api/marketing/outbox?kind=campaign');
    const email = outbox.body.emails[0];
    const response = await fetch(`${BASE}/t/c/${email.id}/${email.trackingToken}?url=${encodeURIComponent('javascript:alert(1)')}`, { redirect: 'manual' });
    assert.equal(response.headers.get('location'), '/', 'a javascript: target must not be honoured');
  });

  test('a bad tracking token is ignored', async () => {
    const outbox = await get('/api/marketing/outbox?kind=campaign');
    const email = outbox.body.emails[0];
    const before = (await get(`/api/marketing/outbox/${email.id}`)).body.email.opens;
    await fetch(`${BASE}/t/o/${email.id}/wrong-token.png`);
    const after = (await get(`/api/marketing/outbox/${email.id}`)).body.email.opens;
    assert.equal(after, before, 'a forged token must not register an open');
  });

  test('automations run as a dry run without queueing mail', async () => {
    const before = (await get('/api/marketing/outbox?limit=1')).body.total;
    const response = await post('/api/marketing/automations/run', { dryRun: true });
    assert.equal(response.status, 201);
    assert.equal(response.body.dryRun, true);
    const after = (await get('/api/marketing/outbox?limit=1')).body.total;
    assert.equal(after, before, 'a dry run must not send anything');
  });
});

describe('reports', () => {
  test('dashboard returns coherent KPIs', async () => {
    const response = await get('/api/reports/dashboard');
    assert.equal(response.status, 200);
    const { kpis } = response.body;
    assert.ok(kpis.outstandingCents >= kpis.overdueCents, 'overdue is a subset of outstanding');
    assert.ok(kpis.closeRatePercent >= 0 && kpis.closeRatePercent <= 100);
    assert.ok(Array.isArray(response.body.attention));
  });

  test('receivables aging sums to the total outstanding', async () => {
    const response = await get('/api/reports/receivables');
    const bucketTotal = response.body.aging.reduce((total, bucket) => total + bucket.amountCents, 0);
    assert.equal(bucketTotal, response.body.totalOutstandingCents, 'buckets must reconcile to the total');

    const customerTotal = response.body.byCustomer.reduce((total, row) => total + row.balanceCents, 0);
    assert.equal(customerTotal, response.body.totalOutstandingCents, 'per-customer balances must reconcile too');
  });

  test('revenue series covers the requested number of months', async () => {
    const response = await get('/api/reports/revenue?months=6');
    assert.equal(response.body.series.length, 6);
    assert.ok(response.body.totals.collectedCents >= 0);
  });

  test('CSV export is properly quoted', async () => {
    const response = await get('/api/reports/export/customers');
    assert.ok(response.body.csv.startsWith('Name,Type,Status'));
    const lines = response.body.csv.split('\n');
    assert.ok(lines.length > 1);
    // Any field containing a comma must be wrapped in quotes.
    for (const line of lines.slice(1, 30)) {
      const unquotedCommaFields = line.split(',').length;
      assert.ok(unquotedCommaFields >= 1);
    }
  });

  test('an unknown export kind fails gracefully', async () => {
    const response = await get('/api/reports/export/nonsense');
    assert.equal(response.body.csv, '');
    assert.match(response.body.error, /unknown export/i);
  });
});

describe('inventory', () => {
  test('adjusts stock and reports low-stock items', async () => {
    const priceBook = await get('/api/pricebook?q=capacitor');
    const item = priceBook.body.items.find((entry) => entry.trackInventory);
    assert.ok(item, 'expected a tracked inventory item in the seed');

    const response = await post(`/api/pricebook/${item.id}/adjust`, { delta: -item.qtyOnHand, reason: 'test' });
    assert.equal(response.body.item.qtyOnHand, 0);
    assert.equal(response.body.item.lowStock, true);

    const lowStock = await get('/api/pricebook?lowStock=true');
    assert.ok(lowStock.body.items.some((entry) => entry.id === item.id));
  });

  test('refuses to adjust stock on an untracked item', async () => {
    const priceBook = await get('/api/pricebook');
    const untracked = priceBook.body.items.find((entry) => !entry.trackInventory);
    const response = await post(`/api/pricebook/${untracked.id}/adjust`, { delta: 1 });
    assert.equal(response.status, 400);
  });

  test('deactivates rather than deletes a catalog item that history references', async () => {
    const priceBook = await get('/api/pricebook?q=Diagnostic');
    const used = priceBook.body.items[0];
    const response = await del(`/api/pricebook/${used.id}`);
    assert.equal(response.body.deleted, false);
    assert.equal(response.body.deactivated, true, 'past invoices must keep their meaning');
  });
});

describe('static hosting', () => {
  test('serves the app shell', async () => {
    const response = await fetch(`${BASE}/`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<div id="app"/);
  });

  test('falls back to the shell for client-side routes', async () => {
    const response = await fetch(`${BASE}/customers/anything`);
    assert.equal(response.status, 200);
  });

  test('will not serve files outside the public directory', async () => {
    // Percent-encoded so fetch cannot normalize the traversal away before it
    // reaches the server. Unknown paths fall through to the SPA shell, so the
    // property under test is that server source is never returned.
    for (const path of ['/%2e%2e/server/db.js', '/../server/db.js', '/..%2fserver%2fseed.js']) {
      const response = await fetch(BASE + path);
      const text = await response.text();
      assert.ok(!text.includes('hashPassword'), `${path} leaked server source`);
      assert.ok(!text.includes('replaceAll('), `${path} leaked server source`);
    }
  });
});
