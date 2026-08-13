import { api } from '../lib/api.js';
import { h, mount, modal, field, input, select, readForm, toastOk, toastError, spinner, confirmDialog } from '../lib/ui.js';
import { card, table, badge, kpi, avatar, statLine } from '../lib/components.js';
import { money, date, relative, addressLine, phone, titleCase, dateTime, duration } from '../lib/format.js';
import { navigate } from '../app.js';
import { store } from '../app.js';

// ── Customer form (create & edit) ─────────────────────────────────────────

async function customerForm(existing) {
  const isEdit = Boolean(existing);
  const sources = store.settings?.leadSources || [];

  const result = await modal({
    title: isEdit ? `Edit ${existing.name}` : 'New customer',
    wide: true,
    body: () =>
      h(
        'form',
        { id: 'customer-form', onsubmit: (event) => event.preventDefault() },
        h('div', { class: 'field-row' },
          field('Name *', input({ name: 'name', value: existing?.name || '', required: true, placeholder: 'Jane Alvarez or Acme Property Group' })),
          field('Company', input({ name: 'company', value: existing?.company || '' })),
        ),
        h('div', { class: 'field-row three' },
          field('Type', select([{ value: 'residential', label: 'Residential' }, { value: 'commercial', label: 'Commercial' }], { name: 'type', value: existing?.type || 'residential' })),
          field('Status', select([{ value: 'active', label: 'Active' }, { value: 'lead', label: 'Lead' }, { value: 'inactive', label: 'Inactive' }], { name: 'status', value: existing?.status || 'active' })),
          field('Lead source', select(['', ...sources].map((source) => ({ value: source, label: source || '—' })), { name: 'source', value: existing?.source || '' })),
        ),
        h('div', { class: 'field-row' },
          field('Email', input({ name: 'email', type: 'email', value: existing?.email || '' })),
          field('Phone', input({ name: 'phone', value: existing?.phone || '' })),
        ),
        h('h3', { style: { margin: '6px 0 10px' } }, isEdit ? 'Billing address' : 'Service address'),
        field('Street', input({ name: 'line1', value: existing?.billingAddress?.line1 || '' })),
        h('div', { class: 'field-row three' },
          field('City', input({ name: 'city', value: existing?.billingAddress?.city || '' })),
          field('State', input({ name: 'state', value: existing?.billingAddress?.state || 'TX' })),
          field('ZIP', input({ name: 'postalCode', value: existing?.billingAddress?.postalCode || '' })),
        ),
        !isEdit
          ? h('div', { class: 'field-row' },
              field('Latitude', input({ name: 'lat', type: 'number', step: '0.00001', placeholder: '30.2672' }), 'Needed for routing and the map'),
              field('Longitude', input({ name: 'lng', type: 'number', step: '0.00001', placeholder: '-97.7431' })),
            )
          : null,
        h('div', { class: 'field-row' },
          field('Payment terms (days)', input({ name: 'paymentTermsDays', type: 'number', value: existing?.paymentTermsDays ?? 15 })),
          field('Preferred contact', select(['email', 'phone', 'text'].map((value) => ({ value, label: titleCase(value) })), { name: 'preferredContact', value: existing?.preferredContact || 'email' })),
        ),
        field('Notes', h('textarea', { name: 'notes' }, existing?.notes || '')),
        h('label', { class: 'checkbox' },
          h('input', { type: 'checkbox', name: 'marketingOptIn', checked: existing ? existing.marketingOptIn !== false : true }),
          'Subscribed to marketing email',
        ),
      ),
    footer: (close) => [
      h('button', { onclick: () => close(null) }, 'Cancel'),
      h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('customer-form'))) }, isEdit ? 'Save changes' : 'Create customer'),
    ],
  });

  if (!result) return null;

  const payload = {
    name: result.name,
    company: result.company,
    type: result.type,
    status: result.status,
    source: result.source,
    email: result.email,
    phone: result.phone,
    notes: result.notes,
    marketingOptIn: result.marketingOptIn,
    preferredContact: result.preferredContact,
    paymentTermsDays: result.paymentTermsDays,
    billingAddress: { line1: result.line1, city: result.city, state: result.state, postalCode: result.postalCode },
  };

  if (!isEdit) {
    payload.property = {
      label: payload.type === 'commercial' ? 'Main location' : 'Home',
      address: payload.billingAddress,
      location: result.lat && result.lng ? { lat: result.lat, lng: result.lng } : null,
    };
  }

  try {
    const response = isEdit
      ? await api.patch(`/api/customers/${existing.id}`, payload)
      : await api.post('/api/customers', payload);
    toastOk(isEdit ? 'Customer updated.' : `${response.customer.name} added.`);
    return response.customer;
  } catch (error) {
    toastError(error);
    return null;
  }
}

// ── List ──────────────────────────────────────────────────────────────────

export async function renderCustomers(root) {
  const filters = { q: '', status: '', type: '', sort: 'name' };

  async function load() {
    const listBox = document.getElementById('customer-list');
    if (listBox) mount(listBox, spinner());
    const data = await api.get('/api/customers', filters);
    draw(data);
  }

  function draw(data) {
    const rows = table(
      [
        {
          label: 'Customer',
          render: (customer) =>
            h('div', { class: 'row' },
              avatar(customer.name, customer.type === 'commercial' ? 'var(--info)' : 'var(--brand)', 'sm'),
              h('div', {},
                h('div', { class: 'strong' }, customer.name),
                h('div', { class: 'muted', style: { fontSize: '12px' } }, customer.email || phone(customer.phone) || '—'),
              ),
            ),
        },
        { label: 'Type', render: (customer) => badge(customer.status, `${titleCase(customer.type)} · ${titleCase(customer.status)}`) },
        { label: 'Location', render: (customer) => h('span', { class: 'muted truncate' }, customer.billingAddress?.city || '—') },
        { label: 'Jobs', num: true, render: (customer) => customer.metrics.jobCount },
        { label: 'Lifetime', num: true, render: (customer) => money(customer.metrics.lifetimeValueCents, { compact: true }) },
        {
          label: 'Balance', num: true,
          render: (customer) =>
            customer.metrics.openBalanceCents > 0
              ? h('span', { class: 'badge danger' }, money(customer.metrics.openBalanceCents))
              : h('span', { class: 'muted' }, '—'),
        },
        {
          label: 'Last service',
          render: (customer) =>
            customer.metrics.lastServiceAt
              ? h('span', { title: date(customer.metrics.lastServiceAt) }, relative(customer.metrics.lastServiceAt))
              : h('span', { class: 'muted' }, 'Never'),
        },
        {
          label: '',
          render: (customer) =>
            h('div', { class: 'row', style: { gap: '4px' } },
              customer.metrics.hasAgreement ? h('span', { class: 'badge ok', title: 'Has service agreement' }, '♺') : null,
              customer.marketingOptIn === false ? h('span', { class: 'badge', title: 'Unsubscribed from marketing' }, '✉̸') : null,
            ),
        },
      ],
      data.customers,
      { onRowClick: (customer) => navigate(`/customers/${customer.id}`), emptyMessage: 'No customers match these filters.' },
    );

    mount(
      document.getElementById('customer-list'),
      h('div', { class: 'muted', style: { padding: '0 16px 10px' } }, `${data.total} customer${data.total === 1 ? '' : 's'}`),
      rows,
    );
  }

  mount(
    root,
    h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'filters' },
        h('input', {
          type: 'search', placeholder: 'Search name, email, or phone…', style: { minWidth: '260px' },
          oninput: (event) => { filters.q = event.target.value; clearTimeout(window.__custTimer); window.__custTimer = setTimeout(load, 220); },
        }),
        select([{ value: '', label: 'All statuses' }, { value: 'active', label: 'Active' }, { value: 'lead', label: 'Leads' }, { value: 'inactive', label: 'Inactive' }],
          { onchange: (event) => { filters.status = event.target.value; load(); } }),
        select([{ value: '', label: 'All types' }, { value: 'residential', label: 'Residential' }, { value: 'commercial', label: 'Commercial' }],
          { onchange: (event) => { filters.type = event.target.value; load(); } }),
        select([{ value: 'name', label: 'Sort: name' }, { value: 'value', label: 'Sort: lifetime value' }, { value: 'balance', label: 'Sort: balance owed' }, { value: 'recent', label: 'Sort: newest' }],
          { onchange: (event) => { filters.sort = event.target.value; load(); } }),
        h('span', { class: 'spacer' }),
        h('button', {
          class: 'primary',
          onclick: async () => {
            const created = await customerForm(null);
            if (created) navigate(`/customers/${created.id}`);
          },
        }, '+ New customer'),
      ),
      card(null, { flush: true }, h('div', { id: 'customer-list' }, spinner())),
    ),
  );

  await load();
}

// ── Detail ────────────────────────────────────────────────────────────────

export async function renderCustomerDetail(root, customerId, { setTitle }) {
  let data = await api.get(`/api/customers/${customerId}`);
  setTitle(data.customer.name);

  const reload = async () => {
    data = await api.get(`/api/customers/${customerId}`);
    draw();
  };

  function overview() {
    const { customer } = data;
    const metrics = customer.metrics;
    return h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'grid k4' },
        kpi({ label: 'Lifetime value', value: money(metrics.lifetimeValueCents, { compact: true }), sub: `${metrics.jobCount} completed jobs` }),
        kpi({ label: 'Open balance', value: money(metrics.openBalanceCents, { compact: true }), sub: metrics.openBalanceCents > 0 ? 'Owed now' : 'Paid up' }),
        kpi({ label: 'Last service', value: metrics.lastServiceAt ? relative(metrics.lastServiceAt) : 'Never', sub: date(metrics.lastServiceAt) }),
        kpi({ label: 'Open estimates', value: metrics.openEstimates, sub: metrics.hasAgreement ? 'Agreement member' : 'No agreement' }),
      ),
      h(
        'div',
        { class: 'grid main-side' },
        card(
          'Service locations',
          {
            actions: h('button', { class: 'sm', onclick: () => addProperty(customer.id, reload) }, '+ Location'),
          },
          data.properties.length
            ? h('div', { class: 'stack tight' }, ...data.properties.map((property) =>
                h('div', { style: { padding: '9px 0', borderBottom: '1px solid var(--border)' } },
                  h('div', { class: 'row' },
                    h('b', {}, property.label),
                    property.location ? h('span', { class: 'badge ok' }, 'Mapped') : h('span', { class: 'badge warn' }, 'No coordinates'),
                  ),
                  h('div', { class: 'muted' }, addressLine(property.address)),
                  property.gateCode ? h('div', { class: 'muted', style: { fontSize: '12px' } }, `Gate code: ${property.gateCode}`) : null,
                  property.accessNotes ? h('div', { class: 'muted', style: { fontSize: '12px' } }, property.accessNotes) : null,
                ),
              ))
            : h('p', { class: 'muted' }, 'No service locations on file.'),
        ),
        card(
          'Contact',
          { actions: h('button', { class: 'sm', onclick: async () => { if (await customerForm(customer)) reload(); } }, 'Edit') },
          statLine('Email', customer.email || '—'),
          statLine('Phone', phone(customer.phone) || '—'),
          statLine('Preferred', titleCase(customer.preferredContact || 'email')),
          statLine('Lead source', customer.source || '—'),
          statLine('Terms', `Net ${customer.paymentTermsDays}`),
          statLine('Marketing', customer.marketingOptIn === false ? 'Unsubscribed' : 'Subscribed'),
          customer.tags?.length
            ? h('div', { class: 'row wrap', style: { marginTop: '10px' } }, ...customer.tags.map((tag) => h('span', { class: 'badge brand' }, tag)))
            : null,
          customer.notes ? h('p', { class: 'muted', style: { marginTop: '10px' } }, customer.notes) : null,
        ),
      ),
      card(
        'Equipment',
        {},
        data.assets.length
          ? table(
              [
                { label: 'Type', key: 'type' },
                { label: 'Make / model', render: (asset) => `${asset.make} ${asset.model}` },
                { label: 'Serial', render: (asset) => h('span', { class: 'mono' }, asset.serial) },
                { label: 'Installed', render: (asset) => date(asset.installedAt) },
                {
                  label: 'Warranty',
                  render: (asset) =>
                    asset.warrantyExpiresAt && new Date(asset.warrantyExpiresAt) > new Date()
                      ? h('span', { class: 'badge ok' }, `Until ${date(asset.warrantyExpiresAt)}`)
                      : h('span', { class: 'badge' }, 'Expired'),
                },
                { label: 'Location', key: 'location' },
                { label: 'Filter', key: 'filterSize' },
              ],
              data.assets,
            )
          : h('p', { class: 'muted' }, 'No equipment recorded.'),
      ),
    );
  }

  function history() {
    return h(
      'div',
      { class: 'stack' },
      card('Work orders', {}, table(
        [
          { label: 'Number', render: (job) => h('b', {}, job.number) },
          { label: 'Title', key: 'title' },
          { label: 'Scheduled', render: (job) => (job.scheduledStart ? dateTime(job.scheduledStart) : '—') },
          { label: 'Status', render: (job) => badge(job.status) },
          { label: 'Duration', num: true, render: (job) => duration(job.durationMinutes) },
        ],
        data.jobs.slice(0, 40),
        { onRowClick: (job) => navigate(`/jobs/${job.id}`), emptyMessage: 'No work orders yet.' },
      )),
      card('Estimates', {}, table(
        [
          { label: 'Number', render: (estimate) => h('b', {}, estimate.number) },
          { label: 'Title', key: 'title' },
          { label: 'Created', render: (estimate) => date(estimate.createdAt) },
          { label: 'Status', render: (estimate) => badge(estimate.status) },
          { label: 'Total', num: true, render: (estimate) => money(estimate.totals.total) },
        ],
        data.estimates,
        { emptyMessage: 'No estimates yet.' },
      )),
      card('Invoices', {}, table(
        [
          { label: 'Number', render: (invoice) => h('b', {}, invoice.number) },
          { label: 'Issued', render: (invoice) => date(invoice.issuedAt) },
          { label: 'Due', render: (invoice) => date(invoice.dueDate) },
          { label: 'Status', render: (invoice) => badge(invoice.status) },
          { label: 'Total', num: true, render: (invoice) => money(invoice.totalCents) },
          { label: 'Balance', num: true, render: (invoice) => (invoice.balanceCents > 0 ? h('b', {}, money(invoice.balanceCents)) : h('span', { class: 'muted' }, '—')) },
        ],
        data.invoices,
        { emptyMessage: 'No invoices yet.' },
      )),
    );
  }

  function communications() {
    return h(
      'div',
      { class: 'stack' },
      card('Service agreements', {}, data.agreements.length
        ? table(
            [
              { label: 'Plan', key: 'planName' },
              { label: 'Frequency', render: (agreement) => titleCase(agreement.frequency) },
              { label: 'Next visit', render: (agreement) => date(agreement.nextServiceDate) },
              { label: 'Status', render: (agreement) => badge(agreement.status) },
              { label: 'Annual', num: true, render: (agreement) => money(agreement.annualPriceCents) },
            ],
            data.agreements,
          )
        : h('p', { class: 'muted' }, 'Not a member of any service plan.')),
      card('Email history', { subtitle: 'Campaigns and automated notifications' }, data.emails.length
        ? table(
            [
              { label: 'Sent', render: (email) => dateTime(email.sentAt || email.queuedAt) },
              { label: 'Subject', render: (email) => h('span', { class: 'truncate' }, email.subject) },
              { label: 'Type', render: (email) => badge(email.kind === 'campaign' ? 'sent' : 'draft', titleCase(email.kind)) },
              { label: 'Status', render: (email) => badge(email.status) },
              { label: 'Opens', num: true, render: (email) => email.opens || 0 },
              { label: 'Clicks', num: true, render: (email) => email.clicks || 0 },
            ],
            data.emails,
          )
        : h('p', { class: 'muted' }, 'No email sent to this customer yet.')),
    );
  }

  let tab = 'overview';
  const tabs = { overview, history, communications };

  function draw() {
    mount(
      root,
      h(
        'div',
        { class: 'stack' },
        h(
          'div',
          { class: 'row wrap' },
          h('button', { class: 'ghost', onclick: () => navigate('/customers') }, '‹ All customers'),
          h('span', { class: 'spacer' }),
          h('button', { onclick: () => newJobForCustomer(data, reload) }, '+ Work order'),
          h('button', { onclick: () => navigate(`/estimates?customer=${customerId}`) }, '+ Estimate'),
          data.customer.marketingOptIn === false
            ? h('button', { onclick: async () => { await api.post('/api/marketing/resubscribe', { customerId }); toastOk('Resubscribed.'); reload(); } }, 'Resubscribe')
            : h('button', { onclick: async () => { await api.post('/api/marketing/unsubscribe', { customerId }); toastOk('Unsubscribed.'); reload(); } }, 'Unsubscribe'),
        ),
        h(
          'div',
          { class: 'tabs' },
          ...[['overview', 'Overview'], ['history', 'Jobs & billing'], ['communications', 'Plans & email']].map(([key, label]) =>
            h('button', { class: tab === key ? 'active' : '', onclick: () => { tab = key; draw(); } }, label),
          ),
        ),
        tabs[tab](),
      ),
    );
  }

  draw();
}

async function addProperty(customerId, reload) {
  const result = await modal({
    title: 'Add service location',
    body: () =>
      h(
        'form',
        { id: 'property-form', onsubmit: (event) => event.preventDefault() },
        field('Label', input({ name: 'label', placeholder: 'Rental unit B, Warehouse, …' })),
        field('Street', input({ name: 'line1' })),
        h('div', { class: 'field-row three' },
          field('City', input({ name: 'city' })),
          field('State', input({ name: 'state', value: 'TX' })),
          field('ZIP', input({ name: 'postalCode' })),
        ),
        h('div', { class: 'field-row' },
          field('Latitude', input({ name: 'lat', type: 'number', step: '0.00001' }), 'Required for routing'),
          field('Longitude', input({ name: 'lng', type: 'number', step: '0.00001' })),
        ),
        field('Gate code', input({ name: 'gateCode' })),
        field('Access notes', h('textarea', { name: 'accessNotes' })),
      ),
    footer: (close) => [
      h('button', { onclick: () => close(null) }, 'Cancel'),
      h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('property-form'))) }, 'Add location'),
    ],
  });
  if (!result) return;
  try {
    await api.post(`/api/customers/${customerId}/properties`, {
      label: result.label,
      address: { line1: result.line1, city: result.city, state: result.state, postalCode: result.postalCode },
      location: result.lat && result.lng ? { lat: result.lat, lng: result.lng } : null,
      gateCode: result.gateCode,
      accessNotes: result.accessNotes,
    });
    toastOk('Service location added.');
    reload();
  } catch (error) {
    toastError(error);
  }
}

/** Shared by the customer page and the work order list. */
export async function newJobForCustomer(data, reload) {
  const properties = data.properties || [];
  const skills = store.settings?.skills || [];
  const jobTypes = store.settings?.jobTypes || [];

  const result = await modal({
    title: `New work order — ${data.customer.name}`,
    body: () =>
      h(
        'form',
        { id: 'job-form', onsubmit: (event) => event.preventDefault() },
        field('Title *', input({ name: 'title', required: true, placeholder: 'No cooling — upstairs unit' })),
        field('Description', h('textarea', { name: 'description' })),
        h('div', { class: 'field-row three' },
          field('Job type', select(jobTypes.map((type) => ({ value: type, label: type })), { name: 'jobType' })),
          field('Priority', select(['emergency', 'high', 'normal', 'low'].map((value) => ({ value, label: titleCase(value) })), { name: 'priority', value: 'normal' })),
          field('Duration (min)', input({ name: 'durationMinutes', type: 'number', value: 90, step: 15 })),
        ),
        field('Service location', select(properties.map((property) => ({ value: property.id, label: `${property.label} — ${addressLine(property.address)}` })), { name: 'propertyId' })),
        h('div', { class: 'field-row' },
          field('Schedule for', input({ name: 'scheduledStart', type: 'datetime-local' }), 'Leave blank to add to the unscheduled pool'),
          field('Arrival window', select([{ value: '', label: 'None' }, { value: 'morning', label: '8am – 12pm' }, { value: 'afternoon', label: '12pm – 4pm' }, { value: 'evening', label: '4pm – 7pm' }, { value: 'anytime', label: 'Anytime' }], { name: 'arrivalWindow' })),
        ),
        field('Skills required', select([{ value: '', label: 'None' }, ...skills.map((skill) => ({ value: skill, label: skill }))], { name: 'skill' })),
      ),
    footer: (close) => [
      h('button', { onclick: () => close(null) }, 'Cancel'),
      h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('job-form'))) }, 'Create work order'),
    ],
  });

  if (!result) return null;
  try {
    const response = await api.post('/api/jobs', {
      customerId: data.customer.id,
      propertyId: result.propertyId || undefined,
      title: result.title,
      description: result.description,
      jobType: result.jobType,
      priority: result.priority,
      durationMinutes: result.durationMinutes,
      scheduledStart: result.scheduledStart ? new Date(result.scheduledStart).toISOString() : null,
      arrivalWindow: result.arrivalWindow || undefined,
      skillsRequired: result.skill ? [result.skill] : [],
    });
    toastOk(`${response.job.number} created.`);
    if (reload) reload();
    return response.job;
  } catch (error) {
    toastError(error);
    return null;
  }
}
