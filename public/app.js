import { api, auth, setUnauthorizedHandler } from './lib/api.js';
import { h, mount, qs, toastError, spinner } from './lib/ui.js';
import { avatar } from './lib/components.js';
import { renderLogin } from './views/login.js';
import { renderDashboard } from './views/dashboard.js';
import { renderSchedule } from './views/schedule.js';
import { renderRoutes } from './views/routes.js';
import { renderCustomers, renderCustomerDetail } from './views/customers.js';
import { renderJobs, renderJobDetail } from './views/jobs.js';
import { renderEstimates } from './views/estimates.js';
import { renderInvoices } from './views/invoices.js';
import { renderPriceBook } from './views/pricebook.js';
import { renderMarketing } from './views/marketing.js';
import { renderAgreements } from './views/agreements.js';
import { renderReports } from './views/reports.js';
import { renderSettings } from './views/settings.js';

// Apply the saved theme before first paint so there's no flash of the wrong one.
const savedTheme = localStorage.getItem('fieldpulse.theme');
if (savedTheme) document.documentElement.dataset.theme = savedTheme;

/** Shared app state — the signed-in user, company settings, and nav counters. */
export const store = {
  user: null,
  settings: null,
  counts: {},
};

const NAV = [
  { group: 'Operations' },
  { path: '/', label: 'Dashboard', icon: '◈', render: renderDashboard },
  { path: '/schedule', label: 'Dispatch board', icon: '▦', render: renderSchedule },
  { path: '/routes', label: 'Routes & map', icon: '⟿', render: renderRoutes },
  { path: '/jobs', label: 'Work orders', icon: '✎', render: renderJobs, count: 'openJobs' },

  { group: 'Sales' },
  { path: '/customers', label: 'Customers', icon: '☺', render: renderCustomers },
  { path: '/estimates', label: 'Estimates', icon: '＄', render: renderEstimates, count: 'openEstimates' },
  { path: '/invoices', label: 'Invoices', icon: '▤', render: renderInvoices, count: 'unpaidInvoices' },
  { path: '/agreements', label: 'Agreements', icon: '♺', render: renderAgreements },

  { group: 'Growth' },
  { path: '/marketing', label: 'Email marketing', icon: '✉', render: renderMarketing },
  { path: '/reports', label: 'Reports', icon: '◱', render: renderReports },

  { group: 'Setup' },
  { path: '/pricebook', label: 'Price book', icon: '⌗', render: renderPriceBook },
  { path: '/settings', label: 'Settings', icon: '⚙', render: renderSettings },
];

const DETAIL_ROUTES = [
  { pattern: /^\/customers\/(.+)$/, render: renderCustomerDetail, title: 'Customer' },
  { pattern: /^\/jobs\/(.+)$/, render: renderJobDetail, title: 'Work order' },
];

export const navigate = (path) => {
  window.location.hash = path;
};

const currentPath = () => window.location.hash.replace(/^#/, '') || '/';

// ── Shell ─────────────────────────────────────────────────────────────────

function sidebar() {
  const path = currentPath();
  const items = [];

  for (const entry of NAV) {
    if (entry.group) {
      items.push(h('div', { class: 'nav-label' }, entry.group));
      continue;
    }
    // Technicians get a reduced navigation — they don't price jobs or run campaigns.
    if (store.user.role === 'tech' && !['/', '/schedule', '/jobs', '/routes', '/customers'].includes(entry.path)) {
      continue;
    }
    const count = store.counts[entry.count];
    items.push(
      h(
        'a',
        { href: `#${entry.path}`, class: path === entry.path ? 'active' : '' },
        h('span', { class: 'ico' }, entry.icon),
        entry.label,
        count ? h('span', { class: 'count' }, count) : null,
      ),
    );
  }

  return h(
    'aside',
    { class: 'sidebar' },
    h(
      'div',
      { class: 'brand' },
      h('div', { class: 'mark' }, '⚡'),
      h('div', {}, 'FieldPulse', h('small', {}, store.settings?.company?.name || '')),
    ),
    h('nav', { class: 'nav' }, ...items),
    h(
      'div',
      { class: 'sidebar-foot' },
      h(
        'div',
        { class: 'user-chip' },
        avatar(store.user.name, store.user.color),
        h('div', { class: 'meta truncate' }, h('b', {}, store.user.name), h('span', {}, store.user.role)),
        h(
          'button',
          {
            class: 'ghost icon spacer', title: 'Sign out',
            onclick: async () => {
              await api.logout().catch(() => {});
              auth.token = null;
              store.user = null;
              boot();
            },
          },
          '⏻',
        ),
      ),
    ),
  );
}

function globalSearch() {
  const results = h('div', { class: 'search-results', style: { display: 'none' } });
  let timer = null;

  const box = h('input', {
    type: 'search',
    placeholder: 'Search customers, work orders, invoices…',
    oninput: (event) => {
      const term = event.target.value.trim();
      clearTimeout(timer);
      if (term.length < 2) {
        results.style.display = 'none';
        return;
      }
      // Debounced so a fast typist doesn't fire a request per keystroke.
      timer = setTimeout(async () => {
        try {
          const response = await api.get('/api/search', { q: term });
          mount(
            results,
            ...(response.results.length
              ? response.results.map((result) =>
                  h(
                    'button',
                    {
                      onclick: () => {
                        results.style.display = 'none';
                        box.value = '';
                        const route = { customer: '/customers/', job: '/jobs/', estimate: '/estimates?focus=', invoice: '/invoices?focus=' }[result.kind];
                        navigate(route + result.id);
                      },
                    },
                    h('div', { class: 'kind' }, result.kind),
                    h('div', {}, result.title),
                    result.subtitle ? h('div', { class: 'muted', style: { fontSize: '12px' } }, result.subtitle) : null,
                  ),
                )
              : [h('div', { style: { padding: '14px', color: 'var(--text-3)' } }, 'No matches')]),
          );
          results.style.display = 'block';
        } catch (error) {
          toastError(error);
        }
      }, 220);
    },
  });

  document.addEventListener('click', (event) => {
    if (!results.parentElement?.contains(event.target)) results.style.display = 'none';
  });

  return h('div', { class: 'search-wrap' }, box, results);
}

async function refreshCounts() {
  try {
    const [jobs, estimates, invoices] = await Promise.all([
      api.get('/api/jobs', { status: 'unscheduled,scheduled,dispatched,en_route,in_progress,on_hold', limit: 1000 }),
      api.get('/api/estimates', { status: 'draft,sent' }),
      api.get('/api/invoices', { outstanding: 'true' }),
    ]);
    store.counts = {
      openJobs: jobs.total,
      openEstimates: estimates.total,
      unpaidInvoices: invoices.total,
    };
  } catch {
    store.counts = {};
  }
}

// ── Routing ───────────────────────────────────────────────────────────────

async function renderRoute() {
  const path = currentPath();
  const [pathname] = path.split('?');
  const content = qs('#content');
  const title = qs('#page-title');
  if (!content) return;

  mount(content, spinner());

  const detail = DETAIL_ROUTES.map((route) => ({ route, match: pathname.match(route.pattern) })).find((entry) => entry.match);
  const nav = NAV.find((entry) => entry.path === pathname);

  try {
    if (detail) {
      title.textContent = detail.route.title;
      await detail.route.render(content, detail.match[1], { setTitle: (value) => (title.textContent = value) });
    } else if (nav) {
      title.textContent = nav.label;
      await nav.render(content, { setTitle: (value) => (title.textContent = value) });
    } else {
      title.textContent = 'Not found';
      mount(content, h('div', { class: 'empty' }, h('h3', {}, 'Page not found'), h('p', {}, `Nothing lives at ${pathname}.`)));
    }
  } catch (error) {
    toastError(error);
    mount(
      content,
      h(
        'div',
        { class: 'empty' },
        h('h3', {}, 'Could not load this page'),
        h('p', {}, error.message),
        h('button', { class: 'primary', onclick: renderRoute }, 'Try again'),
      ),
    );
  }

  // Re-render the sidebar so the active item and counters stay in sync.
  await refreshCounts();
  const shell = qs('.shell');
  if (shell) shell.replaceChild(sidebar(), shell.firstElementChild);
}

function renderShell() {
  const app = qs('#app');
  app.className = '';
  mount(
    app,
    h(
      'div',
      { class: 'shell' },
      sidebar(),
      h(
        'main',
        { class: 'main' },
        h('header', { class: 'topbar' }, h('h1', { id: 'page-title' }, 'Dashboard'), globalSearch()),
        h('div', { class: 'content', id: 'content' }),
      ),
    ),
  );
  renderRoute();
}

// ── Boot ──────────────────────────────────────────────────────────────────

async function boot() {
  const app = qs('#app');
  if (!auth.token) {
    renderLogin(app, boot);
    return;
  }
  try {
    const { user, settings } = await api.me();
    store.user = user;
    store.settings = settings;
    await refreshCounts();
    renderShell();
  } catch {
    auth.token = null;
    renderLogin(app, boot);
  }
}

setUnauthorizedHandler(() => {
  store.user = null;
  renderLogin(qs('#app'), boot);
});

window.addEventListener('hashchange', renderRoute);
boot();
