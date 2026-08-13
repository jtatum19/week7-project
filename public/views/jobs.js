import { api } from '../lib/api.js';
import { h, mount, modal, field, input, select, readForm, toastOk, toastError, spinner, confirmDialog } from '../lib/ui.js';
import { card, table, badge, avatar, kpi, statLine } from '../lib/components.js';
import { money, dateTime, date, time, duration, titleCase, addressLine, phone, relative } from '../lib/format.js';
import { lineItemEditor } from '../lib/lineeditor.js';
import { navigate, store } from '../app.js';
import { newJobForCustomer } from './customers.js';

const STATUS_FLOW = ['unscheduled', 'scheduled', 'dispatched', 'en_route', 'in_progress', 'completed', 'invoiced'];

export async function renderJobs(root) {
  const filters = { status: '', q: '' };

  async function load() {
    const box = document.getElementById('job-list');
    if (box) mount(box, spinner());
    const data = await api.get('/api/jobs', { ...filters, limit: 400 });
    mount(
      box,
      h('div', { class: 'muted', style: { padding: '0 16px 10px' } }, `${data.total} work order${data.total === 1 ? '' : 's'}`),
      table(
        [
          { label: 'Number', render: (job) => h('b', {}, job.number) },
          {
            label: 'Work',
            render: (job) => h('div', {}, h('div', { class: 'strong truncate' }, job.title), h('div', { class: 'muted', style: { fontSize: '12px' } }, job.customerName)),
          },
          { label: 'Type', render: (job) => h('span', { class: 'muted' }, job.jobType) },
          { label: 'Scheduled', render: (job) => (job.scheduledStart ? h('span', { title: dateTime(job.scheduledStart) }, dateTime(job.scheduledStart)) : h('span', { class: 'badge warn' }, 'Unscheduled')) },
          {
            label: 'Technician',
            render: (job) =>
              job.technicians.length
                ? h('div', { class: 'row', style: { gap: '4px' } }, ...job.technicians.map((tech) => avatar(tech.name, tech.color, 'sm')))
                : h('span', { class: 'badge danger' }, 'Unassigned'),
          },
          { label: 'Priority', render: (job) => badge(job.priority) },
          { label: 'Status', render: (job) => badge(job.status) },
          { label: 'Value', num: true, render: (job) => money(job.totals.total) },
        ],
        data.jobs,
        { onRowClick: (job) => navigate(`/jobs/${job.id}`), emptyMessage: 'No work orders match these filters.' },
      ),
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
          type: 'search', placeholder: 'Search number, title, customer…', style: { minWidth: '260px' },
          oninput: (event) => { filters.q = event.target.value; clearTimeout(window.__jobTimer); window.__jobTimer = setTimeout(load, 220); },
        }),
        select(
          [
            { value: '', label: 'All statuses' },
            { value: 'unscheduled', label: 'Unscheduled' },
            { value: 'scheduled,dispatched', label: 'Scheduled' },
            { value: 'en_route,in_progress', label: 'In the field' },
            { value: 'on_hold', label: 'On hold' },
            { value: 'completed', label: 'Completed (not invoiced)' },
            { value: 'invoiced', label: 'Invoiced' },
          ],
          { onchange: (event) => { filters.status = event.target.value; load(); } },
        ),
        h('span', { class: 'spacer' }),
        h('button', { onclick: () => navigate('/schedule') }, '▦ Dispatch board'),
        h('button', { class: 'primary', onclick: () => pickCustomerThenCreate() }, '+ New work order'),
      ),
      card(null, { flush: true }, h('div', { id: 'job-list' }, spinner())),
    ),
  );

  await load();
}

/** New work orders start from a customer, so ask for one first. */
async function pickCustomerThenCreate() {
  const { customers } = await api.get('/api/customers', { limit: 500 });
  const chosen = await modal({
    title: 'Which customer?',
    body: () =>
      h('div', {},
        field('Customer', select(customers.map((customer) => ({ value: customer.id, label: `${customer.name} — ${customer.billingAddress?.city || ''}` })), { id: 'customer-pick' })),
        h('p', { class: 'muted' }, 'Need a new customer? Add them from the Customers page first.'),
      ),
    footer: (close) => [
      h('button', { onclick: () => close(null) }, 'Cancel'),
      h('button', { class: 'primary', onclick: () => close(document.getElementById('customer-pick').value) }, 'Continue'),
    ],
  });
  if (!chosen) return;
  const detail = await api.get(`/api/customers/${chosen}`);
  const job = await newJobForCustomer(detail);
  if (job) navigate(`/jobs/${job.id}`);
}

// ── Detail ────────────────────────────────────────────────────────────────

export async function renderJobDetail(root, jobId, { setTitle }) {
  let job = (await api.get(`/api/jobs/${jobId}`)).job;
  setTitle(`${job.number} · ${job.title}`);

  const reload = async () => {
    job = (await api.get(`/api/jobs/${jobId}`)).job;
    draw();
  };

  async function setStatus(status) {
    try {
      let body = { status };
      if (status === 'completed') {
        const signature = await modal({
          title: 'Complete work order',
          body: () =>
            h('form', { id: 'complete-form', onsubmit: (event) => event.preventDefault() },
              field('Work performed', h('textarea', { name: 'notes', placeholder: 'What was found, what was done, what to watch.' })),
              field('Customer signature (name)', input({ name: 'name', placeholder: 'Printed name of the person signing' })),
            ),
          footer: (close) => [
            h('button', { onclick: () => close(null) }, 'Cancel'),
            h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('complete-form'))) }, 'Mark complete'),
          ],
        });
        if (!signature) return;
        body = { status, notes: signature.notes, ...(signature.name ? { signature: { name: signature.name } } : {}) };
      }
      await api.post(`/api/jobs/${jobId}/status`, body);
      toastOk(`Work order moved to ${titleCase(status)}.`);
      reload();
    } catch (error) {
      toastError(error);
    }
  }

  async function editLineItems() {
    const editor = lineItemEditor({ items: job.lineItems, taxRate: job.taxRate, discount: job.discount });
    const saved = await modal({
      title: `Line items — ${job.number}`,
      wide: true,
      body: editor.element,
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(editor.value) }, 'Save'),
      ],
    });
    if (!saved) return;
    try {
      await api.patch(`/api/jobs/${jobId}`, { lineItems: saved.lineItems, discount: saved.discount, taxRate: saved.taxRate });
      toastOk('Line items saved.');
      reload();
    } catch (error) {
      toastError(error);
    }
  }

  async function addNote() {
    const result = await modal({
      title: 'Add note',
      body: () =>
        h('form', { id: 'note-form', onsubmit: (event) => event.preventDefault() },
          field('Note', h('textarea', { name: 'text', required: true })),
          field('Visibility', select([{ value: 'internal', label: 'Internal only' }, { value: 'customer', label: 'Visible to customer' }], { name: 'visibility' })),
        ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('note-form'))) }, 'Add note'),
      ],
    });
    if (!result?.text) return;
    await api.post(`/api/jobs/${jobId}/notes`, result);
    reload();
  }

  async function logTime() {
    const result = await modal({
      title: 'Log time',
      body: () =>
        h('form', { id: 'time-form', onsubmit: (event) => event.preventDefault() },
          field('Minutes', input({ name: 'minutes', type: 'number', value: 60, min: 1 })),
          field('Type', select([{ value: 'labor', label: 'Labor' }, { value: 'travel', label: 'Travel' }, { value: 'break', label: 'Break' }], { name: 'kind' })),
          field('Note', input({ name: 'note' })),
        ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('time-form'))) }, 'Log time'),
      ],
    });
    if (!result) return;
    await api.post(`/api/jobs/${jobId}/time`, result);
    toastOk('Time logged.');
    reload();
  }

  async function assignTech() {
    const [{ users }, { suggestions }] = await Promise.all([
      api.get('/api/users'),
      api.get(`/api/jobs/${jobId}/suggested-techs`).catch(() => ({ suggestions: [] })),
    ]);
    const techs = users.filter((user) => user.role === 'tech' && user.active !== false);

    const chosen = await modal({
      title: 'Assign technician',
      wide: true,
      body: h(
        'div',
        {},
        suggestions.length
          ? h('div', {},
              h('p', { class: 'muted' }, 'Ranked by added drive time for the scheduled day, skills first.'),
              table(
                [
                  { label: 'Technician', render: (row) => row.name },
                  { label: 'Eligible', render: (row) => (row.eligible ? h('span', { class: 'badge ok' }, 'Skills match') : h('span', { class: 'badge danger' }, row.reason || 'Not eligible')) },
                  { label: 'Current stops', num: true, render: (row) => row.currentStops ?? '—' },
                  { label: 'Added drive', num: true, render: (row) => (row.addedMinutes === undefined ? '—' : `+${row.addedMinutes}m`) },
                  {
                    label: '',
                    render: (row) => h('button', { class: 'sm primary', onclick: () => window.__pickTech(row.technicianId) }, 'Assign'),
                  },
                ],
                suggestions,
              ),
            )
          : h('div', {}, field('Technician', select(techs.map((tech) => ({ value: tech.id, label: tech.name })), { id: 'tech-pick' }))),
      ),
      footer: (close) => [h('button', { onclick: () => close(null) }, 'Cancel')],
      onOpen: (_overlay, close) => {
        window.__pickTech = (technicianId) => close(technicianId);
      },
    });

    if (!chosen) return;
    try {
      await api.post('/api/schedule/assign', { jobId, assignedTo: [chosen] });
      toastOk('Technician assigned.');
      reload();
    } catch (error) {
      toastError(error);
    }
  }

  async function reschedule() {
    const result = await modal({
      title: 'Reschedule',
      body: () =>
        h('form', { id: 'resched-form', onsubmit: (event) => event.preventDefault() },
          field('Date & time', input({
            name: 'scheduledStart', type: 'datetime-local',
            value: job.scheduledStart ? new Date(job.scheduledStart).toISOString().slice(0, 16) : '',
          })),
          field('Duration (minutes)', input({ name: 'durationMinutes', type: 'number', value: job.durationMinutes, step: 15 })),
        ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('resched-form'))) }, 'Save'),
      ],
    });
    if (!result) return;
    try {
      await api.post('/api/schedule/assign', {
        jobId,
        scheduledStart: result.scheduledStart ? new Date(result.scheduledStart).toISOString() : null,
        durationMinutes: result.durationMinutes,
      });
      toastOk('Schedule updated.');
      reload();
    } catch (error) {
      toastError(error);
    }
  }

  async function createInvoice() {
    try {
      const response = await api.post('/api/invoices', { jobId });
      toastOk(`${response.invoice.number} created.`);
      navigate('/invoices');
    } catch (error) {
      toastError(error);
    }
  }

  function nextActions() {
    const index = STATUS_FLOW.indexOf(job.status);
    const buttons = [];
    if (job.status === 'unscheduled') buttons.push(h('button', { class: 'primary', onclick: reschedule }, 'Schedule'));
    else if (index >= 1 && index < 5) {
      const next = STATUS_FLOW[index + 1];
      buttons.push(h('button', { class: 'primary', onclick: () => setStatus(next) }, `Mark ${titleCase(next)}`));
    }
    if (job.status === 'completed' && !job.invoiceId) buttons.push(h('button', { class: 'primary', onclick: createInvoice }, '▤ Create invoice'));
    if (job.invoiceId) buttons.push(h('button', { onclick: () => navigate('/invoices') }, 'View invoice'));
    if (!['completed', 'invoiced', 'cancelled'].includes(job.status)) {
      buttons.push(h('button', { onclick: () => setStatus('on_hold') }, 'Put on hold'));
      buttons.push(h('button', {
        onclick: async () => {
          if (await confirmDialog(`Cancel ${job.number}? This cannot be undone from here.`, { danger: true, confirmLabel: 'Cancel work order' })) {
            setStatus('cancelled');
          }
        },
      }, 'Cancel job'));
    }
    return buttons;
  }

  function draw() {
    const overview = card(
      'Details',
      { actions: h('button', { class: 'sm', onclick: reschedule }, 'Reschedule') },
      statLine('Customer', h('a', { href: `#/customers/${job.customerId}` }, job.customerName)),
      statLine('Phone', phone(job.customerPhone) || '—'),
      statLine('Address', job.property ? addressLine(job.property.address) : '—'),
      job.property?.gateCode ? statLine('Gate code', job.property.gateCode) : null,
      statLine('Type', job.jobType),
      statLine('Priority', badge(job.priority)),
      statLine('Scheduled', job.scheduledStart ? dateTime(job.scheduledStart) : 'Not scheduled'),
      statLine('Arrival window', job.arrivalWindow || 'None promised'),
      statLine('Estimated duration', duration(job.durationMinutes)),
      statLine('Logged time', duration(job.loggedMinutes)),
      job.skillsRequired?.length ? statLine('Skills', job.skillsRequired.join(', ')) : null,
      job.completedAt ? statLine('Completed', dateTime(job.completedAt)) : null,
      job.signature?.name ? statLine('Signed by', `${job.signature.name} — ${date(job.signature.signedAt)}`) : null,
    );

    const money_ = card(
      'Pricing',
      { actions: job.status !== 'invoiced' ? h('button', { class: 'sm', onclick: editLineItems }, 'Edit line items') : null },
      job.lineItems.length
        ? h('div', {},
            table(
              [
                { label: 'Item', render: (item) => h('div', {}, h('div', {}, item.name), item.code ? h('div', { class: 'muted mono', style: { fontSize: '11px' } }, item.code) : null) },
                { label: 'Qty', num: true, render: (item) => item.quantity },
                { label: 'Rate', num: true, render: (item) => money(item.unitPriceCents) },
                { label: 'Amount', num: true, render: (item) => money(item.quantity * item.unitPriceCents) },
              ],
              job.lineItems,
            ),
            h('div', { style: { display: 'flex', marginTop: '14px' } },
              h('div', { class: 'totals-box' },
                h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Subtotal'), h('b', {}, money(job.totals.subtotal))),
                job.totals.discountAmount ? h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Discount'), h('b', {}, `-${money(job.totals.discountAmount)}`)) : null,
                h('div', { class: 'row' }, h('span', { class: 'muted' }, `Tax (${job.totals.taxRate}%)`), h('b', {}, money(job.totals.tax))),
                h('div', { class: 'row total' }, h('span', {}, 'Total'), h('span', {}, money(job.totals.total))),
                h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Gross margin'), h('span', { class: 'badge ok' }, `${job.totals.marginPercent}%`)),
              ),
            ),
          )
        : h('div', { class: 'empty' }, h('p', {}, 'No line items priced yet.'), h('button', { class: 'primary', onclick: editLineItems }, 'Add line items')),
    );

    const crew = card(
      'Crew & time',
      { actions: h('div', { class: 'row', style: { gap: '6px' } }, h('button', { class: 'sm', onclick: assignTech }, 'Assign'), h('button', { class: 'sm', onclick: logTime }, 'Log time')) },
      job.technicians.length
        ? h('div', { class: 'stack tight' }, ...job.technicians.map((tech) =>
            h('div', { class: 'row' }, avatar(tech.name, tech.color, 'sm'), h('b', {}, tech.name), h('span', { class: 'muted spacer' }, phone(tech.phone))),
          ))
        : h('p', { class: 'muted' }, 'Nobody assigned yet.'),
      job.timeEntries?.length
        ? h('div', { style: { marginTop: '12px' } },
            ...job.timeEntries.map((entry) =>
              h('div', { class: 'stat-line' }, h('span', { class: 'muted' }, `${titleCase(entry.kind)} · ${date(entry.at)}`), h('b', {}, duration(entry.minutes))),
            ),
          )
        : null,
    );

    const checklist = job.checklist?.length
      ? card('Checklist', { subtitle: `${job.checklist.filter((item) => item.done).length} of ${job.checklist.length} complete` },
          ...job.checklist.map((item) =>
            h('label', { class: 'checkbox', style: { padding: '5px 0' } },
              h('input', {
                type: 'checkbox', checked: item.done,
                onchange: async () => {
                  await api.post(`/api/jobs/${jobId}/checklist/${item.id}`, { done: !item.done });
                  reload();
                },
              }),
              h('span', { style: item.done ? { textDecoration: 'line-through', color: 'var(--text-3)' } : {} }, item.text),
            ),
          ),
        )
      : null;

    const notes = card(
      'Notes',
      { actions: h('button', { class: 'sm', onclick: addNote }, '+ Note') },
      job.notes?.length
        ? h('div', { class: 'feed' }, ...job.notes.slice().reverse().map((note) =>
            h('div', { class: 'feed-item' },
              h('div', { class: 'feed-dot', style: { background: note.visibility === 'customer' ? 'var(--ok)' : 'var(--text-3)' } }),
              h('div', { style: { flex: 1 } },
                h('div', {}, note.text),
                h('div', { class: 'when' }, `${note.authorName} · ${relative(note.at)} · ${note.visibility === 'customer' ? 'shared with customer' : 'internal'}`),
              ),
            ),
          ))
        : h('p', { class: 'muted' }, 'No notes yet.'),
      job.description ? h('div', { style: { marginTop: '12px', paddingTop: '12px', borderTop: '1px solid var(--border)' } }, h('b', {}, 'Original request'), h('p', { class: 'muted' }, job.description)) : null,
      job.completionNotes ? h('div', { style: { marginTop: '12px' } }, h('b', {}, 'Work performed'), h('p', { class: 'muted' }, job.completionNotes)) : null,
    );

    mount(
      root,
      h(
        'div',
        { class: 'stack' },
        h(
          'div',
          { class: 'row wrap' },
          h('button', { class: 'ghost', onclick: () => navigate('/jobs') }, '‹ All work orders'),
          badge(job.status),
          badge(job.priority),
          h('span', { class: 'spacer' }),
          ...nextActions(),
        ),
        h('div', { class: 'grid main-side', style: { alignItems: 'start' } },
          h('div', { class: 'stack' }, money_, notes),
          h('div', { class: 'stack' }, overview, crew, checklist),
        ),
      ),
    );
  }

  draw();
}
