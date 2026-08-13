import { api } from '../lib/api.js';
import { h, mount, modal, field, input, select, readForm, toastOk, toastError, spinner, confirmDialog } from '../lib/ui.js';
import { card, table, badge, kpi, statLine } from '../lib/components.js';
import { money, date, dateTime, relative, titleCase } from '../lib/format.js';
import { lineItemEditor } from '../lib/lineeditor.js';
import { navigate, store } from '../app.js';

export async function renderEstimates(root) {
  const params = new URLSearchParams(window.location.hash.split('?')[1] || '');
  const filters = { status: '', q: '' };
  let selectedId = params.get('focus') || null;
  let data = null;

  async function load() {
    data = await api.get('/api/estimates', filters);
    if (!selectedId && data.estimates.length) selectedId = data.estimates[0].id;
    draw();
  }

  async function createEstimate(customerId) {
    const { customers } = await api.get('/api/customers', { limit: 500 });
    const editor = lineItemEditor({ items: [], taxRate: store.settings?.billing?.taxRate ?? 0 });

    const result = await modal({
      title: 'New estimate',
      wide: true,
      body: h(
        'form',
        { id: 'estimate-form', onsubmit: (event) => event.preventDefault() },
        h('div', { class: 'field-row' },
          field('Customer *', select(customers.map((customer) => ({ value: customer.id, label: customer.name })), { name: 'customerId', value: customerId || '' })),
          field('Title *', input({ name: 'title', required: true, placeholder: 'Complete system replacement' })),
        ),
        field('Scope summary', h('textarea', { name: 'summary', placeholder: 'What the customer is buying, in their words.' })),
        h('h3', { style: { margin: '14px 0 8px' } }, 'Line items'),
        editor.element,
      ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close({ ...readForm(document.getElementById('estimate-form')), ...editor.value }) }, 'Create estimate'),
      ],
    });

    if (!result) return;
    try {
      const response = await api.post('/api/estimates', {
        customerId: result.customerId,
        title: result.title,
        summary: result.summary,
        lineItems: result.lineItems,
        discount: result.discount,
        taxRate: result.taxRate,
      });
      toastOk(`${response.estimate.number} created.`);
      selectedId = response.estimate.id;
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function editItems(estimate) {
    const editor = lineItemEditor({ items: estimate.lineItems, taxRate: estimate.taxRate, discount: estimate.discount });
    const saved = await modal({
      title: `Edit ${estimate.number}`,
      wide: true,
      body: editor.element,
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(editor.value) }, 'Save'),
      ],
    });
    if (!saved) return;
    try {
      await api.patch(`/api/estimates/${estimate.id}`, { lineItems: saved.lineItems, discount: saved.discount, taxRate: saved.taxRate });
      toastOk('Estimate updated.');
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function send(estimate) {
    if (!estimate.customerEmail) {
      toastError(new Error(`${estimate.customerName} has no email address on file.`));
      return;
    }
    if (!(await confirmDialog(`Email ${estimate.number} to ${estimate.customerEmail}?`, { confirmLabel: 'Send estimate' }))) return;
    try {
      await api.post(`/api/estimates/${estimate.id}/send`, {});
      toastOk(`Sent to ${estimate.customerEmail}.`);
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function decide(estimate, decision) {
    try {
      await api.post(`/api/estimates/${estimate.id}/decision`, {
        decision,
        ...(decision === 'approved' ? { signature: { name: estimate.customerName } } : { reason: 'Recorded from the office' }),
      });
      toastOk(`Estimate ${decision}.`);
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function convert(estimate) {
    const result = await modal({
      title: `Convert ${estimate.number} to a work order`,
      body: () =>
        h('form', { id: 'convert-form', onsubmit: (event) => event.preventDefault() },
          h('p', { class: 'muted' }, 'The priced scope carries over to the new work order.'),
          field('Schedule for', input({ name: 'scheduledStart', type: 'datetime-local' }), 'Leave blank to place it in the unscheduled pool'),
          field('Job type', select((store.settings?.jobTypes || ['Installation']).map((type) => ({ value: type, label: type })), { name: 'jobType', value: 'Installation' })),
        ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('convert-form'))) }, 'Create work order'),
      ],
    });
    if (!result) return;
    try {
      const response = await api.post(`/api/estimates/${estimate.id}/convert`, {
        scheduledStart: result.scheduledStart ? new Date(result.scheduledStart).toISOString() : null,
        jobType: result.jobType,
      });
      toastOk(`Created ${response.job.number}.`);
      navigate(`/jobs/${response.job.id}`);
    } catch (error) {
      toastError(error);
    }
  }

  function detail(estimate) {
    if (!estimate) return card(null, {}, h('div', { class: 'empty' }, h('p', {}, 'Select an estimate.')));

    const actions = [];
    if (['draft', 'sent'].includes(estimate.status)) actions.push(h('button', { class: 'sm', onclick: () => editItems(estimate) }, 'Edit'));
    if (estimate.status === 'draft') actions.push(h('button', { class: 'sm primary', onclick: () => send(estimate) }, '✉ Send'));
    if (estimate.status === 'sent') {
      actions.push(h('button', { class: 'sm primary', onclick: () => decide(estimate, 'approved') }, '✓ Mark approved'));
      actions.push(h('button', { class: 'sm', onclick: () => decide(estimate, 'declined') }, '✕ Declined'));
      actions.push(h('button', { class: 'sm', onclick: () => send(estimate) }, 'Resend'));
    }
    if (estimate.status === 'approved' && !estimate.convertedJobId) {
      actions.push(h('button', { class: 'sm primary', onclick: () => convert(estimate) }, '→ Convert to work order'));
    }
    if (estimate.convertedJobId) actions.push(h('button', { class: 'sm', onclick: () => navigate(`/jobs/${estimate.convertedJobId}`) }, 'View work order'));

    return card(
      `${estimate.number} · ${estimate.title}`,
      { subtitle: estimate.customerName, actions: h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap' } }, ...actions) },
      h('div', { class: 'row wrap', style: { marginBottom: '14px' } },
        badge(estimate.status),
        h('span', { class: 'badge' }, `Created ${date(estimate.createdAt)}`),
        estimate.sentAt ? h('span', { class: 'badge' }, `Sent ${relative(estimate.sentAt)}`) : null,
        estimate.validUntil ? h('span', { class: 'badge' }, `Valid until ${date(estimate.validUntil)}`) : null,
      ),
      estimate.summary ? h('p', { class: 'muted' }, estimate.summary) : null,
      table(
        [
          { label: 'Item', render: (item) => h('div', {}, h('div', {}, item.name), item.code ? h('div', { class: 'muted mono', style: { fontSize: '11px' } }, item.code) : null) },
          { label: 'Qty', num: true, render: (item) => item.quantity },
          { label: 'Rate', num: true, render: (item) => money(item.unitPriceCents) },
          { label: 'Amount', num: true, render: (item) => money(item.quantity * item.unitPriceCents) },
        ],
        estimate.lineItems,
        { emptyMessage: 'No line items.' },
      ),
      estimate.optionGroups?.length
        ? h('div', { style: { marginTop: '16px' } },
            h('h3', { style: { marginBottom: '8px' } }, 'Upgrade options'),
            ...estimate.optionGroups.map((group) =>
              h('div', { class: 'stat-line' },
                h('span', {}, group.name),
                h('b', {}, money(group.lineItems.reduce((total, item) => total + item.quantity * item.unitPriceCents, 0))),
              ),
            ),
          )
        : null,
      h('div', { style: { display: 'flex', marginTop: '14px' } },
        h('div', { class: 'totals-box' },
          h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Subtotal'), h('b', {}, money(estimate.totals.subtotal))),
          estimate.totals.discountAmount ? h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Discount'), h('b', {}, `-${money(estimate.totals.discountAmount)}`)) : null,
          h('div', { class: 'row' }, h('span', { class: 'muted' }, `Tax (${estimate.totals.taxRate}%)`), h('b', {}, money(estimate.totals.tax))),
          h('div', { class: 'row total' }, h('span', {}, 'Total'), h('span', {}, money(estimate.totals.total))),
          estimate.depositPercent
            ? h('div', { class: 'row' }, h('span', { class: 'muted' }, `Deposit (${estimate.depositPercent}%)`), h('b', {}, money(Math.round((estimate.totals.total * estimate.depositPercent) / 100))))
            : null,
        ),
      ),
      estimate.declineReason ? h('p', { class: 'badge danger', style: { marginTop: '12px' } }, `Declined: ${estimate.declineReason}`) : null,
    );
  }

  function draw() {
    const selected = data.estimates.find((estimate) => estimate.id === selectedId) || data.estimates[0];
    const open = data.estimates.filter((estimate) => ['draft', 'sent'].includes(estimate.status));
    const pipelineValue = open.reduce((total, estimate) => total + estimate.totals.total, 0);
    const decided = data.estimates.filter((estimate) => ['approved', 'declined'].includes(estimate.status));
    const won = decided.filter((estimate) => estimate.status === 'approved');

    mount(
      root,
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'grid k3' },
          kpi({ label: 'Open pipeline', value: money(pipelineValue, { compact: true }), sub: `${open.length} live estimates` }),
          kpi({ label: 'Close rate', value: decided.length ? `${Math.round((won.length / decided.length) * 100)}%` : '—', sub: `${won.length} of ${decided.length} decided` }),
          kpi({ label: 'Average estimate', value: money(data.estimates.length ? Math.round(data.estimates.reduce((total, estimate) => total + estimate.totals.total, 0) / data.estimates.length) : 0, { compact: true }) }),
        ),
        h('div', { class: 'filters' },
          h('input', {
            type: 'search', placeholder: 'Search estimates…',
            oninput: (event) => { filters.q = event.target.value; clearTimeout(window.__estTimer); window.__estTimer = setTimeout(load, 220); },
          }),
          select([{ value: '', label: 'All statuses' }, { value: 'draft', label: 'Draft' }, { value: 'sent', label: 'Sent' }, { value: 'approved', label: 'Approved' }, { value: 'declined', label: 'Declined' }],
            { value: filters.status, onchange: (event) => { filters.status = event.target.value; load(); } }),
          h('span', { class: 'spacer' }),
          h('button', { class: 'primary', onclick: () => createEstimate(params.get('customer')) }, '+ New estimate'),
        ),
        h(
          'div',
          { class: 'split-pane' },
          card(null, { flush: true },
            h('div', { class: 'pane-list' },
              ...(data.estimates.length
                ? data.estimates.map((estimate) =>
                    h('div', {
                      class: `pane-item ${estimate.id === selected?.id ? 'active' : ''}`,
                      onclick: () => { selectedId = estimate.id; draw(); },
                    },
                      h('div', { class: 'row' }, h('span', { class: 'title' }, estimate.number), h('span', { class: 'spacer' }), badge(estimate.status)),
                      h('div', { class: 'sub truncate' }, estimate.title),
                      h('div', { class: 'row' }, h('span', { class: 'sub' }, estimate.customerName), h('b', { class: 'spacer' }, money(estimate.totals.total))),
                    ),
                  )
                : [h('div', { class: 'empty' }, h('p', {}, 'No estimates yet.'))]),
            ),
          ),
          detail(selected),
        ),
      ),
    );
  }

  mount(root, spinner());
  await load();
}
