import { api } from '../lib/api.js';
import { h, mount, toastOk, toastError } from '../lib/ui.js';
import { kpi, card, badge, avatar, barChart } from '../lib/components.js';
import { money, number, time, relative, duration, titleCase } from '../lib/format.js';
import { navigate } from '../app.js';

export async function renderDashboard(root) {
  const [dashboard, revenue] = await Promise.all([
    api.get('/api/reports/dashboard'),
    api.get('/api/reports/revenue', { months: 8 }),
  ]);
  const { kpis } = dashboard;

  const tiles = h(
    'div',
    { class: 'grid k4' },
    kpi({
      label: 'Collected this month',
      value: money(kpis.revenueThisMonthCents, { compact: true }),
      delta: kpis.revenueChangePercent,
      sub: `${money(kpis.revenueLastMonthCents, { compact: true })} last month`,
    }),
    kpi({
      label: 'Outstanding A/R',
      value: money(kpis.outstandingCents, { compact: true }),
      sub: `${money(kpis.overdueCents, { compact: true })} past due`,
    }),
    kpi({
      label: 'Open pipeline',
      value: money(kpis.pipelineCents, { compact: true }),
      sub: `${kpis.openEstimates} estimates · ${kpis.closeRatePercent}% close rate`,
    }),
    kpi({
      label: "Today's jobs",
      value: number(kpis.jobsToday),
      sub: `${kpis.jobsCompletedToday} done · ${kpis.unscheduledJobs} unscheduled`,
    }),
  );

  const secondary = h(
    'div',
    { class: 'grid k4' },
    kpi({ label: 'Average ticket', value: money(kpis.averageTicketCents, { compact: true }), sub: 'Completed this month' }),
    kpi({ label: 'Active customers', value: number(kpis.activeCustomers), sub: `${kpis.newCustomers30d} new in 30 days` }),
    kpi({ label: 'Service agreements', value: number(kpis.activeAgreements), sub: `${money(kpis.recurringRevenueCents, { compact: true })} recurring / yr` }),
    kpi({ label: 'Unscheduled work', value: number(kpis.unscheduledJobs), sub: 'Waiting to be dispatched' }),
  );

  const revenueChart = card(
    'Revenue trend',
    {
      subtitle: 'Cash collected vs invoiced',
      actions: h('button', { class: 'sm', onclick: () => navigate('/reports') }, 'All reports'),
    },
    barChart(
      revenue.series.map((row) => ({
        label: new Date(`${row.month}-02`).toLocaleDateString('en-US', { month: 'short' }),
        collected: row.collectedCents,
        invoiced: row.invoicedCents,
      })),
      [
        { key: 'collected', label: 'Collected', color: 'var(--brand)' },
        { key: 'invoiced', label: 'Invoiced', color: 'var(--brand-2)', opacity: 0.45 },
      ],
      { height: 210 },
    ),
  );

  const todayList = card(
    "Today's schedule",
    {
      subtitle: dashboard.today.length ? `${dashboard.today.length} jobs on the board` : null,
      actions: h('button', { class: 'sm', onclick: () => navigate('/schedule') }, 'Dispatch board'),
    },
    dashboard.today.length
      ? h(
          'div',
          { class: 'stack tight' },
          ...dashboard.today.slice(0, 8).map((job) =>
            h(
              'div',
              {
                class: 'row', style: { padding: '7px 0', borderBottom: '1px solid var(--border)', cursor: 'pointer' },
                onclick: () => navigate(`/jobs/${job.id}`),
              },
              h('div', { style: { width: '62px', fontWeight: '700', fontSize: '13px' } }, time(job.scheduledStart)),
              h(
                'div',
                { style: { flex: '1', minWidth: '0' } },
                h('div', { class: 'truncate strong' }, job.title),
                h('div', { class: 'muted', style: { fontSize: '12px' } }, `${job.customerName} · ${duration(job.durationMinutes)}`),
              ),
              ...job.technicians.map((tech) => avatar(tech.name, tech.color, 'sm')),
              badge(job.status),
            ),
          ),
        )
      : h('div', { class: 'empty' }, h('p', {}, 'Nothing scheduled today.')),
  );

  const attention = card(
    'Needs attention',
    { subtitle: `${dashboard.attention.length} items` },
    dashboard.attention.length
      ? h(
          'div',
          {},
          ...dashboard.attention.map((item) =>
            h(
              'div',
              {
                class: 'attention-item', style: { cursor: 'pointer' },
                onclick: () => {
                  if (item.kind === 'job') navigate(`/jobs/${item.id}`);
                  else if (item.kind === 'invoice') navigate('/invoices');
                  else if (item.kind === 'estimate') navigate('/estimates');
                  else navigate('/pricebook');
                },
              },
              h('div', { class: `sev ${item.severity}` }),
              h('div', { style: { flex: '1', minWidth: '0' } }, item.label),
              item.amountCents ? h('b', {}, money(item.amountCents)) : null,
            ),
          ),
        )
      : h('div', { class: 'empty' }, h('p', {}, 'All clear — nothing needs a human right now.')),
  );

  const feed = card(
    'Recent activity',
    {},
    dashboard.activity.length
      ? h(
          'div',
          { class: 'feed' },
          ...dashboard.activity.slice(0, 12).map((entry) =>
            h(
              'div',
              { class: 'feed-item' },
              h('div', { class: 'feed-dot' }),
              h('div', { style: { flex: '1' } }, h('div', {}, entry.message), h('div', { class: 'when' }, relative(entry.at))),
            ),
          ),
        )
      : h('div', { class: 'empty' }, h('p', {}, 'No activity yet.')),
  );

  const quickActions = card(
    'Quick actions',
    {},
    h(
      'div',
      { class: 'row wrap' },
      h('button', { class: 'primary', onclick: () => navigate('/schedule') }, '▦ Open dispatch board'),
      h('button', { onclick: () => navigate('/customers') }, '☺ New customer'),
      h('button', { onclick: () => navigate('/estimates') }, '＄ New estimate'),
      h('button', { onclick: () => navigate('/marketing') }, '✉ New campaign'),
      h(
        'button',
        {
          onclick: async (event) => {
            const button = event.currentTarget;
            button.disabled = true;
            try {
              const result = await api.post('/api/marketing/automations/run', { dryRun: false });
              toastOk(result.count ? `Queued ${result.count} automated email(s).` : 'No automated emails are due right now.');
            } catch (error) {
              toastError(error);
            } finally {
              button.disabled = false;
            }
          },
        },
        '⚡ Run follow-up automations',
      ),
    ),
  );

  mount(
    root,
    h(
      'div',
      { class: 'stack' },
      tiles,
      secondary,
      h('div', { class: 'grid main-side' }, revenueChart, attention),
      h('div', { class: 'grid main-side' }, todayList, feed),
      quickActions,
    ),
  );
}
