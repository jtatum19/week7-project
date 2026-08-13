import { api } from '../lib/api.js';
import { h, mount, modal, field, input, select, readForm, toastOk, toastError, spinner } from '../lib/ui.js';
import { card, table, badge, avatar } from '../lib/components.js';
import { money, titleCase, date } from '../lib/format.js';
import { store } from '../app.js';

export async function renderSettings(root) {
  let tab = 'company';
  const isAdmin = store.user?.role === 'admin';

  async function companyTab() {
    const { settings } = await api.get('/api/settings');

    const form = h(
      'form',
      { id: 'settings-form', onsubmit: (event) => event.preventDefault() },
      h('h3', { style: { marginBottom: '10px' } }, 'Company'),
      h('div', { class: 'field-row' },
        field('Company name', input({ name: 'name', value: settings.company.name })),
        field('Trade', input({ name: 'trade', value: settings.company.trade })),
      ),
      h('div', { class: 'field-row three' },
        field('Phone', input({ name: 'phone', value: settings.company.phone })),
        field('Email', input({ name: 'email', type: 'email', value: settings.company.email })),
        field('License #', input({ name: 'license', value: settings.company.license })),
      ),
      field('Website', input({ name: 'website', value: settings.company.website })),
      field('Street', input({ name: 'line1', value: settings.company.address?.line1 || '' })),
      h('div', { class: 'field-row three' },
        field('City', input({ name: 'city', value: settings.company.address?.city || '' })),
        field('State', input({ name: 'state', value: settings.company.address?.state || '' })),
        field('ZIP', input({ name: 'postalCode', value: settings.company.address?.postalCode || '' })),
      ),
      h('div', { class: 'field-row' },
        field('Shop latitude', input({ name: 'lat', type: 'number', step: '0.00001', value: settings.company.location?.lat ?? '' }), 'Routes start and end here'),
        field('Shop longitude', input({ name: 'lng', type: 'number', step: '0.00001', value: settings.company.location?.lng ?? '' })),
      ),

      h('h3', { style: { margin: '18px 0 10px' } }, 'Working hours'),
      h('div', { class: 'field-row three' },
        field('Day starts', input({ name: 'dayStart', type: 'time', value: settings.business.dayStart })),
        field('Day ends', input({ name: 'dayEnd', type: 'time', value: settings.business.dayEnd })),
        field('Default job length (min)', input({ name: 'defaultJobMinutes', type: 'number', value: settings.business.defaultJobMinutes, step: 15 })),
      ),

      h('h3', { style: { margin: '18px 0 10px' } }, 'Billing'),
      h('div', { class: 'field-row three' },
        field('Sales tax (%)', input({ name: 'taxRate', type: 'number', step: '0.01', value: settings.billing.taxRate })),
        field('Payment terms (days)', input({ name: 'paymentTermsDays', type: 'number', value: settings.billing.paymentTermsDays })),
        field('Estimate valid (days)', input({ name: 'estimateValidDays', type: 'number', value: settings.billing.estimateValidDays })),
      ),
      field('Invoice footer', h('textarea', { name: 'invoiceFooter' }, settings.billing.invoiceFooter)),

      h('h3', { style: { margin: '18px 0 10px' } }, 'Email delivery'),
      h('div', { class: 'field-row' },
        field('Transport', select([
          { value: 'outbox', label: 'Outbox (record only — nothing leaves this machine)' },
          { value: 'webhook', label: 'Webhook (forward to your email provider)' },
        ], { name: 'transport', value: settings.email.transport }), 'Outbox is the safe default for demos and development'),
        field('From address', input({ name: 'fromAddress', type: 'email', value: settings.email.fromAddress })),
      ),
      h('div', { class: 'field-row' },
        field('Webhook URL', input({ name: 'webhookUrl', value: settings.email.webhookUrl, placeholder: 'https://api.postmarkapp.com/email' })),
        field('Auth header', input({ name: 'webhookAuthHeader', value: settings.email.webhookAuthHeader, placeholder: 'Bearer …' }), 'Stored server-side and never sent back to the browser'),
      ),

      h('div', { class: 'row end', style: { marginTop: '18px' } },
        h('button', {
          class: 'primary',
          disabled: !isAdmin,
          onclick: async (event) => {
            const values = readForm(document.getElementById('settings-form'));
            try {
              await api.patch('/api/settings', {
                company: {
                  name: values.name, trade: values.trade, phone: values.phone, email: values.email,
                  license: values.license, website: values.website,
                  address: { line1: values.line1, city: values.city, state: values.state, postalCode: values.postalCode },
                  location: values.lat && values.lng ? { lat: values.lat, lng: values.lng } : undefined,
                },
                business: { dayStart: values.dayStart, dayEnd: values.dayEnd, defaultJobMinutes: values.defaultJobMinutes },
                billing: {
                  taxRate: values.taxRate, paymentTermsDays: values.paymentTermsDays,
                  estimateValidDays: values.estimateValidDays, invoiceFooter: values.invoiceFooter,
                },
                email: {
                  transport: values.transport, fromAddress: values.fromAddress,
                  webhookUrl: values.webhookUrl, webhookAuthHeader: values.webhookAuthHeader,
                },
              });
              toastOk('Settings saved.');
            } catch (error) {
              toastError(error);
            }
          },
        }, 'Save settings'),
      ),
      !isAdmin ? h('p', { class: 'muted' }, 'Only admins can change company settings.') : null,
    );

    return card('Company settings', {}, form);
  }

  async function teamTab() {
    const { users, skills } = await api.get('/api/users');

    async function userForm(existing) {
      const result = await modal({
        title: existing ? `Edit ${existing.name}` : 'Add team member',
        body: () =>
          h('form', { id: 'user-form', onsubmit: (event) => event.preventDefault() },
            h('div', { class: 'field-row' },
              field('Name *', input({ name: 'name', value: existing?.name || '', required: true })),
              field('Email *', input({ name: 'email', type: 'email', value: existing?.email || '', required: true })),
            ),
            h('div', { class: 'field-row three' },
              field('Role', select([{ value: 'tech', label: 'Technician' }, { value: 'dispatcher', label: 'Dispatcher' }, { value: 'admin', label: 'Admin' }], { name: 'role', value: existing?.role || 'tech' })),
              field('Phone', input({ name: 'phone', value: existing?.phone || '' })),
              field('Colour', input({ name: 'color', type: 'color', value: existing?.color || '#0f4c81' })),
            ),
            !existing ? field('Password *', input({ name: 'password', type: 'password' }), 'At least 8 characters') : null,
            field('Skills', h('div', { class: 'row wrap', style: { gap: '10px' } },
              ...skills.map((skill) =>
                h('label', { class: 'checkbox' },
                  h('input', { type: 'checkbox', name: `skill:${skill}`, checked: (existing?.skills || []).includes(skill) }),
                  skill,
                ),
              ),
            )),
            h('label', { class: 'checkbox' },
              h('input', { type: 'checkbox', name: 'startFromHome', checked: Boolean(existing?.startFromHome) }),
              'Starts the day from home rather than the shop',
            ),
            h('div', { class: 'field-row', style: { marginTop: '10px' } },
              field('Home latitude', input({ name: 'lat', type: 'number', step: '0.00001', value: existing?.homeLocation?.lat ?? '' })),
              field('Home longitude', input({ name: 'lng', type: 'number', step: '0.00001', value: existing?.homeLocation?.lng ?? '' })),
            ),
          ),
        footer: (close) => [
          h('button', { onclick: () => close(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => close(readForm(document.getElementById('user-form'))) }, existing ? 'Save' : 'Add member'),
        ],
      });
      if (!result) return;

      const payload = {
        name: result.name,
        email: result.email,
        role: result.role,
        phone: result.phone,
        color: result.color,
        startFromHome: result.startFromHome,
        skills: skills.filter((skill) => result[`skill:${skill}`]),
        homeLocation: result.lat && result.lng ? { lat: result.lat, lng: result.lng } : undefined,
      };
      if (result.password) payload.password = result.password;

      try {
        if (existing) await api.patch(`/api/users/${existing.id}`, payload);
        else await api.post('/api/users', payload);
        toastOk(existing ? 'Team member updated.' : 'Team member added.');
        draw();
      } catch (error) {
        toastError(error);
      }
    }

    return card(
      'Team',
      { subtitle: 'Roles control what each person can do', actions: isAdmin ? h('button', { class: 'primary sm', onclick: () => userForm(null) }, '+ Add member') : null, flush: true },
      table(
        [
          { label: 'Name', render: (user) => h('div', { class: 'row' }, avatar(user.name, user.color, 'sm'), h('div', {}, h('b', {}, user.name), h('div', { class: 'muted', style: { fontSize: '12px' } }, user.email))) },
          { label: 'Role', render: (user) => badge(user.role === 'admin' ? 'approved' : user.role === 'dispatcher' ? 'sent' : 'draft', titleCase(user.role)) },
          { label: 'Skills', render: (user) => h('div', { class: 'row wrap', style: { gap: '3px' } }, ...(user.skills || []).slice(0, 4).map((skill) => h('span', { class: 'badge' }, skill))) },
          { label: 'Starts from', render: (user) => (user.startFromHome ? 'Home' : 'Shop') },
          { label: 'Status', render: (user) => badge(user.active === false ? 'inactive' : 'active') },
          {
            label: '',
            render: (user) => (isAdmin || user.id === store.user.id ? h('button', { class: 'sm ghost', onclick: () => userForm(user) }, 'Edit') : null),
          },
        ],
        users,
      ),
    );
  }

  async function accountTab() {
    return card(
      'Your account',
      {},
      h('form', { id: 'password-form', onsubmit: (event) => event.preventDefault() },
        h('p', { class: 'muted' }, `Signed in as ${store.user.name} (${store.user.email}).`),
        field('Current password', input({ name: 'currentPassword', type: 'password' })),
        field('New password', input({ name: 'newPassword', type: 'password' }), 'At least 8 characters'),
        h('div', { class: 'row end' },
          h('button', {
            class: 'primary',
            onclick: async () => {
              const values = readForm(document.getElementById('password-form'));
              try {
                await api.post('/api/auth/password', values);
                toastOk('Password changed.');
                document.getElementById('password-form').reset();
              } catch (error) {
                toastError(error);
              }
            },
          }, 'Change password'),
        ),
      ),
      h('div', { style: { marginTop: '20px', paddingTop: '16px', borderTop: '1px solid var(--border)' } },
        h('h3', { style: { marginBottom: '8px' } }, 'Appearance'),
        h('div', { class: 'row' },
          ...[['', 'Match system'], ['light', 'Light'], ['dark', 'Dark']].map(([value, label]) =>
            h('button', {
              class: (localStorage.getItem('fieldpulse.theme') || '') === value ? 'primary' : '',
              onclick: () => {
                if (value) {
                  localStorage.setItem('fieldpulse.theme', value);
                  document.documentElement.dataset.theme = value;
                } else {
                  localStorage.removeItem('fieldpulse.theme');
                  delete document.documentElement.dataset.theme;
                }
                draw();
              },
            }, label),
          ),
        ),
      ),
    );
  }

  const TABS = [
    ['company', 'Company', companyTab],
    ['team', 'Team', teamTab],
    ['account', 'Account', accountTab],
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
      ),
    );
    mount(body, await renderTab());
  }

  await draw();
}

// Apply the saved theme as early as possible so there's no flash of the wrong one.
const savedTheme = localStorage.getItem('fieldpulse.theme');
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
