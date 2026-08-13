import { api } from '../lib/api.js';
import { h, mount, modal, field, input, select, readForm, toastOk, toastError, spinner } from '../lib/ui.js';
import { card, table, badge, kpi } from '../lib/components.js';
import { money, date, relative, titleCase } from '../lib/format.js';
import { navigate } from '../app.js';

export async function renderAgreements(root) {
  const filters = { status: '', due: '' };
  let data = null;

  async function load() {
    data = await api.get('/api/agreements', filters);
    draw();
  }

  async function createAgreement() {
    const { customers } = await api.get('/api/customers', { limit: 500 });
    const result = await modal({
      title: 'New service agreement',
      body: () =>
        h('form', { id: 'agreement-form', onsubmit: (event) => event.preventDefault() },
          field('Customer *', select(customers.map((customer) => ({ value: customer.id, label: customer.name })), { name: 'customerId' })),
          h('div', { class: 'field-row' },
            field('Plan name', input({ name: 'planName', value: 'Comfort Club' })),
            field('Frequency', select([
              { value: 'monthly', label: 'Monthly' },
              { value: 'quarterly', label: 'Quarterly' },
              { value: 'semiannual', label: 'Twice a year' },
              { value: 'annual', label: 'Annually' },
            ], { name: 'frequency', value: 'semiannual' })),
          ),
          h('div', { class: 'field-row three' },
            field('Annual price ($)', input({ name: 'price', type: 'number', step: '0.01', value: '299.00' })),
            field('Billing', select([{ value: 'annual', label: 'Annual' }, { value: 'monthly', label: 'Monthly' }], { name: 'billingCycle' })),
            field('Repair discount (%)', input({ name: 'discountPercent', type: 'number', value: 15 })),
          ),
          field('First visit due', input({ name: 'nextServiceDate', type: 'date' })),
        ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('agreement-form'))) }, 'Create agreement'),
      ],
    });
    if (!result) return;
    try {
      await api.post('/api/agreements', {
        customerId: result.customerId,
        planName: result.planName,
        frequency: result.frequency,
        annualPriceCents: Math.round(Number(result.price) * 100),
        billingCycle: result.billingCycle,
        discountPercent: result.discountPercent,
        nextServiceDate: result.nextServiceDate ? new Date(result.nextServiceDate).toISOString() : null,
        benefits: ['Priority scheduling', `${result.discountPercent}% off repairs`, 'No overtime charges'],
      });
      toastOk('Agreement created.');
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function generateVisit(agreement) {
    try {
      const response = await api.post(`/api/agreements/${agreement.id}/generate-visit`, {});
      toastOk(`${response.number} created and added to the unscheduled pool.`);
      load();
    } catch (error) {
      toastError(error);
    }
  }

  function draw() {
    const dueSoon = data.agreements.filter((agreement) => agreement.status === 'active' && agreement.dueInDays !== null && agreement.dueInDays <= 30);

    mount(
      root,
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'grid k4' },
          kpi({ label: 'Active agreements', value: data.summary.active }),
          kpi({ label: 'Recurring revenue', value: money(data.summary.annualRecurringCents, { compact: true }), sub: 'Contracted per year' }),
          kpi({ label: 'Visits due in 30 days', value: data.summary.dueSoon, sub: 'Generate work orders for these' }),
          kpi({
            label: 'Average plan value',
            value: money(data.summary.active ? Math.round(data.summary.annualRecurringCents / data.summary.active) : 0, { compact: true }),
          }),
        ),
        dueSoon.length
          ? card('Due for a visit', { subtitle: 'Turn these into work orders before the customer has to call' },
              h('div', { class: 'stack tight' },
                ...dueSoon.slice(0, 8).map((agreement) =>
                  h('div', { class: 'row', style: { padding: '7px 0', borderBottom: '1px solid var(--border)' } },
                    h('div', { style: { flex: 1 } },
                      h('b', {}, agreement.customerName),
                      h('div', { class: 'muted', style: { fontSize: '12.5px' } }, `${agreement.planName} · due ${relative(agreement.nextServiceDate)}`),
                    ),
                    agreement.dueInDays < 0 ? h('span', { class: 'badge danger' }, `${Math.abs(agreement.dueInDays)}d overdue`) : h('span', { class: 'badge warn' }, `in ${agreement.dueInDays}d`),
                    h('button', { class: 'sm primary', onclick: () => generateVisit(agreement) }, 'Create work order'),
                  ),
                ),
              ),
            )
          : null,
        h('div', { class: 'filters' },
          select([{ value: '', label: 'All statuses' }, { value: 'active', label: 'Active' }, { value: 'paused', label: 'Paused' }, { value: 'cancelled', label: 'Cancelled' }],
            { onchange: (event) => { filters.status = event.target.value; load(); } }),
          h('label', { class: 'checkbox' },
            h('input', { type: 'checkbox', onchange: (event) => { filters.due = event.target.checked ? 'true' : ''; load(); } }),
            'Due within 30 days',
          ),
          h('span', { class: 'spacer' }),
          h('button', { class: 'primary', onclick: createAgreement }, '+ New agreement'),
        ),
        card(null, { flush: true },
          table(
            [
              { label: 'Customer', render: (agreement) => h('b', {}, agreement.customerName) },
              { label: 'Plan', key: 'planName' },
              { label: 'Frequency', render: (agreement) => `${titleCase(agreement.frequency)} · ${agreement.visitsPerYear}/yr` },
              { label: 'Next visit', render: (agreement) => (agreement.nextServiceDate ? h('span', { title: date(agreement.nextServiceDate) }, relative(agreement.nextServiceDate)) : '—') },
              { label: 'Renews', render: (agreement) => date(agreement.renewsAt) },
              { label: 'Status', render: (agreement) => badge(agreement.status) },
              { label: 'Annual', num: true, render: (agreement) => money(agreement.annualPriceCents) },
              {
                label: '',
                render: (agreement) =>
                  h('div', { class: 'row', style: { gap: '4px' } },
                    h('button', { class: 'sm ghost', onclick: (event) => { event.stopPropagation(); generateVisit(agreement); } }, '+ Visit'),
                    h('button', { class: 'sm ghost', onclick: (event) => { event.stopPropagation(); navigate(`/customers/${agreement.customerId}`); } }, 'Open'),
                  ),
              },
            ],
            data.agreements,
            { emptyMessage: 'No service agreements yet.' },
          ),
        ),
      ),
    );
  }

  mount(root, spinner());
  await load();
}
