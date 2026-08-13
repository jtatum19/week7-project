import { simulateRoute, optimizeRoute } from './routing.js';

/**
 * Auto-dispatch: assign a pool of unscheduled jobs across technicians for one day.
 *
 * This is a vehicle-routing problem with skills and capacity. We use greedy
 * cheapest-insertion, which is the workhorse heuristic for this shape of problem:
 * take jobs in urgency order and drop each one into the technician-and-position
 * whose route grows the least. Each tech's route is then re-optimized at the end,
 * so a merely acceptable insertion order still yields a tidy final route.
 *
 * Every rejection carries a reason. A dispatcher who is told "3 jobs unassigned"
 * with no explanation cannot act on it.
 */

const PRIORITY_RANK = { emergency: 0, high: 1, normal: 2, low: 3 };

const hasSkills = (tech, required = []) =>
  required.every((skill) => (tech.skills || []).includes(skill));

export function dispatchDay(options) {
  const {
    jobs = [],
    technicians = [],
    dayStartMinutes = 8 * 60,
    dayEndMinutes = 17 * 60,
    maxOvertimeMinutes = 60,
  } = options;

  const routes = new Map(
    technicians.map((tech) => [
      tech.id,
      {
        technician: tech,
        stops: [...(tech.existingStops || [])],
        start: tech.startLocation || tech.homeLocation,
        end: tech.endLocation || null,
        departAtMinutes: tech.startMinutes ?? dayStartMinutes,
        endMinutes: tech.endMinutes ?? dayEndMinutes,
      },
    ]),
  );

  const queue = [...jobs].sort((a, b) => {
    const rank = (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2);
    if (rank !== 0) return rank;
    // Tighter promised windows first — they have the least slack to absorb delay.
    const aWindow = a.windowEnd ? new Date(a.windowEnd).getTime() : Infinity;
    const bWindow = b.windowEnd ? new Date(b.windowEnd).getTime() : Infinity;
    return aWindow - bWindow;
  });

  const assignments = [];
  const unassigned = [];

  for (const job of queue) {
    let best = null;
    const rejections = [];

    for (const route of routes.values()) {
      const tech = route.technician;

      if (!hasSkills(tech, job.skillsRequired)) {
        const missing = (job.skillsRequired || []).filter((s) => !(tech.skills || []).includes(s));
        rejections.push(`${tech.name}: missing ${missing.join(', ')}`);
        continue;
      }
      if (!route.start) {
        rejections.push(`${tech.name}: no start location on file`);
        continue;
      }

      const context = {
        start: route.start,
        end: route.end,
        departAtMinutes: route.departAtMinutes,
      };
      const current = simulateRoute(route.stops, context);

      // Try every insertion position; keep the cheapest that still fits the day.
      for (let position = 0; position <= route.stops.length; position += 1) {
        const candidate = [...route.stops];
        candidate.splice(position, 0, job);
        const result = simulateRoute(candidate, context);

        const overtime = Math.max(0, result.totals.finishMinutes - route.endMinutes);
        if (overtime > maxOvertimeMinutes) {
          if (position === route.stops.length) {
            rejections.push(`${tech.name}: day is full (would finish ${Math.round(overtime)}m late)`);
          }
          continue;
        }

        const delta = result.cost - current.cost + overtime * 2;
        if (!best || delta < best.delta) {
          best = { route, position, delta, overtime, result };
        }
      }
    }

    if (!best) {
      unassigned.push({
        jobId: job.id,
        reason: rejections.length ? rejections.join('; ') : 'No technician available',
      });
      continue;
    }

    best.route.stops.splice(best.position, 0, job);
    assignments.push({
      jobId: job.id,
      technicianId: best.route.technician.id,
      technicianName: best.route.technician.name,
      addedMinutes: Math.round(best.delta),
    });
  }

  // Re-optimize each touched route now that its full stop list is known.
  const plans = [];
  for (const route of routes.values()) {
    const optimized = optimizeRoute({
      start: route.start,
      end: route.end,
      stops: route.stops,
      departAtMinutes: route.departAtMinutes,
    });
    plans.push({
      technicianId: route.technician.id,
      technicianName: route.technician.name,
      ...optimized,
    });
  }

  return {
    assignments,
    unassigned,
    plans,
    summary: {
      assigned: assignments.length,
      unassigned: unassigned.length,
      totalDriveMinutes: plans.reduce((total, plan) => total + plan.totals.driveMinutes, 0),
      totalDriveMiles: Math.round(plans.reduce((total, plan) => total + plan.totals.driveMiles, 0) * 10) / 10,
    },
  };
}

/**
 * Ranks technicians for a single job — powers the "suggest a tech" control on
 * the dispatch board, where a human still makes the final call.
 */
export function suggestTechnicians(job, technicians, options = {}) {
  const { dayStartMinutes = 8 * 60 } = options;
  return technicians
    .map((tech) => {
      const eligible = hasSkills(tech, job.skillsRequired);
      const start = tech.startLocation || tech.homeLocation;
      const context = { start, end: tech.endLocation || null, departAtMinutes: tech.startMinutes ?? dayStartMinutes };
      if (!start) return { technicianId: tech.id, name: tech.name, eligible: false, reason: 'No start location' };

      const current = simulateRoute(tech.existingStops || [], context);
      let bestDelta = Infinity;
      const stops = tech.existingStops || [];
      for (let position = 0; position <= stops.length; position += 1) {
        const candidate = [...stops];
        candidate.splice(position, 0, job);
        const result = simulateRoute(candidate, context);
        bestDelta = Math.min(bestDelta, result.cost - current.cost);
      }
      return {
        technicianId: tech.id,
        name: tech.name,
        eligible,
        addedMinutes: Math.round(bestDelta),
        currentStops: stops.length,
        reason: eligible ? null : `Missing ${(job.skillsRequired || []).filter((s) => !(tech.skills || []).includes(s)).join(', ')}`,
      };
    })
    .sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      return (a.addedMinutes ?? Infinity) - (b.addedMinutes ?? Infinity);
    });
}
