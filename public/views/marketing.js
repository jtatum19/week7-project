import { api } from '../lib/api.js';
import { h, mount, modal, field, input, select, readForm, toastOk, toastError, spinner, confirmDialog } from '../lib/ui.js';
import { card, table, badge, kpi, rankedBars, statLine } from '../lib/components.js';
import { money, date, dateTime, relative, titleCase, percent } from '../lib/format.js';

export async function renderMarketing(root) {
  let tab = 'campaigns';
  let meta = null;
  let campaigns = null;

  async function loadAll() {
    [meta, campaigns] = await Promise.all([
      api.get('/api/marketing/fields'),
      api.get('/api/marketing/campaigns'),
    ]);
  }

  // ── Segment builder ─────────────────────────────────────────────────────

  /**
   * Live rule editor. Every change re-queries the server for the audience count
   * so the marketer knows how many people they are about to email before they
   * commit to anything.
   */
  function segmentBuilder(initial, onPreview) {
    const state = { match: initial?.match || 'all', rules: (initial?.rules || []).map((rule) => ({ ...rule })) };
    const rulesBox = h('div', {});
    const summary = h('div', { class: 'badge brand', style: { marginTop: '10px' } }, 'Calculating audience…');

    let timer = null;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const preview = await api.post('/api/marketing/preview-segment', { segment: state });
          summary.textContent = `${preview.reachable} reachable of ${preview.matched} matched${preview.skippedCount ? ` · ${preview.skippedCount} skipped` : ''}`;
          onPreview?.(preview, state);
        } catch (error) {
          summary.textContent = error.message;
        }
      }, 250);
    };

    const valueControl = (rule, index) => {
      const fieldDef = meta.segmentFields.find((item) => item.field === rule.field);
      if (['is_true', 'is_false', 'is_empty', 'not_empty'].includes(rule.op)) {
        return h('span', { class: 'muted', style: { fontSize: '12.5px' } }, '—');
      }
      if (fieldDef?.kind === 'enum') {
        return select(fieldDef.options.map((option) => ({ value: option, label: titleCase(option) })), {
          value: rule.value,
          onchange: (event) => { state.rules[index].value = event.target.value; refresh(); },
        });
      }
      return input({
        value: rule.value ?? '',
        type: ['number', 'money'].includes(fieldDef?.kind) ? 'number' : 'text',
        oninput: (event) => { state.rules[index].value = event.target.value; refresh(); },
      });
    };

    function drawRules() {
      mount(
        rulesBox,
        ...state.rules.map((rule, index) =>
          h('div', { class: 'rule-row' },
            select(meta.segmentFields.map((item) => ({ value: item.field, label: item.label })), {
              value: rule.field,
              onchange: (event) => { state.rules[index].field = event.target.value; drawRules(); refresh(); },
            }),
            select(meta.operators.map((operator) => ({ value: operator.id, label: operator.label })), {
              value: rule.op,
              onchange: (event) => { state.rules[index].op = event.target.value; drawRules(); refresh(); },
            }),
            valueControl(rule, index),
            h('button', { class: 'ghost sm', onclick: () => { state.rules.splice(index, 1); drawRules(); refresh(); } }, '✕'),
          ),
        ),
        h('div', { class: 'row', style: { marginTop: '6px' } },
          h('button', {
            class: 'sm',
            onclick: () => {
              state.rules.push({ field: 'daysSinceService', op: 'gt', value: 180 });
              drawRules();
              refresh();
            },
          }, '+ Add condition'),
          state.rules.length > 1
            ? select([{ value: 'all', label: 'Match ALL conditions' }, { value: 'any', label: 'Match ANY condition' }], {
                value: state.match, style: { width: 'auto' },
                onchange: (event) => { state.match = event.target.value; refresh(); },
              })
            : null,
        ),
      );
    }

    drawRules();
    refresh();
    return { element: h('div', {}, rulesBox, summary), get value() { return state; } };
  }

  // ── Campaign editor ─────────────────────────────────────────────────────

  async function campaignEditor(existing) {
    let previewData = null;
    const audienceBox = h('div', { class: 'stack tight' });

    const builder = segmentBuilder(existing?.segment, (preview) => {
      previewData = preview;
      mount(
        audienceBox,
        h('div', { class: 'muted', style: { fontSize: '12.5px' } }, preview.description),
        ...preview.sample.slice(0, 6).map((person) =>
          h('div', { class: 'stat-line' },
            h('span', { class: 'truncate' }, person.name),
            h('span', { class: 'muted' }, `${money(person.lifetimeValue * 100, { compact: true })} · ${person.daysSinceService === null ? 'never serviced' : `${person.daysSinceService}d ago`}`),
          ),
        ),
        preview.skippedCount
          ? h('div', { class: 'badge warn' }, `${preview.skippedCount} skipped (no email or unsubscribed)`)
          : null,
      );
    });

    const templatePicker = select(
      [{ value: '', label: 'Start from a template…' }, ...meta.templates.filter((template) => template.category === 'campaign').map((template) => ({ value: template.id, label: template.name }))],
      {
        onchange: (event) => {
          const template = meta.templates.find((item) => item.id === event.target.value);
          if (!template) return;
          document.querySelector('[name="subject"]').value = template.subject;
          document.querySelector('[name="body"]').value = template.body;
        },
      },
    );

    const result = await modal({
      title: existing ? `Edit ${existing.name}` : 'New campaign',
      wide: true,
      body: h(
        'form',
        { id: 'campaign-form', onsubmit: (event) => event.preventDefault() },
        h('div', { class: 'field-row' },
          field('Campaign name *', input({ name: 'name', value: existing?.name || '', required: true, placeholder: 'Spring tune-up push' })),
          field('Template', templatePicker),
        ),
        field('Subject line *', input({ name: 'subject', value: existing?.subject || '', placeholder: '{{customer.firstName|Neighbor}}, your system is due' })),
        field(
          'Email body (HTML)',
          h('textarea', { name: 'body', style: { minHeight: '190px', fontFamily: 'var(--mono)', fontSize: '12.5px' } }, existing?.body || ''),
          `Merge fields: ${meta.mergeFields.slice(0, 6).map((mergeField) => `{{${mergeField.token}}}`).join('  ')}`,
        ),
        h('h3', { style: { margin: '16px 0 8px' } }, 'Who receives this'),
        builder.element,
        h('div', { style: { marginTop: '12px' } }, h('h3', { style: { marginBottom: '6px' } }, 'Audience preview'), audienceBox),
      ),
      footer: (close) => [
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => close({ ...readForm(document.getElementById('campaign-form')), segment: builder.value }) }, existing ? 'Save campaign' : 'Create campaign'),
      ],
    });

    if (!result) return;
    try {
      const payload = { name: result.name, subject: result.subject, body: result.body, segment: result.segment };
      const response = existing
        ? await api.patch(`/api/marketing/campaigns/${existing.id}`, payload)
        : await api.post('/api/marketing/campaigns', payload);
      if (response.campaign.unknownMergeFields?.length) {
        toastError(new Error(`Unknown merge fields will render empty: ${response.campaign.unknownMergeFields.join(', ')}`));
      }
      toastOk(existing ? 'Campaign saved.' : 'Campaign created.');
      await loadAll();
      draw();
    } catch (error) {
      toastError(error);
    }
  }

  async function previewCampaign(campaign) {
    try {
      const preview = await api.post(`/api/marketing/campaigns/${campaign.id}/preview`, {});
      await modal({
        title: `Preview — ${campaign.name}`,
        wide: true,
        body: h('div', {},
          h('div', { class: 'stat-line' }, h('span', { class: 'muted' }, 'Subject'), h('b', {}, preview.subject)),
          preview.previewFor ? h('div', { class: 'stat-line' }, h('span', { class: 'muted' }, 'Rendered for'), h('b', {}, `${preview.previewFor.name} <${preview.previewFor.email}>`)) : null,
          // Sandboxed: campaign HTML is rendered without script or same-origin access.
          h('div', { class: 'email-preview', style: { marginTop: '12px' } },
            h('iframe', { sandbox: '', srcdoc: preview.html, title: 'Email preview' }),
          ),
        ),
        footer: (close) => [h('button', { class: 'primary', onclick: () => close(null) }, 'Close')],
      });
    } catch (error) {
      toastError(error);
    }
  }

  async function sendCampaign(campaign) {
    try {
      const preview = await api.post('/api/marketing/preview-segment', { segment: campaign.segment });
      const confirmed = await confirmDialog(
        `Send "${campaign.name}" to ${preview.reachable} recipient(s)? ${preview.skippedCount} contact(s) will be skipped because they have no email address or have unsubscribed.`,
        { title: 'Send campaign', confirmLabel: `Send to ${preview.reachable}` },
      );
      if (!confirmed) return;
      const result = await api.post(`/api/marketing/campaigns/${campaign.id}/send`, {});
      toastOk(`Delivered ${result.delivery.sent} email(s).`);
      await loadAll();
      draw();
    } catch (error) {
      toastError(error);
    }
  }

  // ── Tabs ────────────────────────────────────────────────────────────────

  function campaignsTab() {
    const summary = campaigns.summary;
    return h(
      'div',
      { class: 'stack' },
      h('div', { class: 'grid k4' },
        kpi({ label: 'Campaigns sent', value: summary.sent, sub: `${summary.total} total` }),
        kpi({ label: 'Emails delivered', value: summary.totalDelivered }),
        kpi({ label: 'Average open rate', value: percent(summary.averageOpenRate), sub: 'Industry average is ~35%' }),
        kpi({ label: 'Average click rate', value: percent(summary.averageClickRate) }),
      ),
      h('div', { class: 'row' }, h('span', { class: 'spacer' }), h('button', { class: 'primary', onclick: () => campaignEditor(null) }, '+ New campaign')),
      ...campaigns.campaigns.map((campaign) =>
        card(
          campaign.name,
          {
            subtitle: campaign.segmentDescription,
            actions: h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap' } },
              badge(campaign.status),
              h('button', { class: 'sm', onclick: () => previewCampaign(campaign) }, '👁 Preview'),
              campaign.status !== 'sent' ? h('button', { class: 'sm', onclick: () => campaignEditor(campaign) }, 'Edit') : null,
              campaign.status !== 'sent' ? h('button', { class: 'sm primary', onclick: () => sendCampaign(campaign) }, '✉ Send') : null,
            ),
          },
          h('div', { class: 'muted', style: { marginBottom: '10px' } }, campaign.subject),
          campaign.status === 'sent'
            ? h('div', { class: 'grid k4' },
                h('div', {}, h('div', { class: 'label muted' }, 'Delivered'), h('b', { style: { fontSize: '18px' } }, campaign.stats.sent)),
                h('div', {}, h('div', { class: 'label muted' }, 'Opened'), h('b', { style: { fontSize: '18px' } }, `${campaign.stats.opened} (${percent(campaign.stats.openRate)})`)),
                h('div', {}, h('div', { class: 'label muted' }, 'Clicked'), h('b', { style: { fontSize: '18px' } }, `${campaign.stats.clicked} (${percent(campaign.stats.clickRate)})`)),
                h('div', {}, h('div', { class: 'label muted' }, 'Sent'), h('b', { style: { fontSize: '18px' } }, relative(campaign.sentAt))),
              )
            : h('span', { class: 'muted' }, 'Not sent yet.'),
        ),
      ),
    );
  }

  async function automationsTab() {
    const { rules } = await api.get('/api/marketing/automations');
    return h(
      'div',
      { class: 'stack' },
      card(
        'Lifecycle automations',
        {
          subtitle: 'Follow-up that runs without anyone remembering to do it',
          actions: h('button', {
            class: 'primary sm',
            onclick: async (event) => {
              const button = event.currentTarget;
              button.disabled = true;
              try {
                const dry = await api.post('/api/marketing/automations/run', { dryRun: true });
                if (!dry.count) {
                  toastOk('Nothing is due right now.');
                  return;
                }
                const confirmed = await confirmDialog(
                  `${dry.count} automated email(s) are due:\n\n${dry.queued.slice(0, 8).map((item) => `• ${item.label} → ${item.to}`).join('\n')}`,
                  { title: 'Run automations', confirmLabel: `Send ${dry.count}` },
                );
                if (!confirmed) return;
                const result = await api.post('/api/marketing/automations/run', { dryRun: false });
                toastOk(`Queued and sent ${result.count} email(s).`);
              } catch (error) {
                toastError(error);
              } finally {
                button.disabled = false;
              }
            },
          }, '⚡ Run now'),
        },
        ...rules.map((rule) =>
          h('div', { class: 'row', style: { padding: '11px 0', borderBottom: '1px solid var(--border)', alignItems: 'flex-start' } },
            h('div', { style: { flex: 1 } },
              h('b', {}, rule.name),
              h('div', { class: 'muted', style: { fontSize: '12.5px' } }, rule.description),
            ),
            h('label', { class: 'checkbox' },
              h('input', {
                type: 'checkbox', checked: rule.enabled,
                onchange: async (event) => {
                  try {
                    await api.patch(`/api/marketing/automations/${rule.id}`, { enabled: event.target.checked });
                    toastOk(`${rule.name} ${event.target.checked ? 'enabled' : 'disabled'}.`);
                  } catch (error) {
                    toastError(error);
                    event.target.checked = !event.target.checked;
                  }
                },
              }),
              rule.enabled ? 'On' : 'Off',
            ),
          ),
        ),
      ),
      card('How automations decide', {},
        h('p', { class: 'muted' }, 'Each rule records what it sent on the source record, so re-running the sweep never emails the same customer twice for the same event. Transactional notices — reminders, receipts, on-the-way alerts — still go to customers who opted out of marketing, because they are not marketing.'),
      ),
    );
  }

  async function outboxTab() {
    const { emails, total } = await api.get('/api/marketing/outbox', { limit: 150 });
    return card(
      'Outbox',
      { subtitle: `${total} messages recorded`, flush: true },
      table(
        [
          { label: 'Sent', render: (email) => dateTime(email.sentAt || email.queuedAt) },
          { label: 'To', render: (email) => h('div', {}, h('div', {}, email.toName || email.to), h('div', { class: 'muted', style: { fontSize: '12px' } }, email.to)) },
          { label: 'Subject', render: (email) => h('span', { class: 'truncate' }, email.subject) },
          { label: 'Type', render: (email) => h('span', { class: 'badge' }, titleCase(email.kind)) },
          { label: 'Status', render: (email) => badge(email.status) },
          { label: 'Opens', num: true, render: (email) => email.opens || 0 },
          { label: 'Clicks', num: true, render: (email) => email.clicks || 0 },
          {
            label: '',
            render: (email) =>
              h('button', {
                class: 'sm ghost',
                onclick: async () => {
                  const { email: full } = await api.get(`/api/marketing/outbox/${email.id}`);
                  await modal({
                    title: full.subject,
                    wide: true,
                    body: h('div', { class: 'email-preview' }, h('iframe', { sandbox: '', srcdoc: full.html, title: 'Email' })),
                    footer: (close) => [h('button', { class: 'primary', onclick: () => close(null) }, 'Close')],
                  });
                },
              }, 'View'),
          },
        ],
        emails,
        { emptyMessage: 'No email sent yet.' },
      ),
    );
  }

  async function audienceTab() {
    const report = await api.get('/api/reports/marketing');
    const totals = report.totals;
    return h(
      'div',
      { class: 'stack' },
      h('div', { class: 'grid k4' },
        kpi({ label: 'Subscribers', value: totals.subscribers, sub: `${totals.reachable} have an email address` }),
        kpi({ label: 'Unsubscribed', value: totals.unsubscribed }),
        kpi({ label: 'Campaign emails', value: totals.emailsDelivered }),
        kpi({ label: 'Transactional', value: totals.transactionalSent, sub: 'Reminders, receipts, follow-ups' }),
      ),
      card('Campaign performance', { flush: true },
        table(
          [
            { label: 'Campaign', key: 'name' },
            { label: 'Sent', render: (row) => date(row.sentAt) },
            { label: 'Delivered', num: true, render: (row) => row.sent },
            { label: 'Open rate', num: true, render: (row) => percent(row.openRate) },
            { label: 'Click rate', num: true, render: (row) => percent(row.clickRate) },
            { label: 'Click-to-open', num: true, render: (row) => percent(row.clickToOpenRate) },
          ],
          report.campaigns,
          { emptyMessage: 'No campaigns sent yet.' },
        ),
      ),
      card('Segment ideas', { subtitle: 'Click to build a campaign from a proven segment' },
        h('div', { class: 'row wrap' },
          ...[
            { label: 'Lapsed over 12 months', rules: [{ field: 'daysSinceService', op: 'gt', value: 365 }] },
            { label: 'No service agreement', rules: [{ field: 'hasAgreement', op: 'is_false', value: '' }, { field: 'jobCount', op: 'gte', value: 2 }] },
            { label: 'High value customers', rules: [{ field: 'lifetimeValue', op: 'gte', value: 3000 }] },
            { label: 'Commercial accounts', rules: [{ field: 'type', op: 'eq', value: 'commercial' }] },
            { label: 'Open estimate, no decision', rules: [{ field: 'hasOpenEstimate', op: 'is_true', value: '' }] },
          ].map((idea) =>
            h('button', {
              onclick: () => campaignEditor({ name: idea.label, subject: '', body: '', segment: { match: 'all', rules: idea.rules } }),
            }, idea.label),
          ),
        ),
      ),
    );
  }

  const TABS = [
    ['campaigns', 'Campaigns', () => campaignsTab()],
    ['automations', 'Automations', automationsTab],
    ['audience', 'Audience & performance', audienceTab],
    ['outbox', 'Outbox', outboxTab],
  ];

  async function draw() {
    const [, , renderTab] = TABS.find(([key]) => key === tab);
    const body = h('div', {}, spinner());

    mount(
      root,
      h('div', { class: 'stack' },
        h('div', { class: 'tabs' },
          ...TABS.map(([key, label]) =>
            h('button', { class: tab === key ? 'active' : '', onclick: () => { tab = key; draw(); } }, label),
          ),
        ),
        body,
      ),
    );

    mount(body, await renderTab());
  }

  mount(root, spinner());
  await loadAll();
  await draw();
}
