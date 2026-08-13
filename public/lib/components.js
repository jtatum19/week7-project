import { h } from './ui.js';
import { money, number, titleCase, tone, initials, percent } from './format.js';

export const badge = (status, label) =>
  h('span', { class: `badge ${tone(status)}` }, label ?? titleCase(status));

export const avatar = (name, color, size = '') =>
  h('div', { class: `avatar ${size}`, style: { background: color || 'var(--brand)' }, title: name }, initials(name));

export function kpi({ label, value, sub, delta }) {
  return h(
    'div',
    { class: 'kpi' },
    h('div', { class: 'label' }, label),
    h('div', { class: 'value' }, value),
    delta !== undefined && delta !== null
      ? h('div', { class: `delta ${delta >= 0 ? 'up' : 'down'}` }, `${delta >= 0 ? '▲' : '▼'} ${percent(Math.abs(delta))} vs last month`)
      : sub
        ? h('div', { class: 'sub' }, sub)
        : null,
  );
}

export function card(title, options = {}, ...children) {
  const { actions, flush = false, subtitle } = options;
  return h(
    'section',
    { class: 'card' },
    title
      ? h(
          'div',
          { class: 'card-head' },
          h('div', {}, h('h2', {}, title), subtitle ? h('div', { class: 'muted', style: { fontSize: '12.5px' } }, subtitle) : null),
          ...(Array.isArray(actions) ? actions : [actions]).filter(Boolean),
        )
      : null,
    h('div', { class: `card-body ${flush ? 'flush' : ''}` }, ...children),
  );
}

/**
 * Table with column definitions. `columns` entries are
 * { key, label, num, render(row), width }.
 */
export function table(columns, rows, { onRowClick, emptyMessage = 'Nothing here yet.' } = {}) {
  if (!rows.length) return h('div', { class: 'empty' }, h('p', {}, emptyMessage));

  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, ...columns.map((column) => h('th', { class: column.num ? 'num' : '' }, column.label)))),
      h(
        'tbody',
        {},
        ...rows.map((row) =>
          h(
            'tr',
            {
              class: onRowClick ? 'clickable' : '',
              onclick: onRowClick ? () => onRowClick(row) : undefined,
            },
            ...columns.map((column) =>
              h('td', { class: column.num ? 'num' : '' }, column.render ? column.render(row) : row[column.key] ?? '—'),
            ),
          ),
        ),
      ),
    ),
  );
}

// ── Charts (hand-rolled SVG — no chart library, no external requests) ─────

const svgEl = (tag, attrs = {}, ...children) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined) node.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child) node.append(child);
  return node;
};

/**
 * Grouped bar chart. `series` is [{ key, label, color }] and each row supplies
 * a value per key. Values are scaled to a nice round maximum so the gridlines
 * land on readable numbers.
 */
export function barChart(rows, series, { height = 200, format = money, labelKey = 'label' } = {}) {
  if (!rows.length) return h('div', { class: 'empty' }, h('p', {}, 'No data for this period.'));

  const width = 720;
  const padding = { top: 14, right: 12, bottom: 26, left: 54 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;

  const max = Math.max(1, ...rows.flatMap((row) => series.map((item) => Number(row[item.key]) || 0)));
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const niceMax = Math.ceil(max / magnitude) * magnitude;

  const groupWidth = plotWidth / rows.length;
  const barWidth = Math.max(3, (groupWidth * 0.62) / series.length);

  const gridlines = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
    const y = padding.top + plotHeight * (1 - ratio);
    return svgEl('g', {}, [
      svgEl('line', { class: 'grid-line', x1: padding.left, x2: width - padding.right, y1: y, y2: y }),
      svgEl('text', { class: 'axis-text', x: padding.left - 7, y: y + 3, 'text-anchor': 'end' }, document.createTextNode(format(niceMax * ratio, { compact: true }))),
    ]);
  });

  const bars = rows.flatMap((row, rowIndex) =>
    series.map((item, seriesIndex) => {
      const value = Number(row[item.key]) || 0;
      const barHeight = (value / niceMax) * plotHeight;
      const x = padding.left + groupWidth * rowIndex + (groupWidth - barWidth * series.length) / 2 + barWidth * seriesIndex;
      return svgEl(
        'rect',
        {
          x, y: padding.top + plotHeight - barHeight, width: barWidth, height: Math.max(0, barHeight),
          rx: 2, fill: item.color || 'var(--brand)', opacity: item.opacity ?? 1,
        },
        svgEl('title', {}, document.createTextNode(`${row[labelKey]} · ${item.label}: ${format(value)}`)),
      );
    }),
  );

  // Thin out x labels when there are many bars, so they never overlap.
  const step = Math.ceil(rows.length / 12);
  const labels = rows.map((row, index) =>
    index % step === 0
      ? svgEl(
          'text',
          { class: 'axis-text', x: padding.left + groupWidth * index + groupWidth / 2, y: height - 8, 'text-anchor': 'middle' },
          document.createTextNode(String(row[labelKey])),
        )
      : null,
  );

  return h(
    'div',
    {},
    svgEl('svg', { class: 'chart', viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'xMidYMid meet' }, gridlines, bars, labels),
    h(
      'div',
      { class: 'row wrap', style: { gap: '14px', marginTop: '6px', justifyContent: 'center' } },
      ...series.map((item) =>
        h(
          'span',
          { class: 'legend-item' },
          h('span', { class: 'legend-swatch', style: { background: item.color || 'var(--brand)' } }),
          item.label,
        ),
      ),
    ),
  );
}

/** Horizontal bars — better than a pie for ranked categories. */
export function rankedBars(rows, { format = money, max: providedMax } = {}) {
  if (!rows.length) return h('div', { class: 'empty' }, h('p', {}, 'No data yet.'));
  const max = providedMax ?? Math.max(1, ...rows.map((row) => row.value));

  return h(
    'div',
    { class: 'stack tight' },
    ...rows.map((row) =>
      h(
        'div',
        {},
        h(
          'div',
          { class: 'row', style: { justifyContent: 'space-between', fontSize: '13px', marginBottom: '3px' } },
          h('span', { class: 'truncate' }, row.label),
          h('b', { style: { fontVariantNumeric: 'tabular-nums' } }, format(row.value)),
        ),
        h('div', { class: 'progress' }, h('span', { style: { width: `${Math.max(1, (row.value / max) * 100)}%`, background: row.color || 'var(--brand)' } })),
      ),
    ),
  );
}

/**
 * Route map. Projects lat/lng onto an equirectangular plane — accurate enough
 * at metro scale, and it needs no tiles, no API key, and no network request.
 */
export function routeMap(routes, { shop, height = 460, highlight = null } = {}) {
  const points = routes.flatMap((route) => [
    route.start,
    route.end,
    ...route.current.map((stop) => stop.location),
  ]).filter((point) => point && Number.isFinite(point.lat));

  if (!points.length) {
    return h('div', { class: 'empty' }, h('h3', {}, 'No mapped stops'), h('p', {}, 'Schedule work with a service address to see routes here.'));
  }

  const width = 900;
  const pad = 40;
  const lats = points.map((point) => point.lat);
  const lngs = points.map((point) => point.lng);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);

  // Longitude degrees shrink with latitude; without this correction the map
  // stretches noticeably east-west.
  const latScale = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
  const spanLat = Math.max(0.01, maxLat - minLat);
  const spanLng = Math.max(0.01, (maxLng - minLng) * latScale);
  const scale = Math.min((width - pad * 2) / spanLng, (height - pad * 2) / spanLat);

  const project = (point) => ({
    x: pad + ((point.lng - minLng) * latScale) * scale + (width - pad * 2 - spanLng * scale) / 2,
    y: height - pad - (point.lat - minLat) * scale - (height - pad * 2 - spanLat * scale) / 2,
  });

  const layers = [];

  for (const route of routes) {
    if (!route.current.length) continue;
    const dimmed = highlight && highlight !== route.technician.id;
    const color = route.technician.color || 'var(--brand)';
    const sequence = [route.start, ...route.current.map((stop) => stop.location), route.end].filter(Boolean);
    const path = sequence.map(project).map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ');

    layers.push(
      svgEl('path', {
        d: path, fill: 'none', stroke: color,
        'stroke-width': dimmed ? 1.2 : 2.4, 'stroke-linejoin': 'round', 'stroke-linecap': 'round',
        opacity: dimmed ? 0.25 : 0.85, 'stroke-dasharray': '1 0',
      }),
    );

    route.current.forEach((stop, index) => {
      const point = project(stop.location);
      layers.push(
        svgEl(
          'g',
          { opacity: dimmed ? 0.3 : 1, style: 'cursor:pointer' },
          svgEl('circle', { cx: point.x, cy: point.y, r: 11, fill: color, stroke: 'var(--surface)', 'stroke-width': 2 }),
          svgEl(
            'text',
            { x: point.x, y: point.y + 4, 'text-anchor': 'middle', fill: '#fff', 'font-size': 11, 'font-weight': 700 },
            document.createTextNode(String(index + 1)),
          ),
          svgEl('title', {}, document.createTextNode(
            `${stop.number} · ${stop.title}\n${route.technician.name}\n${stop.address?.line1 || ''}`,
          )),
        ),
      );
    });
  }

  if (shop) {
    const point = project(shop);
    layers.push(
      svgEl(
        'g',
        {},
        svgEl('rect', { x: point.x - 9, y: point.y - 9, width: 18, height: 18, rx: 4, fill: 'var(--text)', stroke: 'var(--surface)', 'stroke-width': 2 }),
        svgEl('title', {}, document.createTextNode('Shop / dispatch origin')),
      ),
    );
  }

  return h(
    'div',
    { class: 'map-shell' },
    svgEl('svg', { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'xMidYMid meet' }, layers),
    h(
      'div',
      { class: 'map-legend' },
      ...routes
        .filter((route) => route.current.length)
        .map((route) =>
          h(
            'span',
            { class: 'legend-item' },
            h('span', { class: 'legend-swatch', style: { background: route.technician.color } }),
            `${route.technician.name} · ${route.current.length} stops · ${route.asScheduled.driveMiles} mi`,
          ),
        ),
      shop ? h('span', { class: 'legend-item' }, h('span', { class: 'legend-swatch', style: { background: 'var(--text)' } }), 'Shop') : null,
    ),
  );
}

export const statLine = (label, value) => h('div', { class: 'stat-line' }, h('span', { class: 'muted' }, label), h('b', {}, value));

export const money0 = (cents) => money(cents, { compact: true });
export { money, number };
