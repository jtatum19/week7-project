import { Router, badRequest } from '../lib/http.js';
import { db, table, update } from '../db.js';
import { requireUser, requireRole } from '../lib/auth.js';
import { str, num, list, bool, isoDate } from '../lib/validate.js';
import { optimizeRoute, minutesToClock, clockToMinutes } from '../lib/routing.js';
import { dispatchDay } from '../lib/dispatch.js';
import { hydrateJob, jobAsStop, technicianForDispatch, settings, logActivity, requireRecord } from '../services.js';

export const scheduleRouter = new Router();

const dayKey = (value) => (value ? new Date(value).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10));

const activeTechs = () => table('users').filter((user) => user.role === 'tech' && user.active !== false);

/**
 * The dispatch board: one lane per technician for a given day, plus the pool of
 * unscheduled work waiting to be placed.
 */
scheduleRouter.get('/api/schedule', (req, { query }) => {
  requireUser(req);
  const date = dayKey(query.get('date'));
  const config = settings();

  const dayJobs = table('jobs')
    .filter((job) => job.scheduledStart && job.scheduledStart.slice(0, 10) === date && job.status !== 'cancelled')
    .map(hydrateJob)
    .sort((a, b) => new Date(a.scheduledStart) - new Date(b.scheduledStart));

  const lanes = activeTechs().map((tech) => {
    const jobs = dayJobs.filter((job) => (job.assignedTo || []).includes(tech.id));
    const bookedMinutes = jobs.reduce((total, job) => total + (job.durationMinutes || 0), 0);
    const capacity = (clockToMinutes(config.business.dayEnd) - clockToMinutes(config.business.dayStart)) || 480;
    return {
      technician: { id: tech.id, name: tech.name, color: tech.color, skills: tech.skills, phone: tech.phone },
      jobs,
      bookedMinutes,
      capacityMinutes: capacity,
      utilization: Math.round((bookedMinutes / capacity) * 100),
    };
  });

  return {
    date,
    lanes,
    unassigned: dayJobs.filter((job) => !(job.assignedTo || []).length),
    unscheduled: table('jobs')
      .filter((job) => !job.scheduledStart && !['cancelled', 'completed', 'invoiced'].includes(job.status))
      .map(hydrateJob),
    businessHours: { start: config.business.dayStart, end: config.business.dayEnd },
  };
});

/** Drag-and-drop from the board: assign a tech and/or move the time. */
scheduleRouter.post('/api/schedule/assign', async (req, { body }) => {
  requireRole(req, 'dispatcher');
  const job = requireRecord('jobs', str(body.jobId, 'jobId', { required: true }), 'Work order');
  if (['completed', 'invoiced', 'cancelled'].includes(job.status)) {
    throw badRequest(`${job.number} is ${job.status} and cannot be rescheduled.`);
  }

  const patch = {};
  if (body.assignedTo !== undefined) {
    const ids = list(body.assignedTo, 'assignedTo', (id) => str(id, 'assignedTo[]', { required: true }));
    for (const id of ids) requireRecord('users', id, 'Technician');
    patch.assignedTo = ids;
  }
  if (body.scheduledStart !== undefined) {
    patch.scheduledStart = isoDate(body.scheduledStart, 'scheduledStart');
    if (patch.scheduledStart && job.status === 'unscheduled') patch.status = 'scheduled';
    if (!patch.scheduledStart) patch.status = 'unscheduled';
  }
  if (body.durationMinutes !== undefined) {
    patch.durationMinutes = num(body.durationMinutes, 'durationMinutes', { min: 15, max: 24 * 60 });
  }

  const updated = update('jobs', job.id, patch);
  if (patch.assignedTo?.length && (job.assignedTo || []).join() !== patch.assignedTo.join()) {
    const names = patch.assignedTo
      .map((id) => db().users.find((user) => user.id === id)?.name)
      .filter(Boolean)
      .join(', ');
    logActivity('job.assigned', `${job.number} assigned to ${names}`, { jobId: job.id, customerId: job.customerId });
  }
  return { job: hydrateJob(updated) };
});

/**
 * Optimize one technician's day. Returns the proposed order and the savings, and
 * only rewrites the schedule when `apply` is true — a dispatcher should see the
 * plan before the board moves under them.
 */
scheduleRouter.post('/api/schedule/optimize', async (req, { body }) => {
  requireRole(req, 'dispatcher');
  const date = dayKey(body.date);
  const config = settings();
  const technicianId = str(body.technicianId, 'technicianId', { required: true });
  const tech = requireRecord('users', technicianId, 'Technician');
  const apply = bool(body.apply, false);

  const jobs = table('jobs')
    .filter(
      (job) =>
        (job.assignedTo || []).includes(tech.id) &&
        job.scheduledStart?.slice(0, 10) === date &&
        !['cancelled', 'completed', 'invoiced'].includes(job.status),
    )
    .sort((a, b) => new Date(a.scheduledStart) - new Date(b.scheduledStart));

  const stops = jobs.map(jobAsStop).filter((stop) => stop.location);
  const missingLocation = jobs.length - stops.length;

  const dispatchTech = technicianForDispatch(tech, date);
  const departAt = tech.startMinutes ?? clockToMinutes(config.business.dayStart);

  const plan = optimizeRoute({
    start: dispatchTech.startLocation,
    end: dispatchTech.endLocation,
    stops,
    departAtMinutes: departAt,
  });

  if (apply && plan.stops.length) {
    for (const stop of plan.stops) {
      const start = new Date(`${date}T00:00:00`);
      start.setMinutes(stop.arrivalMinutes);
      update('jobs', stop.id, { scheduledStart: start.toISOString(), routeSequence: stop.sequence });
    }
    logActivity(
      'route.optimized',
      `${tech.name}'s route for ${date} re-sequenced — ${plan.savedMinutes} min of driving saved`,
      { userId: tech.id },
    );
  }

  return {
    date,
    technician: { id: tech.id, name: tech.name, color: tech.color },
    applied: apply,
    missingLocation,
    savedMinutes: plan.savedMinutes,
    savedMiles: plan.savedMiles,
    improvementPercent: plan.improvementPercent,
    totals: plan.totals,
    unoptimized: plan.unoptimized,
    start: dispatchTech.startLocation,
    end: dispatchTech.endLocation,
    stops: plan.stops.map((stop) => ({
      ...stop,
      arrival: minutesToClock(stop.arrivalMinutes),
      departure: minutesToClock(stop.departureMinutes),
    })),
    legs: plan.legs,
  };
});

/** Every technician's optimized route for a day — powers the map view. */
scheduleRouter.get('/api/routes', (req, { query }) => {
  requireUser(req);
  const date = dayKey(query.get('date'));
  const config = settings();
  const departDefault = clockToMinutes(config.business.dayStart);

  const routes = activeTechs().map((tech) => {
    const jobs = table('jobs')
      .filter(
        (job) =>
          (job.assignedTo || []).includes(tech.id) &&
          job.scheduledStart?.slice(0, 10) === date &&
          job.status !== 'cancelled',
      )
      .sort((a, b) => new Date(a.scheduledStart) - new Date(b.scheduledStart));

    const dispatchTech = technicianForDispatch(tech, date);
    const stops = jobs.map(jobAsStop).filter((stop) => stop.location);
    const plan = optimizeRoute({
      start: dispatchTech.startLocation,
      end: dispatchTech.endLocation,
      stops,
      departAtMinutes: tech.startMinutes ?? departDefault,
    });

    return {
      technician: { id: tech.id, name: tech.name, color: tech.color },
      start: dispatchTech.startLocation,
      end: dispatchTech.endLocation,
      // Current (as-scheduled) order is what the map draws; the optimizer's
      // proposal is offered alongside it as the potential saving.
      current: stops.map((stop, index) => ({ ...stop, sequence: index + 1 })),
      optimized: plan.stops,
      totals: plan.totals,
      asScheduled: plan.unoptimized,
      savedMinutes: plan.savedMinutes,
      savedMiles: plan.savedMiles,
      improvementPercent: plan.improvementPercent,
    };
  });

  return {
    date,
    shop: config.company.location,
    routes,
    totals: {
      stops: routes.reduce((total, route) => total + route.current.length, 0),
      driveMinutes: routes.reduce((total, route) => total + (route.asScheduled?.driveMinutes || 0), 0),
      potentialSavedMinutes: routes.reduce((total, route) => total + route.savedMinutes, 0),
      potentialSavedMiles: Math.round(routes.reduce((total, route) => total + route.savedMiles, 0) * 10) / 10,
    },
  };
});

/**
 * Auto-dispatch: take the unscheduled pool and lay it across the crew for a day.
 * Preview by default; `apply: true` writes the assignments and arrival times.
 */
scheduleRouter.post('/api/schedule/auto-dispatch', async (req, { body }) => {
  requireRole(req, 'dispatcher');
  const date = dayKey(body.date);
  const config = settings();
  const apply = bool(body.apply, false);

  const requestedIds = list(body.jobIds, 'jobIds', (id) => str(id, 'jobIds[]'));
  const pool = table('jobs').filter((job) => {
    if (['cancelled', 'completed', 'invoiced'].includes(job.status)) return false;
    if (requestedIds.length) return requestedIds.includes(job.id);
    return !job.scheduledStart;
  });

  const stops = pool.map(jobAsStop);
  const placeable = stops.filter((stop) => stop.location);

  const technicianIds = list(body.technicianIds, 'technicianIds', (id) => str(id, 'technicianIds[]'));
  const crew = activeTechs()
    .filter((tech) => !technicianIds.length || technicianIds.includes(tech.id))
    .map((tech) => technicianForDispatch(tech, date));

  if (!crew.length) throw badRequest('No active technicians available for that day.');

  const result = dispatchDay({
    jobs: placeable,
    technicians: crew,
    dayStartMinutes: clockToMinutes(config.business.dayStart),
    dayEndMinutes: clockToMinutes(config.business.dayEnd),
  });

  for (const stop of stops.filter((item) => !item.location)) {
    result.unassigned.push({ jobId: stop.id, reason: 'Service location has no map coordinates' });
  }

  if (apply) {
    for (const plan of result.plans) {
      for (const stop of plan.stops) {
        // Only write jobs this run actually placed; pre-existing stops keep their times.
        if (!result.assignments.some((assignment) => assignment.jobId === stop.id)) continue;
        const start = new Date(`${date}T00:00:00`);
        start.setMinutes(stop.arrivalMinutes);
        update('jobs', stop.id, {
          assignedTo: [plan.technicianId],
          scheduledStart: start.toISOString(),
          status: 'scheduled',
          routeSequence: stop.sequence,
        });
      }
    }
    logActivity('dispatch.auto', `Auto-dispatched ${result.assignments.length} work order(s) for ${date}`, {});
  }

  const jobById = new Map(table('jobs').map((job) => [job.id, job]));
  return {
    date,
    applied: apply,
    summary: result.summary,
    assignments: result.assignments.map((assignment) => ({
      ...assignment,
      number: jobById.get(assignment.jobId)?.number,
      title: jobById.get(assignment.jobId)?.title,
    })),
    unassigned: result.unassigned.map((item) => ({
      ...item,
      number: jobById.get(item.jobId)?.number,
      title: jobById.get(item.jobId)?.title,
    })),
    plans: result.plans.map((plan) => ({
      ...plan,
      stops: plan.stops.map((stop) => ({ ...stop, arrival: minutesToClock(stop.arrivalMinutes) })),
    })),
  };
});
