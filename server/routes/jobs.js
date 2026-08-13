import { Router, badRequest, forbidden } from '../lib/http.js';
import { db, table, insert, update, remove } from '../db.js';
import { uid, nextNumber } from '../lib/id.js';
import { requireUser, requireRole } from '../lib/auth.js';
import { str, num, list, oneOf, isoDate, bool } from '../lib/validate.js';
import { normalizeLineItems, normalizeDiscount } from '../lib/lineitems.js';
import { JOB_STATUSES, PRIORITIES, ARRIVAL_WINDOWS } from '../lib/defaults.js';
import { estimateDuration } from '../lib/pricing.js';
import { hydrateJob, logActivity, requireRecord, settings, jobAsStop, technicianForDispatch } from '../services.js';
import { suggestTechnicians } from '../lib/dispatch.js';
import { notifyOnTheWay } from '../lib/automation.js';

export const jobsRouter = new Router();

/**
 * Legal status transitions. Enforcing this stops the board from reaching states
 * nobody can explain — a completed job silently reverting to unscheduled, or an
 * invoiced job being edited out from under its invoice.
 */
const TRANSITIONS = {
  unscheduled: ['scheduled', 'cancelled'],
  scheduled: ['dispatched', 'en_route', 'in_progress', 'unscheduled', 'on_hold', 'cancelled'],
  dispatched: ['en_route', 'in_progress', 'scheduled', 'on_hold', 'cancelled'],
  en_route: ['in_progress', 'on_hold', 'scheduled', 'cancelled'],
  in_progress: ['completed', 'on_hold', 'cancelled'],
  on_hold: ['scheduled', 'in_progress', 'cancelled'],
  completed: ['invoiced', 'in_progress'],
  invoiced: [],
  cancelled: ['unscheduled'],
};

const isTechOnJob = (user, job) => (job.assignedTo || []).includes(user.id);

/** Techs may only touch their own jobs; dispatchers and admins see everything. */
function assertJobAccess(user, job) {
  if (user.role === 'tech' && !isTechOnJob(user, job)) {
    throw forbidden('This work order is not assigned to you');
  }
}

function jobPayload(body, existing = {}) {
  const config = settings();
  const lineItems =
    body.lineItems !== undefined ? normalizeLineItems(body.lineItems) : existing.lineItems || [];

  const scheduledStart = body.scheduledStart !== undefined
    ? isoDate(body.scheduledStart, 'scheduledStart')
    : existing.scheduledStart ?? null;

  const durationMinutes =
    body.durationMinutes !== undefined && body.durationMinutes !== null && body.durationMinutes !== ''
      ? num(body.durationMinutes, 'durationMinutes', { min: 15, max: 24 * 60 })
      : existing.durationMinutes || estimateDuration(lineItems, config.business.defaultJobMinutes);

  const windowId = body.arrivalWindow !== undefined ? body.arrivalWindow : existing.arrivalWindowId;
  const window = ARRIVAL_WINDOWS.find((item) => item.id === windowId);

  // Promised windows are stored as absolute timestamps on the scheduled day so
  // the routing engine can compare them directly against computed arrivals.
  let windowStart = existing.windowStart ?? null;
  let windowEnd = existing.windowEnd ?? null;
  if (window && scheduledStart) {
    const day = new Date(scheduledStart);
    const startAt = new Date(day);
    startAt.setHours(Math.floor(window.startMinutes / 60), window.startMinutes % 60, 0, 0);
    const endAt = new Date(day);
    endAt.setHours(Math.floor(window.endMinutes / 60), window.endMinutes % 60, 0, 0);
    windowStart = startAt.toISOString();
    windowEnd = endAt.toISOString();
  }

  return {
    title: str(body.title ?? existing.title, 'title', { required: true, max: 200 }),
    description: str(body.description ?? existing.description, 'description', { max: 5000 }),
    jobType: str(body.jobType ?? existing.jobType, 'jobType', { max: 80 }) || 'Repair',
    priority: oneOf(body.priority ?? existing.priority, 'priority', PRIORITIES, 'normal'),
    scheduledStart,
    durationMinutes,
    arrivalWindowId: window?.id || null,
    arrivalWindow: window?.label || '',
    windowStart,
    windowEnd,
    assignedTo: body.assignedTo !== undefined
      ? list(body.assignedTo, 'assignedTo', (id) => str(id, 'assignedTo[]', { required: true }))
      : existing.assignedTo || [],
    skillsRequired: body.skillsRequired !== undefined
      ? list(body.skillsRequired, 'skillsRequired', (skill) => str(skill, 'skillsRequired[]'))
      : existing.skillsRequired || [],
    lineItems,
    taxRate: body.taxRate !== undefined ? num(body.taxRate, 'taxRate', { min: 0, max: 30 }) : existing.taxRate ?? config.billing.taxRate,
    discount: body.discount !== undefined ? normalizeDiscount(body.discount) : existing.discount ?? null,
    internalNotes: str(body.internalNotes ?? existing.internalNotes, 'internalNotes', { max: 5000 }),
    customerNotes: str(body.customerNotes ?? existing.customerNotes, 'customerNotes', { max: 5000 }),
  };
}

// ── List & read ────────────────────────────────────────────────────────────

jobsRouter.get('/api/jobs', (req, { query }) => {
  const user = requireUser(req);
  let rows = table('jobs');

  const status = query.get('status');
  const from = query.get('from');
  const to = query.get('to');
  const customerId = query.get('customerId');
  const technicianId = query.get('technicianId');
  const search = String(query.get('q') || '').trim().toLowerCase();

  if (user.role === 'tech') rows = rows.filter((job) => isTechOnJob(user, job));
  if (status) {
    const wanted = status.split(',');
    rows = rows.filter((job) => wanted.includes(job.status));
  }
  if (customerId) rows = rows.filter((job) => job.customerId === customerId);
  if (technicianId) rows = rows.filter((job) => (job.assignedTo || []).includes(technicianId));
  if (from) rows = rows.filter((job) => job.scheduledStart && job.scheduledStart >= from);
  if (to) rows = rows.filter((job) => job.scheduledStart && job.scheduledStart <= to);
  if (query.get('unscheduled') === 'true') rows = rows.filter((job) => !job.scheduledStart);

  const hydrated = rows.map(hydrateJob);
  const filtered = search
    ? hydrated.filter((job) =>
        [job.number, job.title, job.customerName, job.description].filter(Boolean).join(' ').toLowerCase().includes(search),
      )
    : hydrated;

  filtered.sort((a, b) => {
    if (!a.scheduledStart && !b.scheduledStart) return String(b.number).localeCompare(String(a.number));
    if (!a.scheduledStart) return -1;
    if (!b.scheduledStart) return 1;
    return new Date(a.scheduledStart) - new Date(b.scheduledStart);
  });

  const limit = num(query.get('limit'), 'limit', { fallback: 300, min: 1, max: 2000 });
  return { jobs: filtered.slice(0, limit), total: filtered.length };
});

jobsRouter.get('/api/jobs/:id', (req, { params }) => {
  const user = requireUser(req);
  const job = requireRecord('jobs', params.id, 'Work order');
  assertJobAccess(user, job);
  return { job: hydrateJob(job) };
});

// ── Create & update ────────────────────────────────────────────────────────

jobsRouter.post('/api/jobs', async (req, { body }) => {
  const user = requireRole(req, 'dispatcher');
  const customer = requireRecord('customers', str(body.customerId, 'customerId', { required: true }), 'Customer');

  let propertyId = body.propertyId ? str(body.propertyId, 'propertyId') : null;
  if (propertyId) {
    const property = requireRecord('properties', propertyId, 'Property');
    if (property.customerId !== customer.id) throw badRequest('That service location belongs to another customer');
  } else {
    propertyId = db().properties.find((property) => property.customerId === customer.id)?.id || null;
  }

  const payload = jobPayload(body);
  const job = {
    id: uid(),
    number: nextNumber('WO', table('jobs').map((row) => row.number), 3000),
    customerId: customer.id,
    propertyId,
    estimateId: body.estimateId || null,
    agreementId: body.agreementId || null,
    status: payload.scheduledStart ? 'scheduled' : 'unscheduled',
    ...payload,
    checklist: list(body.checklist, 'checklist', (item) => ({
      id: uid(),
      text: str(item.text ?? item, 'checklist[].text', { required: true, max: 300 }),
      done: false,
    })),
    timeEntries: [],
    notes: [],
    photos: [],
    automationLog: [],
    createdBy: user.id,
    createdAt: new Date().toISOString(),
    completedAt: null,
  };

  insert('jobs', job);
  logActivity('job.created', `${job.number} created for ${customer.name}`, { jobId: job.id, customerId: customer.id });
  return { job: hydrateJob(job) };
});

jobsRouter.patch('/api/jobs/:id', async (req, { params, body }) => {
  const user = requireUser(req);
  const existing = requireRecord('jobs', params.id, 'Work order');
  assertJobAccess(user, existing);
  if (existing.status === 'invoiced' && user.role !== 'admin') {
    throw badRequest('This work order has been invoiced. Only an admin can change it.');
  }

  const patch = jobPayload(body, existing);
  // Adding a date to an unscheduled job schedules it; that's what the dispatcher means.
  if (!existing.scheduledStart && patch.scheduledStart && existing.status === 'unscheduled') {
    patch.status = 'scheduled';
  }
  if (existing.scheduledStart && patch.scheduledStart === null && existing.status === 'scheduled') {
    patch.status = 'unscheduled';
  }
  if (body.propertyId !== undefined) {
    const property = requireRecord('properties', body.propertyId, 'Property');
    if (property.customerId !== existing.customerId) throw badRequest('That service location belongs to another customer');
    patch.propertyId = property.id;
  }

  const job = update('jobs', existing.id, patch);
  return { job: hydrateJob(job) };
});

jobsRouter.post('/api/jobs/:id/status', async (req, { params, body }) => {
  const user = requireUser(req);
  const job = requireRecord('jobs', params.id, 'Work order');
  assertJobAccess(user, job);

  const next = oneOf(body.status, 'status', JOB_STATUSES);
  const allowed = TRANSITIONS[job.status] || [];
  if (next !== job.status && !allowed.includes(next)) {
    throw badRequest(`Cannot move a work order from "${job.status}" to "${next}"`, { allowed });
  }
  if (next === 'invoiced' && user.role === 'tech') throw forbidden('Only dispatchers can invoice a work order');

  const patch = { status: next };
  if (next === 'completed') {
    patch.completedAt = new Date().toISOString();
    patch.completionNotes = str(body.notes, 'notes', { max: 5000 });
    if (body.signature) {
      patch.signature = {
        name: str(body.signature.name, 'signature.name', { required: true, max: 120 }),
        signedAt: new Date().toISOString(),
        // A data-URL scribble from the tech's tablet.
        image: str(body.signature.image, 'signature.image', { max: 500000 }),
      };
    }
  }
  if (next === 'in_progress' && !job.startedAt) patch.startedAt = new Date().toISOString();

  const updated = update('jobs', job.id, patch);

  if (next === 'en_route') {
    const customer = db().customers.find((item) => item.id === job.customerId);
    notifyOnTheWay(updated, customer, user);
  }
  logActivity('job.status', `${job.number} → ${next}`, { jobId: job.id, customerId: job.customerId, userId: user.id });
  return { job: hydrateJob(updated) };
});

// ── Field activity: notes, time, checklist ─────────────────────────────────

jobsRouter.post('/api/jobs/:id/notes', async (req, { params, body }) => {
  const user = requireUser(req);
  const job = requireRecord('jobs', params.id, 'Work order');
  assertJobAccess(user, job);
  const note = {
    id: uid(),
    text: str(body.text, 'text', { required: true, max: 5000 }),
    visibility: oneOf(body.visibility, 'visibility', ['internal', 'customer'], 'internal'),
    authorId: user.id,
    authorName: user.name,
    at: new Date().toISOString(),
  };
  if (!Array.isArray(job.notes)) job.notes = [];
  job.notes.push(note);
  update('jobs', job.id, { notes: job.notes });
  return { note, job: hydrateJob(job) };
});

jobsRouter.post('/api/jobs/:id/time', async (req, { params, body }) => {
  const user = requireUser(req);
  const job = requireRecord('jobs', params.id, 'Work order');
  assertJobAccess(user, job);

  const entry = {
    id: uid(),
    userId: str(body.userId, 'userId') || user.id,
    minutes: num(body.minutes, 'minutes', { required: true, min: 1, max: 24 * 60 }),
    kind: oneOf(body.kind, 'kind', ['labor', 'travel', 'break'], 'labor'),
    note: str(body.note, 'note', { max: 500 }),
    at: isoDate(body.at, 'at') || new Date().toISOString(),
  };
  if (!Array.isArray(job.timeEntries)) job.timeEntries = [];
  job.timeEntries.push(entry);
  update('jobs', job.id, { timeEntries: job.timeEntries });
  return { entry, job: hydrateJob(job) };
});

jobsRouter.post('/api/jobs/:id/checklist/:itemId', async (req, { params, body }) => {
  const user = requireUser(req);
  const job = requireRecord('jobs', params.id, 'Work order');
  assertJobAccess(user, job);
  const item = (job.checklist || []).find((entry) => entry.id === params.itemId);
  if (!item) throw badRequest('Checklist item not found');
  item.done = bool(body.done, !item.done);
  item.doneAt = item.done ? new Date().toISOString() : null;
  update('jobs', job.id, { checklist: job.checklist });
  return { job: hydrateJob(job) };
});

// ── Assignment help ────────────────────────────────────────────────────────

jobsRouter.get('/api/jobs/:id/suggested-techs', (req, { params }) => {
  requireRole(req, 'dispatcher');
  const job = requireRecord('jobs', params.id, 'Work order');
  const date = job.scheduledStart || new Date().toISOString();
  const technicians = table('users')
    .filter((user) => user.role === 'tech' && user.active !== false)
    .map((user) => technicianForDispatch(user, date));
  return { suggestions: suggestTechnicians(jobAsStop(job), technicians) };
});

jobsRouter.delete('/api/jobs/:id', (req, { params }) => {
  requireRole(req, 'admin');
  const job = requireRecord('jobs', params.id, 'Work order');
  if (job.status === 'invoiced') throw badRequest('Invoiced work orders cannot be deleted. Void the invoice first.');
  remove('jobs', job.id);
  logActivity('job.deleted', `Deleted ${job.number}`, { customerId: job.customerId });
  return { deleted: true };
});
