import { driveMinutes, drivingMiles } from './geo.js';

/**
 * Route optimization for a single technician's day.
 *
 * This is a Travelling Salesman Problem with time windows. Exact solutions are
 * intractable past a handful of stops, so we use the standard heuristic pair:
 *
 *   1. Nearest-neighbour construction for a decent starting tour.
 *   2. 2-opt local search, which repeatedly reverses a segment whenever doing
 *      so lowers the objective. 2-opt is what removes the crossing paths that
 *      make a nearest-neighbour route look obviously wrong on a map.
 *
 * The objective is deliberately not "shortest distance". A route that saves six
 * minutes of driving but misses a promised arrival window is a worse route, so
 * lateness is penalised heavily and priority jobs are pulled earlier.
 */

const LATE_PENALTY = 4; // each late minute costs as much as 4 driving minutes
const PRIORITY_WEIGHT = { emergency: 30, high: 12, normal: 0, low: -6 };

const minutesOf = (value, fallback = null) => {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'number') return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.getHours() * 60 + date.getMinutes();
};

/**
 * Walks a candidate stop order and produces the real timeline: when the tech
 * arrives, whether they have to wait for a window to open, and how late they are.
 */
export function simulateRoute(order, context) {
  const { start, end = null, departAtMinutes = 8 * 60 } = context;
  const legs = [];
  const stops = [];

  let clock = departAtMinutes;
  let position = start;
  let driveTotal = 0;
  let milesTotal = 0;
  let lateTotal = 0;
  let waitTotal = 0;
  let priorityPenalty = 0;

  order.forEach((stop, index) => {
    const minutes = driveMinutes(position, stop.location);
    const miles = drivingMiles(position, stop.location);
    legs.push({
      fromId: index === 0 ? 'start' : order[index - 1].id,
      toId: stop.id,
      minutes,
      miles: Math.round(miles * 10) / 10,
    });

    driveTotal += minutes;
    milesTotal += miles;
    let arrival = clock + minutes;

    const windowStart = minutesOf(stop.windowStart);
    const windowEnd = minutesOf(stop.windowEnd);

    let wait = 0;
    if (windowStart !== null && arrival < windowStart) {
      wait = windowStart - arrival;
      arrival = windowStart;
      waitTotal += wait;
    }

    const late = windowEnd !== null ? Math.max(0, arrival - windowEnd) : 0;
    lateTotal += late;

    // Making an urgent customer wait is itself a cost, and it scales with how
    // long they wait — not with their position in the list. Weighting by index
    // lets a zero-detour stop leapfrog an emergency, which is the wrong call.
    priorityPenalty += ((PRIORITY_WEIGHT[stop.priority] || 0) * (arrival - departAtMinutes)) / 60;

    const duration = Number(stop.durationMinutes) || 60;
    const departure = arrival + duration;

    stops.push({
      ...stop,
      sequence: index + 1,
      driveMinutes: minutes,
      driveMiles: Math.round(miles * 10) / 10,
      arrivalMinutes: arrival,
      departureMinutes: departure,
      waitMinutes: wait,
      lateMinutes: late,
    });

    clock = departure;
    position = stop.location;
  });

  if (end) {
    const minutes = driveMinutes(position, end);
    const miles = drivingMiles(position, end);
    legs.push({ fromId: order.length ? order[order.length - 1].id : 'start', toId: 'end', minutes, miles: Math.round(miles * 10) / 10 });
    driveTotal += minutes;
    milesTotal += miles;
    clock += minutes;
  }

  const workMinutes = stops.reduce((total, stop) => total + (Number(stop.durationMinutes) || 60), 0);

  return {
    stops,
    legs,
    cost: driveTotal + lateTotal * LATE_PENALTY + priorityPenalty,
    totals: {
      driveMinutes: Math.round(driveTotal),
      driveMiles: Math.round(milesTotal * 10) / 10,
      workMinutes,
      waitMinutes: waitTotal,
      lateMinutes: lateTotal,
      startMinutes: departAtMinutes,
      finishMinutes: Math.round(clock),
      stopCount: stops.length,
    },
  };
}

function nearestNeighbour(stops, start) {
  const remaining = [...stops];
  const order = [];
  let position = start;
  while (remaining.length) {
    let bestIndex = 0;
    let bestScore = Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const stop = remaining[i];
      // Priority acts as a discount on effective distance, so an emergency call
      // two miles further out still gets picked up first.
      const score = driveMinutes(position, stop.location) - (PRIORITY_WEIGHT[stop.priority] || 0);
      if (score < bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    const [next] = remaining.splice(bestIndex, 1);
    order.push(next);
    position = next.location;
  }
  return order;
}

/**
 * @param {Object} options
 * @param {{lat:number,lng:number}} options.start  where the tech begins (home/shop)
 * @param {{lat:number,lng:number}} [options.end]  where they must end up
 * @param {Array} options.stops                    [{id, location, durationMinutes, windowStart, windowEnd, priority}]
 * @param {number} [options.departAtMinutes]       minutes past midnight
 * @param {number} [options.maxIterations]
 */
export function optimizeRoute(options) {
  const { stops = [], maxIterations = 60 } = options;
  const context = {
    start: options.start,
    end: options.end || null,
    departAtMinutes: options.departAtMinutes ?? 8 * 60,
  };

  if (!stops.length) {
    const empty = simulateRoute([], context);
    return { ...empty, iterations: 0, unoptimized: empty.totals, savedMinutes: 0, savedMiles: 0, improvementPercent: 0 };
  }
  if (!context.start) throw new Error('optimizeRoute requires a start location');

  const original = simulateRoute(stops, context);

  let best = nearestNeighbour(stops, context.start);
  let bestResult = simulateRoute(best, context);
  let iterations = 0;

  // 2-opt: reverse every candidate segment, keep any reversal that improves the
  // objective, and repeat until a full pass yields no improvement.
  let improved = true;
  while (improved && iterations < maxIterations) {
    improved = false;
    iterations += 1;
    for (let i = 0; i < best.length - 1; i += 1) {
      for (let k = i + 1; k < best.length; k += 1) {
        const candidate = [
          ...best.slice(0, i),
          ...best.slice(i, k + 1).reverse(),
          ...best.slice(k + 1),
        ];
        const result = simulateRoute(candidate, context);
        if (result.cost < bestResult.cost - 0.001) {
          best = candidate;
          bestResult = result;
          improved = true;
        }
      }
    }
  }

  const before = original.totals.driveMinutes;
  const after = bestResult.totals.driveMinutes;
  return {
    ...bestResult,
    iterations,
    unoptimized: original.totals,
    savedMinutes: Math.max(0, before - after),
    savedMiles: Math.round(Math.max(0, original.totals.driveMiles - bestResult.totals.driveMiles) * 10) / 10,
    improvementPercent: before > 0 ? Math.round(((before - after) / before) * 1000) / 10 : 0,
  };
}

/** 512 → "08:32". Minutes past midnight to a wall-clock label. */
export function minutesToClock(minutes) {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60) % 24;
  return `${String(hours).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export const clockToMinutes = (clock) => {
  const [hours, minutes] = String(clock || '0:00').split(':').map(Number);
  return (hours || 0) * 60 + (minutes || 0);
};
