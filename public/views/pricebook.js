import { api } from '../lib/api.js';
import { h, mount, modal, field, input, select, readForm, toastOk, toastError, spinner } from '../lib/ui.js';
import { card, table, badge, kpi } from '../lib/components.js';
import { money, titleCase, duration } from '../lib/format.js';

export async function renderPriceBook(root) {
  const filters = { q: '', category: '', type: '', lowStock: '' };
  let data = null;

  async function load() {
    data = await api.get('/api/pricebook', filters);
    draw();
  }

  async function itemForm(existing) {
    const result = await modal({
      title: existing ? `Edit ${existing.name}` : 'New price book item',
      body: () =>
        h('form', { id: 'item-form', onsubmit: (event) => event.preventDefault() },
          h('div', { class: 'field-row' },
            field('Name *', input({ name: 'name', value: existing?.name || '', required: true })),
            field('Code / SKU', input({ name: 'code', value: existing?.code || '' })),
          ),
          field('Description', h('textarea', { name: 'description' }, existing?.description || '')),
          h('div', { class: 'field-row three' },
            field('Category', input({ name: 'category', value: existing?.category || 'General' })),
            field('Type', select(['service', 'labor', 'material', 'equipment', 'fee'].map((value) => ({ value, label: titleCase(value) })), { name: 'type', value: existing?.type || 'service' })),
            field('Unit', input({ name: 'unit', value: existing?.unit || 'ea' })),
          ),
          h('div', { class: 'field-row three' },
            field('Price ($)', input({ name: 'price', type: 'number', step: '0.01', value: ((existing?.unitPriceCents || 0) / 100).toFixed(2) })),
            field('Cost ($)', input({ name: 'cost', type: 'number', step: '0.01', value: ((existing?.costCents || 0) / 100).toFixed(2) }), 'Drives margin reporting'),
            field('Minutes', input({ name: 'estimatedMinutes', type: 'number', value: existing?.estimatedMinutes || 0 }), 'Used to estimate job duration'),
          ),
          h('label', { class: 'checkbox', style: { marginBottom: '10px' } },
            h('input', { type: 'checkbox', name: 'taxable', checked: existing ? existing.taxable !== false : true }), 'Taxable'),
          h('label', { class: 'checkbox', style: { marginBottom: '10px' } },
            h('input', { type: 'checkbox', name: 'trackInventory', checked: Boolean(existing?.trackInventory) }), 'Track inventory'),
          h('div', { class: 'field-row three' },
            field('On hand', input({ name: 'qtyOnHand', type: 'number', value: existing?.qtyOnHand || 0 })),
            field('Reorder at', input({ name: 'reorderPoint', type: 'number', value: existing?.reorderPoint || 0 })),
            field('Vendor', input({ name: 'preferredVendor', value: existing?.preferredVendor || '' })),
          ),
        ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('item-form'))) }, existing ? 'Save' : 'Create item'),
      ],
    });
    if (!result) return;

    const payload = {
      name: result.name,
      code: result.code,
      description: result.description,
      category: result.category,
      type: result.type,
      unit: result.unit,
      unitPriceCents: Math.round(Number(result.price) * 100),
      costCents: Math.round(Number(result.cost) * 100),
      estimatedMinutes: result.estimatedMinutes,
      taxable: result.taxable,
      trackInventory: result.trackInventory,
      qtyOnHand: result.qtyOnHand,
      reorderPoint: result.reorderPoint,
      preferredVendor: result.preferredVendor,
    };
    try {
      if (existing) await api.patch(`/api/pricebook/${existing.id}`, payload);
      else await api.post('/api/pricebook', payload);
      toastOk(existing ? 'Item updated.' : 'Item added.');
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function adjustStock(item) {
    const result = await modal({
      title: `Adjust stock — ${item.name}`,
      body: () =>
        h('form', { id: 'adjust-form', onsubmit: (event) => event.preventDefault() },
          h('p', { class: 'muted' }, `Currently on hand: ${item.qtyOnHand}`),
          field('Change by', input({ name: 'delta', type: 'number', value: 1 }), 'Use a negative number to remove stock'),
          field('Reason', input({ name: 'reason', placeholder: 'Received PO, used on WO-3412, cycle count…' })),
        ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('adjust-form'))) }, 'Apply'),
      ],
    });
    if (!result) return;
    try {
      await api.post(`/api/pricebook/${item.id}/adjust`, { delta: result.delta, reason: result.reason });
      toastOk('Stock adjusted.');
      load();
    } catch (error) {
      toastError(error);
    }
  }

  function draw() {
    const tracked = data.items.filter((item) => item.trackInventory);
    const stockValue = tracked.reduce((total, item) => total + item.qtyOnHand * item.costCents, 0);
    const averageMargin = data.items.length
      ? Math.round((data.items.reduce((total, item) => total + item.marginPercent, 0) / data.items.length) * 10) / 10
      : 0;

    mount(
      root,
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'grid k4' },
          kpi({ label: 'Catalog items', value: data.items.length, sub: `${data.categories.length} categories` }),
          kpi({ label: 'Average margin', value: `${averageMargin}%`, sub: 'Across the price book' }),
          kpi({ label: 'Inventory value', value: money(stockValue, { compact: true }), sub: `${tracked.length} tracked items` }),
          kpi({ label: 'Low stock', value: data.lowStockCount, sub: data.lowStockCount ? 'Reorder needed' : 'Everything stocked' }),
        ),
        h('div', { class: 'filters' },
          h('input', {
            type: 'search', placeholder: 'Search catalog…', style: { minWidth: '240px' },
            oninput: (event) => { filters.q = event.target.value; clearTimeout(window.__pbTimer); window.__pbTimer = setTimeout(load, 200); },
          }),
          select([{ value: '', label: 'All categories' }, ...data.categories.map((category) => ({ value: category, label: category }))],
            { value: filters.category, onchange: (event) => { filters.category = event.target.value; load(); } }),
          select([{ value: '', label: 'All types' }, ...['service', 'labor', 'material', 'equipment', 'fee'].map((value) => ({ value, label: titleCase(value) }))],
            { value: filters.type, onchange: (event) => { filters.type = event.target.value; load(); } }),
          h('label', { class: 'checkbox' },
            h('input', { type: 'checkbox', checked: filters.lowStock === 'true', onchange: (event) => { filters.lowStock = event.target.checked ? 'true' : ''; load(); } }),
            'Low stock only',
          ),
          h('span', { class: 'spacer' }),
          h('button', { class: 'primary', onclick: () => itemForm(null) }, '+ New item'),
        ),
        card(null, { flush: true },
          table(
            [
              {
                label: 'Item',
                render: (item) => h('div', {},
                  h('div', { class: 'strong' }, item.name),
                  h('div', { class: 'muted mono', style: { fontSize: '11px' } }, `${item.code} · ${item.category}`),
                ),
              },
              { label: 'Type', render: (item) => h('span', { class: 'badge' }, titleCase(item.type)) },
              { label: 'Time', num: true, render: (item) => (item.estimatedMinutes ? duration(item.estimatedMinutes) : '—') },
              { label: 'Cost', num: true, render: (item) => money(item.costCents) },
              { label: 'Price', num: true, render: (item) => h('b', {}, money(item.unitPriceCents)) },
              {
                label: 'Margin', num: true,
                render: (item) => h('span', { class: `badge ${item.marginPercent >= 45 ? 'ok' : item.marginPercent >= 25 ? 'warn' : 'danger'}` }, `${item.marginPercent}%`),
              },
              {
                label: 'Stock', num: true,
                render: (item) =>
                  item.trackInventory
                    ? h('span', { class: item.lowStock ? 'badge danger' : 'badge' }, `${item.qtyOnHand} / reorder ${item.reorderPoint}`)
                    : h('span', { class: 'muted' }, '—'),
              },
              {
                label: '',
                render: (item) =>
                  h('div', { class: 'row', style: { gap: '4px' } },
                    item.trackInventory ? h('button', { class: 'sm ghost', onclick: (event) => { event.stopPropagation(); adjustStock(item); } }, '±') : null,
                    h('button', { class: 'sm ghost', onclick: (event) => { event.stopPropagation(); itemForm(item); } }, 'Edit'),
                  ),
              },
            ],
            data.items,
            { emptyMessage: 'No catalog items match.' },
          ),
        ),
      ),
    );
  }

  mount(root, spinner());
  await load();
}
