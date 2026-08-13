import { api } from '../lib/api.js';
import { h, mount, modal, toastOk, toastError, spinner, select } from '../lib/ui.js';
import { card, badge, avatar, table } from '../lib/components.js';
import { time, duration, money, titleCase, addressLine } from '../lib/format.js';
import { navigate } from '../app.js';

const todayKey = () => new Date().toISOString().slice(0, 10);

const shiftDate = (dateKey, days) => {
  const date = new Date(`${dateKey}T12:00:00`);
  date.setDate(date.getDate() + days);
  return date.toISOString().slice(0, 10);
};

export async function renderSchedule(root) {
  let date = new URLSearchParams(window.location.hash.split('?')[1] || '').get('date') || todayKey();
  let dragging = null;

  async function load() {
    mount(root, spinner());
    const data = await api.get('/api/schedule', { date });
    draw(data);
  }

  /** Both the lane cards and the unscheduled pool share this card renderer. */
  function jobCard(job, { draggable = true } = {}) {
    const tech = job.technicians?.[0];
    const node = h(
      'div',
      {
        class: 'job-card',
        draggable,
        style: { borderLeftColor: tech?.color || 'var(--text-3)' },
        ondragstart: (event) => {
          dragging = job;
          node.classList.add('dragging');
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', job.id);
        },
        ondragend: () => {
          dragging = null;
          node.classList.remove('dragging');
        },
        onclick: () => navigate(`/jobs/${job.id}`),
      },
      h(
        'div',
        { class: 'row', style: { justifyContent: 'space-between' } },
        h('span', { class: 'time' }, job.scheduledStart ? time(job.scheduledStart) : 'Unscheduled'),
        badge(job.priority === 'normal' ? job.status : job.priority),
      ),
      h('div', { class: 'title' }, job.title),
      h('div', { class: 'who' }, job.customerName),
      h('div', { class: 'who truncate' }, job.property ? addressLine(job.property.address) : 'No service address'),
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'badge' }, duration(job.durationMinutes)),
        job.totals?.total ? h('span', { class: 'badge' }, money(job.totals.total)) : null,
        ...(job.skillsRequired || []).slice(0, 2).map((skill) => h('span', { class: 'badge' }, skill)),
      ),
    );
    return node;
  }

  function lane(entry) {
    const { technician, jobs, bookedMinutes, capacityMinutes, utilization } = entry;
    const body = h(
      'div',
      { class: 'lane-body' },
      ...(jobs.length ? jobs.map((job) => jobCard(job)) : [h('div', { class: 'empty-lane' }, 'Drop work here')]),
    );

    const laneNode = h(
      'div',
      {
        class: 'lane',
        ondragover: (event) => {
          event.preventDefault();
          laneNode.classList.add('drop-target');
        },
        ondragleave: () => laneNode.classList.remove('drop-target'),
        ondrop: async (event) => {
          event.preventDefault();
          laneNode.classList.remove('drop-target');
          if (!dragging) return;
          const job = dragging;
          dragging = null;
          try {
            // Dropping onto a lane assigns the tech and, for previously
            // unscheduled work, lands it at the start of the working day.
            const payload = { jobId: job.id, assignedTo: [technician.id] };
            if (!job.scheduledStart) payload.scheduledStart = `${date}T08:00:00`;
            await api.post('/api/schedule/assign', payload);
            toastOk(`${job.number} assigned to ${technician.name}`);
            load();
          } catch (error) {
            toastError(error);
          }
        },
      },
      h(
        'div',
        { class: 'lane-head' },
        h(
          'div',
          { class: 'row' },
          avatar(technician.name, technician.color, 'sm'),
          h('b', {}, technician.name),
          h(
            'button',
            {
              class: 'ghost sm spacer', title: 'Optimize this route',
              onclick: () => optimizeFor(technician),
            },
            '⟿',
          ),
        ),
        h('div', { class: 'util' }, `${jobs.length} stops · ${duration(bookedMinutes)} of ${duration(capacityMinutes)}`),
        h(
          'div',
          { class: 'util-bar' },
          h('span', {
            class: utilization > 100 ? 'over' : utilization > 85 ? 'hot' : '',
            style: { width: `${Math.min(100, utilization)}%` },
          }),
        ),
      ),
      body,
    );
    return laneNode;
  }

  async function optimizeFor(technician) {
    try {
      const preview = await api.post('/api/schedule/optimize', { technicianId: technician.id, date, apply: false });
      if (!preview.stops.length) {
        toastOk(`${technician.name} has no mapped stops on ${date}.`);
        return;
      }

      const confirmed = await modal({
        title: `Optimize ${technician.name}'s route`,
        wide: true,
        body: h(
          'div',
          {},
          h(
            'div',
            { class: 'grid k3', style: { marginBottom: '16px' } },
            h('div', { class: 'kpi' }, h('div', { class: 'label' }, 'Drive time'),
              h('div', { class: 'value' }, `${preview.totals.driveMinutes}m`),
              h('div', { class: 'sub' }, `was ${preview.unoptimized.driveMinutes}m`)),
            h('div', { class: 'kpi' }, h('div', { class: 'label' }, 'Time saved'),
              h('div', { class: 'value' }, `${preview.savedMinutes}m`),
              h('div', { class: 'sub' }, `${preview.improvementPercent}% less driving`)),
            h('div', { class: 'kpi' }, h('div', { class: 'label' }, 'Miles saved'),
              h('div', { class: 'value' }, preview.savedMiles),
              h('div', { class: 'sub' }, `${preview.totals.driveMiles} mi total`)),
          ),
          preview.missingLocation
            ? h('div', { class: 'badge warn', style: { marginBottom: '12px' } }, `${preview.missingLocation} job(s) skipped — no map coordinates`)
            : null,
          table(
            [
              { label: '#', render: (stop) => stop.sequence },
              { label: 'Arrive', render: (stop) => stop.arrival },
              { label: 'Work order', render: (stop) => `${stop.number} · ${stop.title}` },
              { label: 'Drive', num: true, render: (stop) => `${stop.driveMinutes}m / ${stop.driveMiles}mi` },
              {
                label: 'Window',
                render: (stop) =>
                  stop.lateMinutes ? h('span', { class: 'badge danger' }, `${stop.lateMinutes}m late`) : h('span', { class: 'badge ok' }, 'On time'),
              },
            ],
            preview.stops,
          ),
        ),
        footer: (close) => [
          h('button', { onclick: () => close(false) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => close(true) }, `Apply — save ${preview.savedMinutes} min`),
        ],
      });

      if (!confirmed) return;
      await api.post('/api/schedule/optimize', { technicianId: technician.id, date, apply: true });
      toastOk(`Route re-sequenced. ${preview.savedMinutes} minutes of driving saved.`);
      load();
    } catch (error) {
      toastError(error);
    }
  }

  async function autoDispatch() {
    try {
      const preview = await api.post('/api/schedule/auto-dispatch', { date, apply: false });
      const confirmed = await modal({
        title: `Auto-dispatch for ${date}`,
        wide: true,
        body: h(
          'div',
          {},
          h(
            'div',
            { class: 'grid k3', style: { marginBottom: '16px' } },
            h('div', { class: 'kpi' }, h('div', { class: 'label' }, 'Will assign'), h('div', { class: 'value' }, preview.summary.assigned)),
            h('div', { class: 'kpi' }, h('div', { class: 'label' }, 'Cannot place'), h('div', { class: 'value' }, preview.summary.unassigned)),
            h('div', { class: 'kpi' }, h('div', { class: 'label' }, 'Total driving'), h('div', { class: 'value' }, `${preview.summary.totalDriveMiles} mi`)),
          ),
          preview.assignments.length
            ? table(
                [
                  { label: 'Work order', render: (row) => `${row.number} · ${row.title}` },
                  { label: 'Technician', render: (row) => row.technicianName },
                  { label: 'Added drive', num: true, render: (row) => `+${row.addedMinutes}m` },
                ],
                preview.assignments,
              )
            : h('p', { class: 'muted' }, 'Nothing could be placed automatically.'),
          preview.unassigned.length
            ? h(
                'div',
                { style: { marginTop: '16px' } },
                h('h3', { style: { marginBottom: '8px' } }, 'Could not be placed'),
                ...preview.unassigned.map((item) =>
                  h('div', { class: 'attention-item' },
                    h('div', { class: 'sev medium' }),
                    h('div', {}, h('b', {}, item.number || 'Job'), ' — ', h('span', { class: 'muted' }, item.reason)),
                  ),
                ),
              )
            : null,
        ),
        footer: (close) => [
          h('button', { onclick: () => close(false) }, 'Cancel'),
          h('button', { class: 'primary', disabled: !preview.summary.assigned, onclick: () => close(true) }, `Assign ${preview.summary.assigned} job(s)`),
        ],
      });

      if (!confirmed) return;
      const result = await api.post('/api/schedule/auto-dispatch', { date, apply: true });
      toastOk(`Assigned ${result.summary.assigned} work order(s).`);
      load();
    } catch (error) {
      toastError(error);
    }
  }

  function draw(data) {
    const pool = card(
      'Unscheduled work',
      { subtitle: `${data.unscheduled.length} waiting`, actions: h('button', { class: 'sm primary', onclick: autoDispatch }, '⚡ Auto-dispatch') },
      data.unscheduled.length
        ? h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: '9px' } },
            ...data.unscheduled.map((job) => jobCard(job)),
          )
        : h('div', { class: 'empty' }, h('p', {}, 'Everything is scheduled.')),
    );

    const totalStops = data.lanes.reduce((total, entry) => total + entry.jobs.length, 0);

    mount(
      root,
      h(
        'div',
        { class: 'stack' },
        h(
          'div',
          { class: 'row wrap' },
          h('button', { onclick: () => { date = shiftDate(date, -1); load(); } }, '‹ Previous'),
          h('input', {
            type: 'date', value: date, style: { width: '168px' },
            onchange: (event) => { date = event.target.value || todayKey(); load(); },
          }),
          h('button', { onclick: () => { date = shiftDate(date, 1); load(); } }, 'Next ›'),
          h('button', { onclick: () => { date = todayKey(); load(); } }, 'Today'),
          h('span', { class: 'muted spacer' }, `${totalStops} scheduled · ${data.unassigned.length} unassigned`),
          h('button', { onclick: () => navigate(`/routes?date=${date}`) }, '⟿ View on map'),
        ),
        // The board gets the full width — six technician lanes never fit beside
        // a sidebar — and the unscheduled pool sits underneath it.
        h('div', { class: 'board' }, ...data.lanes.map(lane)),
        pool,
        data.unassigned.length
          ? card('Scheduled but unassigned', { subtitle: 'These have a time but nobody to run them' },
              h('div', { class: 'row wrap' }, ...data.unassigned.map((job) => jobCard(job))))
          : null,
      ),
    );
  }

  await load();
}
