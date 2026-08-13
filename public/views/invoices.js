import { api } from '../lib/api.js';
import { h, mount, modal, field, input, select, readForm, toastOk, toastError, spinner, confirmDialog } from '../lib/ui.js';
import { card, table, badge, kpi, rankedBars } from '../lib/components.js';
import { money, date, dateTime, relative, titleCase } from '../lib/format.js';
import { lineItemEditor } from '../lib/lineeditor.js';
import { navigate, store } from '../app.js';

export async function renderInvoices(root) {
  const params = new URLSearchParams(window.location.hash.split('?')[1] || '');
  const filters = { status: '', q: '', outstanding: '' };
  let selectedId = params.get('focus') || null;
  let data = null;
  let aging = null;

  async function load() {
    [data, aging] = await Promise.all([
      api.get('/api/invoices', filters),
      api.get('/api/reports/receivables'),
    ]);
    if (!selectedId && data.invoices.length) selectedId = data.invoices[0].id;
    draw();
  }

  async function recordPayment(invoice) {
    const result = await modal({
      title: `Record payment — ${invoice.number}`,
      body: () =>
        h('form', { id: 'payment-form', onsubmit: (event) => event.preventDefault() },
          h('p', { class: 'muted' }, `Balance due: ${money(invoice.balanceCents)}`),
          field('Amount', input({ name: 'amount', type: 'number', step: '0.01', value: (invoice.balanceCents / 100).toFixed(2) })),
          field('Method', select(['card', 'ach', 'check', 'cash', 'financing', 'other'].map((value) => ({ value, label: titleCase(value) })), { name: 'method' })),
          field('Reference', input({ name: 'reference', placeholder: 'Check number, transaction id…' })),
        ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('payment-form'))) }, 'Record payment'),
      ],
    });
    if (!result) return;
    try {
      await api.post(`/api/invoices/${invoice.id}/payments`, {
        amountCents: Math.round(Number(result.amount) * 100),
        method: result.method,
        reference: result.reference,
      });
      toastOk('Payment recorded.');
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function send(invoice) {
    if (!invoice.customerEmail) {
      toastError(new Error(`${invoice.customerName} has no email address on file.`));
      return;
    }
    if (!(await confirmDialog(`Email ${invoice.number} to ${invoice.customerEmail}?`, { confirmLabel: 'Send invoice' }))) return;
    try {
      await api.post(`/api/invoices/${invoice.id}/send`, {});
      toastOk(`Sent to ${invoice.customerEmail}.`);
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function voidInvoice(invoice) {
    if (!(await confirmDialog(`Void ${invoice.number}? The work order will be released for re-billing.`, { danger: true, confirmLabel: 'Void invoice' }))) return;
    try {
      await api.post(`/api/invoices/${invoice.id}/void`, { reason: 'Voided from the invoice screen' });
      toastOk('Invoice voided.');
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function editItems(invoice) {
    const editor = lineItemEditor({ items: invoice.lineItems, taxRate: invoice.taxRate, discount: invoice.discount });
    const saved = await modal({
      title: `Edit ${invoice.number}`,
      wide: true,
      body: editor.element,
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(editor.value) }, 'Save'),
      ],
    });
    if (!saved) return;
    try {
      await api.patch(`/api/invoices/${invoice.id}`, { lineItems: saved.lineItems, discount: saved.discount, taxRate: saved.taxRate });
      toastOk('Invoice updated.');
      load();
    } catch (error) {
      toastError(error);
    }
  }

  function detail(invoice) {
    if (!invoice) return card(null, {}, h('div', { class: 'empty' }, h('p', {}, 'Select an invoice.')));

    const actions = [];
    if (invoice.status !== 'void') {
      if (!invoice.payments?.length) actions.push(h('button', { class: 'sm', onclick: () => editItems(invoice) }, 'Edit'));
      if (invoice.balanceCents > 0) actions.push(h('button', { class: 'sm primary', onclick: () => recordPayment(invoice) }, '＄ Record payment'));
      actions.push(h('button', { class: 'sm', onclick: () => send(invoice) }, invoice.sentAt ? 'Resend' : '✉ Send'));
      if (store.user?.role === 'admin' && !invoice.payments?.length) {
        actions.push(h('button', { class: 'sm', onclick: () => voidInvoice(invoice) }, 'Void'));
      }
    }
    if (invoice.jobId) actions.push(h('button', { class: 'sm', onclick: () => navigate(`/jobs/${invoice.jobId}`) }, 'Work order'));

    return card(
      invoice.number,
      { subtitle: invoice.customerName, actions: h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap' } }, ...actions) },
      h('div', { class: 'row wrap', style: { marginBottom: '14px' } },
        badge(invoice.status),
        h('span', { class: 'badge' }, `Issued ${date(invoice.issuedAt)}`),
        h('span', { class: invoice.daysOverdue > 0 ? 'badge danger' : 'badge' }, invoice.daysOverdue > 0 ? `${invoice.daysOverdue} days past due` : `Due ${date(invoice.dueDate)}`),
      ),
      table(
        [
          { label: 'Item', render: (item) => item.name },
          { label: 'Qty', num: true, render: (item) => item.quantity },
          { label: 'Rate', num: true, render: (item) => money(item.unitPriceCents) },
          { label: 'Amount', num: true, render: (item) => money(item.quantity * item.unitPriceCents) },
        ],
        invoice.lineItems,
      ),
      h('div', { style: { display: 'flex', marginTop: '14px' } },
        h('div', { class: 'totals-box' },
          h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Subtotal'), h('b', {}, money(invoice.totals.subtotal))),
          invoice.totals.discountAmount ? h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Discount'), h('b', {}, `-${money(invoice.totals.discountAmount)}`)) : null,
          h('div', { class: 'row' }, h('span', { class: 'muted' }, `Tax (${invoice.totals.taxRate}%)`), h('b', {}, money(invoice.totals.tax))),
          h('div', { class: 'row total' }, h('span', {}, 'Total'), h('span', {}, money(invoice.totalCents))),
          h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Paid'), h('b', {}, `-${money(invoice.paidCents)}`)),
          h('div', { class: 'row total' }, h('span', {}, 'Balance'), h('span', { style: { color: invoice.balanceCents > 0 ? 'var(--danger)' : 'var(--ok)' } }, money(invoice.balanceCents))),
        ),
      ),
      invoice.payments?.length
        ? h('div', { style: { marginTop: '16px' } },
            h('h3', { style: { marginBottom: '8px' } }, 'Payments'),
            ...invoice.payments.map((payment) =>
              h('div', { class: 'stat-line' },
                h('span', { class: 'muted' }, `${titleCase(payment.method)} · ${date(payment.receivedAt)}${payment.reference ? ` · ${payment.reference}` : ''}`),
                h('b', {}, money(payment.amountCents)),
              ),
            ),
          )
        : null,
    );
  }

  function draw() {
    const selected = data.invoices.find((invoice) => invoice.id === selectedId) || data.invoices[0];

    mount(
      root,
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'grid k4' },
          kpi({ label: 'Total outstanding', value: money(aging.totalOutstandingCents, { compact: true }) }),
          kpi({ label: 'Current', value: money(aging.aging[0].amountCents, { compact: true }), sub: `${aging.aging[0].count} invoices` }),
          kpi({ label: '31–90 days', value: money(aging.aging[2].amountCents + aging.aging[3].amountCents, { compact: true }), sub: `${aging.aging[2].count + aging.aging[3].count} invoices` }),
          kpi({ label: 'Over 90 days', value: money(aging.aging[4].amountCents, { compact: true }), sub: `${aging.aging[4].count} invoices — collections risk` }),
        ),
        h('div', { class: 'grid main-side' },
          card('A/R aging', { subtitle: 'Outstanding balance by age' },
            rankedBars(
              aging.aging.map((bucket) => ({
                label: bucket.bucket === 'current' ? 'Not yet due' : `${bucket.bucket} days`,
                value: bucket.amountCents,
                color: bucket.bucket === 'current' ? 'var(--ok)' : bucket.bucket === '90+' ? 'var(--danger)' : 'var(--warn)',
              })),
            ),
          ),
          card('Top balances', {},
            rankedBars(aging.byCustomer.slice(0, 6).map((row) => ({ label: `${row.name} (${row.oldestDays}d)`, value: row.balanceCents }))),
          ),
        ),
        h('div', { class: 'filters' },
          h('input', {
            type: 'search', placeholder: 'Search invoice or customer…',
            oninput: (event) => { filters.q = event.target.value; clearTimeout(window.__invTimer); window.__invTimer = setTimeout(load, 220); },
          }),
          select([{ value: '', label: 'All statuses' }, { value: 'draft', label: 'Draft' }, { value: 'sent', label: 'Sent' }, { value: 'partial', label: 'Partially paid' }, { value: 'overdue', label: 'Overdue' }, { value: 'paid', label: 'Paid' }, { value: 'void', label: 'Void' }],
            { value: filters.status, onchange: (event) => { filters.status = event.target.value; load(); } }),
          h('label', { class: 'checkbox' },
            h('input', { type: 'checkbox', onchange: (event) => { filters.outstanding = event.target.checked ? 'true' : ''; load(); } }),
            'Unpaid only',
          ),
          h('span', { class: 'spacer' }),
          h('button', {
            onclick: async () => {
              const result = await api.get('/api/reports/export/invoices');
              downloadCsv(result.filename, result.csv);
            },
          }, '↓ Export CSV'),
        ),
        h(
          'div',
          { class: 'split-pane' },
          card(null, { flush: true },
            h('div', { class: 'pane-list' },
              ...(data.invoices.length
                ? data.invoices.slice(0, 200).map((invoice) =>
                    h('div', {
                      class: `pane-item ${invoice.id === selected?.id ? 'active' : ''}`,
                      onclick: () => { selectedId = invoice.id; draw(); },
                    },
                      h('div', { class: 'row' }, h('span', { class: 'title' }, invoice.number), h('span', { class: 'spacer' }), badge(invoice.status)),
                      h('div', { class: 'sub truncate' }, invoice.customerName),
                      h('div', { class: 'row' },
                        h('span', { class: 'sub' }, invoice.balanceCents > 0 ? `Due ${date(invoice.dueDate)}` : 'Paid in full'),
                        h('b', { class: 'spacer' }, money(invoice.balanceCents > 0 ? invoice.balanceCents : invoice.totalCents)),
                      ),
                    ),
                  )
                : [h('div', { class: 'empty' }, h('p', {}, 'No invoices match.'))]),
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

/**
 * CSV download. The server returns the text; the browser turns it into a file
 * so no temporary file has to exist server-side.
 */
export function downloadCsv(filename, csv) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'export.csv';
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
