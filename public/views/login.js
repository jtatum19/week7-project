import { api, auth } from '../lib/api.js';
import { h, mount, field, input } from '../lib/ui.js';

export function renderLogin(root, onSuccess) {
  root.className = '';

  const error = h('div', { class: 'badge danger', style: { display: 'none', marginBottom: '12px' } });
  const emailInput = input({ name: 'email', type: 'email', value: 'dana@lonestarmech.example', autocomplete: 'username' });
  const passwordInput = input({ name: 'password', type: 'password', value: 'demo1234', autocomplete: 'current-password' });
  const button = h('button', { class: 'primary', type: 'submit', style: { width: '100%', justifyContent: 'center' } }, 'Sign in');

  const form = h(
    'form',
    {
      onsubmit: async (event) => {
        event.preventDefault();
        error.style.display = 'none';
        button.disabled = true;
        button.textContent = 'Signing in…';
        try {
          const response = await api.login(emailInput.value.trim(), passwordInput.value);
          auth.token = response.token;
          onSuccess();
        } catch (err) {
          error.textContent = err.message;
          error.style.display = 'inline-flex';
          button.disabled = false;
          button.textContent = 'Sign in';
        }
      },
    },
    error,
    field('Email', emailInput),
    field('Password', passwordInput),
    button,
  );

  mount(
    root,
    h(
      'div',
      { class: 'login-page' },
      h(
        'div',
        { class: 'card login-card' },
        h(
          'div',
          { class: 'card-body' },
          h(
            'div',
            { class: 'brand', style: { padding: '0 0 18px' } },
            h('div', { class: 'mark' }, '⚡'),
            h('div', {}, 'FieldPulse', h('small', {}, 'Field service management')),
          ),
          form,
          h(
            'div',
            { class: 'demo-creds' },
            h('b', {}, 'Demo accounts (password: demo1234)'),
            h('div', {}, 'dana@lonestarmech.example — owner / admin'),
            h('div', {}, 'marcus@lonestarmech.example — dispatcher'),
            h('div', {}, 'luis@lonestarmech.example — technician'),
          ),
        ),
      ),
    ),
  );
}
