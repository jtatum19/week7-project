import { h, mount, select } from './ui.js';
import { money } from './format.js';
import { api } from './api.js';

/**
 * Editable line-item grid shared by estimates, invoices, and work orders.
 *
 * Totals are recomputed locally on every keystroke so the salesperson sees the
 * number change as they type, but the server recomputes them on save — the
 * client's arithmetic is a preview, never the source of truth.
 */
export function lineItemEditor({ items = [], taxRate = 0, discount = null, onChange } = {}) {
  const state = {
    items: items.map((item) => ({ ...item })),
    taxRate,
    discount: discount ? { ...discount } : { type: 'percent', value: 0, reason: '' },
  };

  let priceBook = [];
  const root = h('div', {});
  const totalsBox = h('div', { class: 'totals-box' });
  const tableBox = h('div', { class: 'table-wrap' });

  api.get('/api/pricebook').then((response) => {
    priceBook = response.items.filter((item) => item.active !== false);
    render();
  }).catch(() => {});

  const lineTotal = (item) => Math.round((Number(item.quantity) || 0) * (Number(item.unitPriceCents) || 0));

  function computeTotals() {
    let subtotal = 0;
    let taxable = 0;
    for (const item of state.items) {
      const total = lineTotal(item);
      subtotal += total;
      if (item.taxable !== false) taxable += total;
    }
    let discountAmount = 0;
    const value = Number(state.discount?.value) || 0;
    if (value > 0) {
      discountAmount = state.discount.type === 'percent'
        ? Math.round((subtotal * Math.min(100, value)) / 100)
        : Math.round(value);
      discountAmount = Math.min(discountAmount, subtotal);
    }
    const share = subtotal > 0 ? taxable / subtotal : 0;
    const taxableAfter = Math.max(0, taxable - Math.round(discountAmount * share));
    const tax = Math.round((taxableAfter * (Number(state.taxRate) || 0)) / 100);
    return { subtotal, discountAmount, tax, total: Math.max(0, subtotal - discountAmount + tax) };
  }

  const notify = () => {
    onChange?.({
      lineItems: state.items,
      discount: Number(state.discount?.value) > 0 ? state.discount : null,
      taxRate: state.taxRate,
      totals: computeTotals(),
    });
  };

  function updateItem(index, patch) {
    Object.assign(state.items[index], patch);
    render();
    notify();
  }

  function addItem(item) {
    state.items.push(
      item || { name: '', description: '', type: 'service', quantity: 1, unit: 'ea', unitPriceCents: 0, costCents: 0, taxable: true, estimatedMinutes: 0 },
    );
    render();
    notify();
  }

  function addFromPriceBook(itemId) {
    const source = priceBook.find((item) => item.id === itemId);
    if (!source) return;
    addItem({
      itemId: source.id,
      code: source.code,
      name: source.name,
      description: source.description,
      type: source.type,
      quantity: 1,
      unit: source.unit,
      unitPriceCents: source.unitPriceCents,
      costCents: source.costCents,
      taxable: source.taxable,
      estimatedMinutes: source.estimatedMinutes,
    });
  }

  function render() {
    const rows = state.items.map((item, index) =>
      h(
        'tr',
        {},
        h(
          'td',
          {},
          h('input', {
            value: item.name || '',
            placeholder: 'Description of work or part',
            oninput: (event) => {
              state.items[index].name = event.target.value;
              notify();
            },
          }),
          item.code ? h('div', { class: 'muted mono', style: { fontSize: '11px', marginTop: '2px' } }, item.code) : null,
        ),
        h(
          'td',
          {},
          select(
            [
              { value: 'service', label: 'Service' },
              { value: 'labor', label: 'Labor' },
              { value: 'material', label: 'Material' },
              { value: 'equipment', label: 'Equipment' },
              { value: 'fee', label: 'Fee' },
            ],
            { value: item.type || 'service', onchange: (event) => updateItem(index, { type: event.target.value }) },
          ),
        ),
        h(
          'td',
          { class: 'num' },
          h('input', {
            class: 'qty', type: 'number', step: '0.25', value: item.quantity ?? 1,
            oninput: (event) => {
              state.items[index].quantity = Number(event.target.value);
              renderTotals();
              notify();
            },
          }),
        ),
        h(
          'td',
          { class: 'num' },
          h('input', {
            class: 'price', type: 'number', step: '0.01', value: ((item.unitPriceCents || 0) / 100).toFixed(2),
            oninput: (event) => {
              state.items[index].unitPriceCents = Math.round(Number(event.target.value) * 100);
              renderTotals();
              notify();
            },
          }),
        ),
        h(
          'td',
          { class: 'num' },
          h('label', { class: 'checkbox', style: { justifyContent: 'center' } },
            h('input', {
              type: 'checkbox', checked: item.taxable !== false,
              onchange: (event) => updateItem(index, { taxable: event.target.checked }),
            }),
          ),
        ),
        h('td', { class: 'num strong' }, money(lineTotal(item))),
        h(
          'td',
          { class: 'num' },
          h('button', {
            class: 'ghost sm', title: 'Remove line',
            onclick: () => {
              state.items.splice(index, 1);
              render();
              notify();
            },
          }, '✕'),
        ),
      ),
    );

    mount(
      tableBox,
      h(
        'table',
        { class: 'line-items' },
        h('thead', {}, h('tr', {},
          h('th', {}, 'Item'), h('th', {}, 'Type'), h('th', { class: 'num' }, 'Qty'),
          h('th', { class: 'num' }, 'Rate'), h('th', { class: 'num' }, 'Tax'),
          h('th', { class: 'num' }, 'Amount'), h('th', {}, ''),
        )),
        h('tbody', {}, ...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 7, class: 'muted', style: { textAlign: 'center', padding: '18px' } }, 'No line items yet — add one from the price book below.'))])),
      ),
    );
    renderTotals();
  }

  function renderTotals() {
    const totals = computeTotals();
    mount(
      totalsBox,
      h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Subtotal'), h('b', {}, money(totals.subtotal))),
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'muted' }, 'Discount'),
        h(
          'span',
          { class: 'row', style: { gap: '5px' } },
          h('input', {
            type: 'number', step: '0.01', style: { width: '78px' }, value: state.discount?.value || 0,
            oninput: (event) => {
              state.discount.value = Number(event.target.value);
              renderTotals();
              notify();
            },
          }),
          select([{ value: 'percent', label: '%' }, { value: 'fixed', label: '$' }], {
            style: { width: '58px' }, value: state.discount?.type || 'percent',
            onchange: (event) => {
              state.discount.type = event.target.value;
              renderTotals();
              notify();
            },
          }),
        ),
      ),
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'muted' }, 'Tax'),
        h(
          'span',
          { class: 'row', style: { gap: '5px' } },
          h('input', {
            type: 'number', step: '0.01', style: { width: '68px' }, value: state.taxRate,
            oninput: (event) => {
              state.taxRate = Number(event.target.value);
              renderTotals();
              notify();
            },
          }),
          h('span', { class: 'muted' }, `% = ${money(totals.tax)}`),
        ),
      ),
      h('div', { class: 'row total' }, h('span', {}, 'Total'), h('span', {}, money(totals.total))),
    );
  }

  const picker = h(
    'div',
    { class: 'row', style: { marginTop: '12px', gap: '8px', flexWrap: 'wrap' } },
    h(
      'select',
      {
        style: { maxWidth: '340px' },
        onchange: (event) => {
          if (event.target.value) addFromPriceBook(event.target.value);
          event.target.value = '';
        },
      },
      h('option', { value: '' }, '+ Add from price book…'),
    ),
    h('button', { class: 'sm', onclick: () => addItem() }, '+ Blank line'),
  );

  // Populate the price book dropdown once it loads, grouped by category.
  const refreshPicker = () => {
    const dropdown = picker.querySelector('select');
    if (!dropdown || !priceBook.length || dropdown.options.length > 1) return;
    const byCategory = new Map();
    for (const item of priceBook) {
      if (!byCategory.has(item.category)) byCategory.set(item.category, []);
      byCategory.get(item.category).push(item);
    }
    for (const [category, entries] of byCategory) {
      const group = h('optgroup', { label: category });
      for (const entry of entries) {
        group.append(h('option', { value: entry.id }, `${entry.name} — ${money(entry.unitPriceCents)}`));
      }
      dropdown.append(group);
    }
  };
  const pickerTimer = setInterval(() => {
    refreshPicker();
    if (priceBook.length) clearInterval(pickerTimer);
  }, 150);

  mount(root, tableBox, picker, h('div', { style: { display: 'flex', marginTop: '14px' } }, totalsBox));
  render();

  return {
    element: root,
    get value() {
      return {
        lineItems: state.items,
        discount: Number(state.discount?.value) > 0 ? state.discount : null,
        taxRate: state.taxRate,
        totals: computeTotals(),
      };
    },
  };
}
