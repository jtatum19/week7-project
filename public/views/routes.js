import { api } from '../lib/api.js';
import { h, mount, toastOk, toastError, spinner } from '../lib/ui.js';
import { card, kpi, routeMap, avatar, table, badge } from '../lib/components.js';
import { duration, time, addressLine } from '../lib/format.js';
import { navigate } from '../app.js';

export async function renderRoutes(root) {
  const params = new URLSearchParams(window.location.hash.split('?')[1] || '');
  let date = params.get('date') || new Date().toISOString().slice(0, 10);
  let highlight = null;

  async function load() {
    mount(root, spinner());
    const data = await api.get('/api/routes', { date });
    draw(data);
  }

  async function optimizeAll(routes) {
    const candidates = routes.filter((route) => route.savedMinutes > 0);
    if (!candidates.length) {
      toastOk('Every route is already optimal for this day.');
      return;
    }
    try {
      let saved = 0;
      for (const route of candidates) {
        const result = await api.post('/api/schedule/optimize', {
          technicianId: route.technician.id,
          date,
          apply: true,
        });
        saved += result.savedMinutes;
      }
      toastOk(`Re-sequenced ${candidates.length} route(s) — ${saved} minutes of driving saved.`);
      load();
    } catch (error) {
      toastError(error);
    }
  }

  function draw(data) {
    const active = data.routes.filter((route) => route.current.length);

    const summary = h(
      'div',
      { class: 'grid k4' },
      kpi({ label: 'Stops scheduled', value: data.totals.stops, sub: `${active.length} technicians out` }),
      kpi({ label: 'Drive time as scheduled', value: duration(data.totals.driveMinutes) }),
      kpi({ label: 'Potential time saved', value: duration(data.totals.potentialSavedMinutes), sub: 'By re-sequencing stops' }),
      kpi({ label: 'Potential miles saved', value: `${data.totals.potentialSavedMiles} mi`, sub: 'Fuel and wear' }),
    );

    const detail = active.map((route) =>
      card(
        null,
        {},
        h(
          'div',
          { class: 'row', style: { marginBottom: '10px' } },
          avatar(route.technician.name, route.technician.color, 'sm'),
          h('b', {}, route.technician.name),
          h('span', { class: 'badge' }, `${route.current.length} stops`),
          h('span', { class: 'badge' }, `${route.asScheduled.driveMiles} mi`),
          route.savedMinutes > 0
            ? h('span', { class: 'badge warn' }, `${route.savedMinutes}m savable`)
            : h('span', { class: 'badge ok' }, 'Optimal'),
          h(
            'button',
            {
              class: 'sm spacer',
              onclick: async () => {
                try {
                  const result = await api.post('/api/schedule/optimize', { technicianId: route.technician.id, date, apply: true });
                  toastOk(`${route.technician.name}: saved ${result.savedMinutes} minutes.`);
                  load();
                } catch (error) {
                  toastError(error);
                }
              },
            },
            'Optimize',
          ),
        ),
        table(
          [
            { label: '#', render: (stop) => stop.sequence },
            { label: 'Work order', render: (stop) => h('span', {}, h('b', {}, stop.number), ' · ', stop.title) },
            { label: 'Address', render: (stop) => h('span', { class: 'muted truncate' }, addressLine(stop.address)) },
            { label: 'Duration', num: true, render: (stop) => duration(stop.durationMinutes) },
            { label: 'Priority', render: (stop) => badge(stop.priority) },
          ],
          route.current,
          { onRowClick: (stop) => navigate(`/jobs/${stop.id}`) },
        ),
      ),
    );

    mount(
      root,
      h(
        'div',
        { class: 'stack' },
        h(
          'div',
          { class: 'row wrap' },
          h('input', {
            type: 'date', value: date, style: { width: '168px' },
            onchange: (event) => { date = event.target.value; load(); },
          }),
          h('button', { onclick: () => navigate(`/schedule?date=${date}`) }, '▦ Dispatch board'),
          h('span', { class: 'spacer' }),
          h('button', { class: 'primary', onclick: () => optimizeAll(data.routes) }, `⟿ Optimize all routes`),
        ),
        summary,
        card(
          'Route map',
          {
            flush: true,
            subtitle: 'Straight lines are approximate; drive times use a road-circuity factor',
            // Six overlapping routes are unreadable, so let the dispatcher
            // isolate one without losing the others for context.
            actions: h(
              'div',
              { class: 'row wrap', style: { gap: '5px' } },
              h('button', { class: `sm ${highlight ? '' : 'primary'}`, onclick: () => { highlight = null; draw(data); } }, 'All'),
              ...active.map((route) =>
                h('button', {
                  class: `sm ${highlight === route.technician.id ? 'primary' : ''}`,
                  style: highlight === route.technician.id ? { background: route.technician.color, borderColor: route.technician.color, color: '#fff' } : {},
                  onclick: () => { highlight = route.technician.id; draw(data); },
                }, route.technician.name.split(' ')[0]),
              ),
            ),
          },
          routeMap(data.routes, { shop: data.shop, highlight }),
        ),
        ...detail,
      ),
    );
  }

  await load();
}
