import { api } from '../lib/api.js';
import { h, mount, spinner, toastError, select } from '../lib/ui.js';
import { card, table, badge, kpi, barChart, rankedBars, avatar } from '../lib/components.js';
import { money, date, percent, duration, titleCase, number } from '../lib/format.js';
import { downloadCsv } from './invoices.js';

export async function renderReports(root) {
  let tab = 'revenue';

  async function revenueTab() {
    const [revenue, sales] = await Promise.all([
      api.get('/api/reports/revenue', { months: 12 }),
      api.get('/api/reports/sales'),
    ]);

    const monthly = revenue.series.map((row) => ({
      label: new Date(`${row.month}-02`).toLocaleDateString('en-US', { month: 'short' }),
      collected: row.collectedCents,
      invoiced: row.invoicedCents,
      jobs: row.jobs,
    }));

    return h(
      'div',
      { class: 'stack' },
      h('div', { class: 'grid k4' },
        kpi({ label: 'Collected (12 mo)', value: money(revenue.totals.collectedCents, { compact: true }) }),
        kpi({ label: 'Invoiced (12 mo)', value: money(revenue.totals.invoicedCents, { compact: true }) }),
        kpi({ label: 'Jobs completed', value: number(revenue.totals.jobs) }),
        kpi({
          label: 'Collection rate',
          value: percent(revenue.totals.invoicedCents ? (revenue.totals.collectedCents / revenue.totals.invoicedCents) * 100 : 0),
          sub: 'Cash collected vs invoiced',
        }),
      ),
      card('Revenue by month', { subtitle: 'Cash collected against amount invoiced' },
        barChart(monthly, [
          { key: 'collected', label: 'Collected', color: 'var(--brand)' },
          { key: 'invoiced', label: 'Invoiced', color: 'var(--brand-2)', opacity: 0.45 },
        ], { height: 240 }),
      ),
      h('div', { class: 'grid k2' },
        card('Revenue by job type', {}, rankedBars(revenue.byJobType.map((row) => ({ label: `${row.jobType} (${row.jobs})`, value: row.revenueCents })))),
        card('Jobs completed per month', {},
          barChart(monthly, [{ key: 'jobs', label: 'Jobs', color: 'var(--info)' }], { height: 200, format: (value) => number(value) }),
        ),
      ),
      h('div', { class: 'grid k2' },
        card('Revenue by lead source', { subtitle: 'Where the money actually comes from' },
          rankedBars(sales.bySource.slice(0, 8).map((row) => ({ label: `${row.source} (${row.customers})`, value: row.revenueCents }))),
        ),
        card('Top customers', {},
          rankedBars(sales.topCustomers.slice(0, 8).map((row) => ({ label: `${row.name} (${row.jobs} jobs)`, value: row.revenueCents }))),
        ),
      ),
    );
  }

  async function receivablesTab() {
    const report = await api.get('/api/reports/receivables');
    return h(
      'div',
      { class: 'stack' },
      h('div', { class: 'grid k4' },
        ...report.aging.map((bucket) =>
          kpi({
            label: bucket.bucket === 'current' ? 'Not yet due' : `${bucket.bucket} days`,
            value: money(bucket.amountCents, { compact: true }),
            sub: `${bucket.count} invoices`,
          }),
        ),
      ),
      card('Aging summary', {},
        rankedBars(report.aging.map((bucket) => ({
          label: bucket.bucket === 'current' ? 'Not yet due' : `${bucket.bucket} days`,
          value: bucket.amountCents,
          color: bucket.bucket === 'current' ? 'var(--ok)' : bucket.bucket === '90+' ? 'var(--danger)' : 'var(--warn)',
        }))),
      ),
      card('Balance by customer', { flush: true },
        table(
          [
            { label: 'Customer', render: (row) => h('b', {}, row.name) },
            { label: 'Phone', key: 'phone' },
            { label: 'Invoices', num: true, render: (row) => row.invoices },
            { label: 'Oldest', num: true, render: (row) => `${row.oldestDays}d` },
            { label: 'Balance', num: true, render: (row) => h('b', {}, money(row.balanceCents)) },
          ],
          report.byCustomer.slice(0, 30),
        ),
      ),
      card('Oldest invoices', { flush: true },
        table(
          [
            { label: 'Invoice', render: (row) => h('b', {}, row.number) },
            { label: 'Customer', key: 'customerName' },
            { label: 'Due', render: (row) => date(row.dueDate) },
            { label: 'Age', render: (row) => badge(row.daysOverdue > 60 ? 'overdue' : 'partial', `${row.daysOverdue} days`) },
            { label: 'Balance', num: true, render: (row) => money(row.balanceCents) },
          ],
          report.invoices.slice(0, 25),
        ),
      ),
    );
  }

  async function techTab() {
    let days = 30;
    const box = h('div', {});

    async function drawTechs() {
      mount(box, spinner());
      const report = await api.get('/api/reports/technicians', { days });
      mount(
        box,
        h('div', { class: 'stack' },
          card('Revenue per technician', {},
            rankedBars(report.technicians.map((tech) => ({ label: tech.name, value: tech.revenueCents, color: tech.color }))),
          ),
          card('Technician detail', { flush: true },
            table(
              [
                { label: 'Technician', render: (tech) => h('div', { class: 'row' }, avatar(tech.name, tech.color, 'sm'), h('b', {}, tech.name)) },
                { label: 'Jobs', num: true, render: (tech) => tech.jobsCompleted },
                { label: 'Revenue', num: true, render: (tech) => money(tech.revenueCents) },
                { label: 'Per job', num: true, render: (tech) => money(tech.revenuePerJobCents) },
                { label: 'Scheduled', num: true, render: (tech) => `${tech.scheduledHours}h` },
                { label: 'Logged', num: true, render: (tech) => `${tech.loggedHours}h` },
                {
                  label: 'Utilization', num: true,
                  render: (tech) => badge(tech.utilizationPercent >= 65 ? 'approved' : tech.utilizationPercent >= 40 ? 'partial' : 'declined', percent(tech.utilizationPercent)),
                },
                {
                  label: 'Estimate accuracy', num: true,
                  render: (tech) =>
                    h('span', { title: 'Logged time vs time sold. Over 100% means jobs run long.' },
                      percent(tech.estimateAccuracyPercent)),
                },
              ],
              report.technicians,
            ),
          ),
        ),
      );
    }

    const wrapper = h('div', { class: 'stack' },
      h('div', { class: 'filters' },
        select([{ value: 30, label: 'Last 30 days' }, { value: 90, label: 'Last 90 days' }, { value: 180, label: 'Last 6 months' }, { value: 365, label: 'Last year' }],
          { value: days, onchange: (event) => { days = Number(event.target.value); drawTechs(); } }),
      ),
      box,
    );
    await drawTechs();
    return wrapper;
  }

  async function salesTab() {
    const sales = await api.get('/api/reports/sales');
    const pipelineOrder = ['draft', 'sent', 'approved', 'declined', 'expired'];
    const pipeline = pipelineOrder
      .map((status) => sales.pipeline.find((row) => row.status === status))
      .filter(Boolean);

    return h(
      'div',
      { class: 'stack' },
      h('div', { class: 'grid k3' },
        kpi({ label: 'Close rate', value: percent(sales.closeRatePercent), sub: 'Approved vs decided estimates' }),
        kpi({ label: 'Average estimate', value: money(sales.averageEstimateCents, { compact: true }) }),
        kpi({
          label: 'Open pipeline',
          value: money(pipeline.filter((row) => ['draft', 'sent'].includes(row.status)).reduce((total, row) => total + row.valueCents, 0), { compact: true }),
        }),
      ),
      card('Estimate pipeline', {},
        rankedBars(pipeline.map((row) => ({
          label: `${titleCase(row.status)} (${row.count})`,
          value: row.valueCents,
          color: row.status === 'approved' ? 'var(--ok)' : row.status === 'declined' ? 'var(--danger)' : 'var(--brand)',
        }))),
      ),
      card('Lead sources', { flush: true },
        table(
          [
            { label: 'Source', key: 'source' },
            { label: 'Customers', num: true, render: (row) => row.customers },
            { label: 'Revenue', num: true, render: (row) => money(row.revenueCents) },
            { label: 'Per customer', num: true, render: (row) => money(row.customers ? Math.round(row.revenueCents / row.customers) : 0) },
          ],
          sales.bySource,
        ),
      ),
    );
  }

  const exportsCard = card('Exports', { subtitle: 'Download for a spreadsheet or your accountant' },
    h('div', { class: 'row wrap' },
      ...[['customers', 'Customers'], ['invoices', 'Invoices'], ['jobs', 'Work orders']].map(([kind, label]) =>
        h('button', {
          onclick: async () => {
            try {
              const result = await api.get(`/api/reports/export/${kind}`);
              if (!result.csv) throw new Error(result.error || 'Nothing to export');
              downloadCsv(result.filename, result.csv);
            } catch (error) {
              toastError(error);
            }
          },
        }, `↓ ${label} CSV`),
      ),
    ),
  );

  const TABS = [
    ['revenue', 'Revenue', revenueTab],
    ['receivables', 'Receivables', receivablesTab],
    ['technicians', 'Technicians', techTab],
    ['sales', 'Sales & pipeline', salesTab],
  ];

  async function draw() {
    const [, , renderTab] = TABS.find(([key]) => key === tab);
    const body = h('div', {}, spinner());
    mount(
      root,
      h('div', { class: 'stack' },
        h('div', { class: 'tabs' },
          ...TABS.map(([key, label]) => h('button', { class: tab === key ? 'active' : '', onclick: () => { tab = key; draw(); } }, label)),
        ),
        body,
        exportsCard,
      ),
    );
    mount(body, await renderTab());
  }

  await draw();
}
