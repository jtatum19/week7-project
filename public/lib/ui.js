/**
 * Minimal DOM toolkit. `h` builds elements, `mount` swaps children, and the
 * modal/toast helpers keep interaction code out of the views.
 *
 * Text always goes through textContent (never innerHTML), so customer-entered
 * names and notes can never execute as markup. The one place raw HTML is
 * rendered — email previews — is sandboxed in an iframe.
 */

export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);

  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') element.className = value;
    else if (key === 'style' && typeof value === 'object') Object.assign(element.style, value);
    else if (key === 'dataset') Object.assign(element.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      element.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'html') element.innerHTML = value;
    else if (key in element && key !== 'list' && typeof value !== 'object') element[key] = value;
    else element.setAttribute(key, value);
  }

  append(element, children);
  return element;
}

function append(parent, children) {
  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false || child === true) continue;
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export const frag = (...children) => {
  const fragment = document.createDocumentFragment();
  append(fragment, children);
  return fragment;
};

export function mount(target, ...children) {
  target.replaceChildren();
  append(target, children);
  return target;
}

export const qs = (selector, root = document) => root.querySelector(selector);

// ── Toasts ────────────────────────────────────────────────────────────────

export function toast(message, { kind = '', title = '', timeout = 4200 } = {}) {
  const root = qs('#toasts');
  const node = h('div', { class: `toast ${kind}` }, title ? h('b', {}, title) : null, message);
  root.append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity .2s';
    setTimeout(() => node.remove(), 220);
  }, timeout);
  return node;
}

export const toastError = (error) =>
  toast(error?.message || String(error), { kind: 'error', title: 'Something went wrong' });

export const toastOk = (message) => toast(message, { kind: 'ok' });

// ── Modal ─────────────────────────────────────────────────────────────────

let closeCurrentModal = null;

/**
 * Opens a modal and resolves with whatever `close(value)` is called with —
 * `null` when dismissed, so callers can `if (!result) return;`.
 */
export function modal({ title, body, footer, wide = false, onOpen }) {
  return new Promise((resolve) => {
    const finish = (value) => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      closeCurrentModal = null;
      resolve(value);
    };

    const onKey = (event) => {
      if (event.key === 'Escape') finish(null);
    };

    const content = typeof body === 'function' ? body(finish) : body;
    const foot = typeof footer === 'function' ? footer(finish) : footer;

    const overlay = h(
      'div',
      {
        class: 'overlay',
        onclick: (event) => {
          if (event.target === overlay) finish(null);
        },
      },
      h(
        'div',
        { class: `modal ${wide ? 'wide' : ''}` },
        h(
          'div',
          { class: 'modal-head' },
          h('h2', {}, title),
          h('button', { class: 'ghost icon', onclick: () => finish(null), title: 'Close' }, '✕'),
        ),
        h('div', { class: 'modal-body' }, content),
        foot ? h('div', { class: 'modal-foot' }, foot) : null,
      ),
    );

    document.addEventListener('keydown', onKey);
    qs('#modal-root').append(overlay);
    closeCurrentModal = finish;
    if (onOpen) onOpen(overlay, finish);

    const firstInput = overlay.querySelector('input, select, textarea');
    if (firstInput) firstInput.focus();
  });
}

export const closeModal = (value = null) => closeCurrentModal?.(value);

export const confirmDialog = (message, { title = 'Are you sure?', confirmLabel = 'Confirm', danger = false } = {}) =>
  modal({
    title,
    body: h('p', { style: { margin: 0, lineHeight: '1.6' } }, message),
    footer: (close) => [
      h('button', { onclick: () => close(false) }, 'Cancel'),
      h('button', { class: danger ? 'danger' : 'primary', onclick: () => close(true) }, confirmLabel),
    ],
  });

// ── Form helpers ──────────────────────────────────────────────────────────

export function field(label, control, hint) {
  return h('div', { class: 'field' }, h('label', {}, label), control, hint ? h('div', { class: 'hint' }, hint) : null);
}

export function input(props = {}) {
  return h('input', { type: 'text', ...props });
}

export function select(options, props = {}) {
  const element = h(
    'select',
    props,
    ...options.map((option) => {
      const value = typeof option === 'string' ? option : option.value;
      const label = typeof option === 'string' ? option : option.label;
      return h('option', { value, selected: String(value) === String(props.value) }, label);
    }),
  );
  if (props.value !== undefined) element.value = props.value;
  return element;
}

/** Reads a form into a plain object, coercing numbers and checkboxes. */
export function readForm(root) {
  const values = {};
  for (const element of root.querySelectorAll('[name]')) {
    const { name, type } = element;
    if (type === 'checkbox') values[name] = element.checked;
    else if (type === 'number') values[name] = element.value === '' ? null : Number(element.value);
    else values[name] = element.value;
  }
  return values;
}

/** Disables a button and shows progress while an async action runs. */
export async function withBusy(button, action) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Working…';
  try {
    return await action();
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

export const empty = (title, message, action) =>
  h('div', { class: 'empty' }, h('div', { class: 'big' }, '⌀'), h('h3', {}, title), h('p', {}, message), action);

export const spinner = () => h('div', { style: { display: 'grid', placeItems: 'center', padding: '48px' } }, h('div', { class: 'spinner' }));
