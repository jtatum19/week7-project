import { badRequest } from './http.js';

export const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function str(value, field, { required = false, max = 5000, fallback = '' } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`"${field}" is required`);
    return fallback;
  }
  if (typeof value !== 'string') throw badRequest(`"${field}" must be a string`);
  const trimmed = value.trim();
  if (!trimmed && required) throw badRequest(`"${field}" is required`);
  if (trimmed.length > max) throw badRequest(`"${field}" must be ${max} characters or fewer`);
  return trimmed;
}

export function num(value, field, { required = false, min = -Infinity, max = Infinity, fallback = 0 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`"${field}" is required`);
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw badRequest(`"${field}" must be a number`);
  if (parsed < min || parsed > max) throw badRequest(`"${field}" must be between ${min} and ${max}`);
  return parsed;
}

export function bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return value === 'true' || value === 1 || value === '1';
}

export function oneOf(value, field, allowed, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw badRequest(`"${field}" is required`);
  }
  if (!allowed.includes(value)) {
    throw badRequest(`"${field}" must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

export function list(value, field, mapper = (item) => item) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest(`"${field}" must be an array`);
  return value.map(mapper);
}

export function isoDate(value, field, { required = false, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`"${field}" is required`);
    return fallback;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw badRequest(`"${field}" is not a valid date`);
  return date.toISOString();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function email(value, field, { required = false } = {}) {
  const text = str(value, field, { required, max: 320 });
  if (!text) return '';
  if (!EMAIL_RE.test(text)) throw badRequest(`"${field}" is not a valid email address`);
  return text.toLowerCase();
}

export const isValidEmail = (value) => typeof value === 'string' && EMAIL_RE.test(value.trim());

/** Digits-only comparison so "(512) 555-0134" and "5125550134" are one number. */
export const normalizePhone = (value) => String(value || '').replace(/\D/g, '');

/**
 * Escapes text destined for an HTML context (email previews, rendered templates).
 * Marketing bodies accept merge fields from customer records, and a customer
 * named `<script>` must not become executable markup in the preview pane.
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
