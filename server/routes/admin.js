import { Router, badRequest, unauthorized } from '../lib/http.js';
import { db, table, insert, update, save } from '../db.js';
import { uid } from '../lib/id.js';
import {
  hashPassword,
  verifyPassword,
  createSession,
  destroySession,
  bearerToken,
  requireUser,
  requireRole,
  publicUser,
} from '../lib/auth.js';
import { str, num, bool, list, oneOf, email as emailField } from '../lib/validate.js';
import { settings, logActivity, requireRecord } from '../services.js';
import { SKILLS } from '../lib/defaults.js';

export const adminRouter = new Router();

// ── Session ────────────────────────────────────────────────────────────────

adminRouter.post('/api/auth/login', async (req, { body }) => {
  const address = emailField(body.email, 'email', { required: true });
  const password = str(body.password, 'password', { required: true, max: 200 });

  const user = table('users').find((item) => item.email.toLowerCase() === address);
  // Same message either way — distinguishing them tells an attacker which
  // addresses are real.
  if (!user || !verifyPassword(password, user.passwordHash) || user.active === false) {
    throw unauthorized('Email or password is incorrect');
  }

  const session = createSession(user.id);
  update('users', user.id, { lastLoginAt: new Date().toISOString() });
  return {
    token: session.token,
    expiresAt: session.expiresAt,
    user: publicUser(user),
    settings: settings(),
  };
});

adminRouter.post('/api/auth/logout', async (req) => {
  const value = bearerToken(req);
  if (value) destroySession(value);
  return { loggedOut: true };
});

adminRouter.get('/api/auth/me', (req) => {
  const user = requireUser(req);
  return { user: publicUser(user), settings: settings() };
});

adminRouter.post('/api/auth/password', async (req, { body }) => {
  const user = requireUser(req);
  const current = str(body.currentPassword, 'currentPassword', { required: true, max: 200 });
  const next = str(body.newPassword, 'newPassword', { required: true, max: 200 });
  if (next.length < 8) throw badRequest('New password must be at least 8 characters');
  if (!verifyPassword(current, user.passwordHash)) throw badRequest('Current password is incorrect');
  update('users', user.id, { passwordHash: hashPassword(next) });
  return { updated: true };
});

// ── Team ───────────────────────────────────────────────────────────────────

adminRouter.get('/api/users', (req) => {
  requireUser(req);
  return { users: table('users').map(publicUser), skills: settings().skills || SKILLS };
});

function userPayload(body, existing = {}) {
  return {
    name: str(body.name ?? existing.name, 'name', { required: true, max: 120 }),
    email: emailField(body.email ?? existing.email, 'email', { required: true }),
    phone: str(body.phone ?? existing.phone, 'phone', { max: 40 }),
    role: oneOf(body.role ?? existing.role, 'role', ['admin', 'dispatcher', 'tech'], 'tech'),
    skills: list(body.skills ?? existing.skills, 'skills', (skill) => str(skill, 'skill', { max: 40 })),
    color: str(body.color ?? existing.color, 'color', { max: 20 }) || '#0f4c81',
    hourlyRateCents: Math.round(num(body.hourlyRateCents ?? existing.hourlyRateCents, 'hourlyRateCents', { fallback: 0, min: 0, max: 100000000 })),
    active: bool(body.active ?? existing.active, true),
    startFromHome: bool(body.startFromHome ?? existing.startFromHome, false),
    returnToShop: bool(body.returnToShop ?? existing.returnToShop, true),
    homeLocation:
      body.homeLocation && body.homeLocation.lat !== undefined && body.homeLocation.lat !== ''
        ? {
            lat: num(body.homeLocation.lat, 'homeLocation.lat', { min: -90, max: 90 }),
            lng: num(body.homeLocation.lng, 'homeLocation.lng', { min: -180, max: 180 }),
          }
        : (existing.homeLocation ?? null),
  };
}

adminRouter.post('/api/users', async (req, { body }) => {
  requireRole(req, 'admin');
  const payload = userPayload(body);
  if (table('users').some((user) => user.email.toLowerCase() === payload.email)) {
    throw badRequest('A team member with that email already exists');
  }
  const password = str(body.password, 'password', { required: true, max: 200 });
  if (password.length < 8) throw badRequest('Password must be at least 8 characters');

  const user = {
    id: uid(),
    ...payload,
    passwordHash: hashPassword(password),
    createdAt: new Date().toISOString(),
  };
  insert('users', user);
  logActivity('user.created', `Added team member ${user.name}`, {});
  return { user: publicUser(user) };
});

adminRouter.patch('/api/users/:id', async (req, { params, body }) => {
  const actor = requireUser(req);
  const existing = requireRecord('users', params.id, 'Team member');
  // Anyone may edit themselves; changing someone else (or any role) is admin-only.
  if (actor.id !== existing.id || body.role !== undefined) requireRole(req, 'admin');

  const payload = userPayload(body, existing);
  if (
    existing.role === 'admin' &&
    payload.role !== 'admin' &&
    table('users').filter((user) => user.role === 'admin' && user.active !== false).length === 1
  ) {
    throw badRequest('This is the only active admin — promote someone else first.');
  }
  if (body.password) {
    const password = str(body.password, 'password', { max: 200 });
    if (password.length < 8) throw badRequest('Password must be at least 8 characters');
    requireRole(req, 'admin');
    payload.passwordHash = hashPassword(password);
  }
  return { user: publicUser(update('users', existing.id, payload)) };
});

// ── Settings ───────────────────────────────────────────────────────────────

adminRouter.get('/api/settings', (req) => {
  requireUser(req);
  const config = settings();
  // Never echo the outbound webhook credential back to the browser.
  return { settings: { ...config, email: { ...config.email, webhookAuthHeader: config.email.webhookAuthHeader ? '••••••••' : '' } } };
});

adminRouter.patch('/api/settings', async (req, { body }) => {
  requireRole(req, 'admin');
  const config = settings();

  if (body.company) {
    Object.assign(config.company, {
      name: str(body.company.name ?? config.company.name, 'company.name', { required: true, max: 200 }),
      trade: str(body.company.trade ?? config.company.trade, 'company.trade', { max: 120 }),
      email: emailField(body.company.email ?? config.company.email, 'company.email'),
      phone: str(body.company.phone ?? config.company.phone, 'company.phone', { max: 40 }),
      website: str(body.company.website ?? config.company.website, 'company.website', { max: 300 }),
      license: str(body.company.license ?? config.company.license, 'company.license', { max: 80 }),
      appUrl: str(body.company.appUrl ?? config.company.appUrl, 'company.appUrl', { max: 300 }),
    });
    if (body.company.address) {
      config.company.address = {
        line1: str(body.company.address.line1, 'address.line1', { max: 200 }),
        city: str(body.company.address.city, 'address.city', { max: 120 }),
        state: str(body.company.address.state, 'address.state', { max: 60 }),
        postalCode: str(body.company.address.postalCode, 'address.postalCode', { max: 20 }),
      };
    }
    if (body.company.location && body.company.location.lat !== undefined) {
      config.company.location = {
        lat: num(body.company.location.lat, 'location.lat', { min: -90, max: 90 }),
        lng: num(body.company.location.lng, 'location.lng', { min: -180, max: 180 }),
      };
    }
  }

  if (body.business) {
    Object.assign(config.business, {
      timezone: str(body.business.timezone ?? config.business.timezone, 'business.timezone', { max: 60 }),
      dayStart: str(body.business.dayStart ?? config.business.dayStart, 'business.dayStart', { max: 5 }),
      dayEnd: str(body.business.dayEnd ?? config.business.dayEnd, 'business.dayEnd', { max: 5 }),
      defaultJobMinutes: num(body.business.defaultJobMinutes ?? config.business.defaultJobMinutes, 'business.defaultJobMinutes', { min: 15, max: 480 }),
      driveBufferMinutes: num(body.business.driveBufferMinutes ?? config.business.driveBufferMinutes, 'business.driveBufferMinutes', { min: 0, max: 120 }),
      workDays: body.business.workDays
        ? list(body.business.workDays, 'workDays', (day) => num(day, 'workDay', { min: 0, max: 6 }))
        : config.business.workDays,
    });
  }

  if (body.billing) {
    Object.assign(config.billing, {
      taxRate: num(body.billing.taxRate ?? config.billing.taxRate, 'billing.taxRate', { min: 0, max: 30 }),
      paymentTermsDays: num(body.billing.paymentTermsDays ?? config.billing.paymentTermsDays, 'billing.paymentTermsDays', { min: 0, max: 180 }),
      estimateValidDays: num(body.billing.estimateValidDays ?? config.billing.estimateValidDays, 'billing.estimateValidDays', { min: 1, max: 365 }),
      depositPercent: num(body.billing.depositPercent ?? config.billing.depositPercent, 'billing.depositPercent', { min: 0, max: 100 }),
      lateFeePercent: num(body.billing.lateFeePercent ?? config.billing.lateFeePercent, 'billing.lateFeePercent', { min: 0, max: 100 }),
      invoiceFooter: str(body.billing.invoiceFooter ?? config.billing.invoiceFooter, 'billing.invoiceFooter', { max: 2000 }),
    });
  }

  if (body.email) {
    Object.assign(config.email, {
      transport: oneOf(body.email.transport ?? config.email.transport, 'email.transport', ['outbox', 'webhook'], 'outbox'),
      fromAddress: emailField(body.email.fromAddress ?? config.email.fromAddress, 'email.fromAddress'),
      fromName: str(body.email.fromName ?? config.email.fromName, 'email.fromName', { max: 120 }),
      replyTo: emailField(body.email.replyTo ?? config.email.replyTo, 'email.replyTo'),
      webhookUrl: str(body.email.webhookUrl ?? config.email.webhookUrl, 'email.webhookUrl', { max: 500 }),
      dailySendLimit: num(body.email.dailySendLimit ?? config.email.dailySendLimit, 'email.dailySendLimit', { min: 1, max: 1000000 }),
    });
    // The masked placeholder must not overwrite the stored credential.
    if (body.email.webhookAuthHeader !== undefined && !/^•+$/.test(body.email.webhookAuthHeader)) {
      config.email.webhookAuthHeader = str(body.email.webhookAuthHeader, 'email.webhookAuthHeader', { max: 500 });
    }
  }

  save();
  logActivity('settings.updated', 'Company settings updated', {});
  return { settings: config };
});

adminRouter.get('/api/activity', (req, { query }) => {
  requireUser(req);
  const limit = num(query.get('limit'), 'limit', { fallback: 50, min: 1, max: 500 });
  const customerId = query.get('customerId');
  let rows = table('activity');
  if (customerId) rows = rows.filter((entry) => entry.customerId === customerId);
  return { activity: rows.slice(0, limit) };
});

/** Global search across customers, work orders, estimates, and invoices. */
adminRouter.get('/api/search', (req, { query }) => {
  requireUser(req);
  const term = String(query.get('q') || '').trim().toLowerCase();
  if (term.length < 2) return { results: [] };
  const data = db();
  const results = [];

  for (const customer of data.customers) {
    if (`${customer.name} ${customer.company} ${customer.email} ${customer.phone}`.toLowerCase().includes(term)) {
      results.push({ kind: 'customer', id: customer.id, title: customer.name, subtitle: customer.email || customer.phone });
    }
  }
  const customerName = (id) => data.customers.find((customer) => customer.id === id)?.name || '';
  for (const job of data.jobs) {
    if (`${job.number} ${job.title}`.toLowerCase().includes(term)) {
      results.push({ kind: 'job', id: job.id, title: `${job.number} · ${job.title}`, subtitle: customerName(job.customerId) });
    }
  }
  for (const estimate of data.estimates) {
    if (`${estimate.number} ${estimate.title}`.toLowerCase().includes(term)) {
      results.push({ kind: 'estimate', id: estimate.id, title: `${estimate.number} · ${estimate.title}`, subtitle: customerName(estimate.customerId) });
    }
  }
  for (const invoice of data.invoices) {
    if (String(invoice.number).toLowerCase().includes(term)) {
      results.push({ kind: 'invoice', id: invoice.id, title: invoice.number, subtitle: customerName(invoice.customerId) });
    }
  }
  return { results: results.slice(0, 25) };
});
