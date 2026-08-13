export const money = (cents, { compact = false } = {}) => {
  const value = (Number(cents) || 0) / 100;
  if (compact && Math.abs(value) >= 10000) {
    return `$${(value / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })}k`;
  }
  return value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: compact ? 0 : 2 });
};

export const number = (value) => (Number(value) || 0).toLocaleString('en-US');

export const percent = (value, digits = 1) => `${(Number(value) || 0).toFixed(digits)}%`;

export const date = (value, options = { month: 'short', day: 'numeric', year: 'numeric' }) =>
  value ? new Date(value).toLocaleDateString('en-US', options) : '—';

export const shortDate = (value) => date(value, { month: 'short', day: 'numeric' });

export const time = (value) =>
  value ? new Date(value).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '—';

export const dateTime = (value) => (value ? `${shortDate(value)}, ${time(value)}` : '—');

export const dayName = (value) =>
  value ? new Date(value).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }) : '';

/** "3 days ago", "in 2 weeks" — the phrasing a dispatcher scans fastest. */
export function relative(value) {
  if (!value) return '—';
  const diff = new Date(value).getTime() - Date.now();
  const absolute = Math.abs(diff);
  const minute = 60000;
  const hour = 3600000;
  const day = 86400000;

  const format = (amount, unit) =>
    new Intl.RelativeTimeFormat('en-US', { numeric: 'auto' }).format(Math.round(amount), unit);

  if (absolute < minute) return 'just now';
  if (absolute < hour) return format(diff / minute, 'minute');
  if (absolute < day) return format(diff / hour, 'hour');
  if (absolute < day * 30) return format(diff / day, 'day');
  if (absolute < day * 365) return format(diff / (day * 30), 'month');
  return format(diff / (day * 365), 'year');
}

export const duration = (minutes) => {
  const total = Math.round(Number(minutes) || 0);
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (!hours) return `${rest}m`;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
};

export const initials = (name) =>
  String(name || '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase();

export const titleCase = (value) =>
  String(value || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());

export const addressLine = (address) => {
  if (!address) return '';
  return [address.line1, address.city, address.state, address.postalCode].filter(Boolean).join(', ');
};

export const phone = (value) => {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  return value || '';
};

/** Consistent status colouring across every screen. */
export const STATUS_TONE = {
  unscheduled: '', scheduled: 'info', dispatched: 'info', en_route: 'brand',
  in_progress: 'warn', on_hold: 'warn', completed: 'ok', invoiced: 'ok', cancelled: 'danger',
  draft: '', sent: 'info', approved: 'ok', declined: 'danger', expired: 'warn',
  partial: 'warn', paid: 'ok', overdue: 'danger', void: '',
  active: 'ok', lead: 'info', inactive: '', paused: 'warn',
  emergency: 'danger', high: 'warn', normal: '', low: '',
  sending: 'warn', queued: '', failed: 'danger', suppressed: '',
};

export const tone = (status) => STATUS_TONE[status] ?? '';
