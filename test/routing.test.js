import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { optimizeRoute, simulateRoute, minutesToClock, clockToMinutes } from '../server/lib/routing.js';
import { haversine, drivingMiles, driveMinutes, centroid } from '../server/lib/geo.js';
import { dispatchDay, suggestTechnicians } from '../server/lib/dispatch.js';

const SHOP = { lat: 30.3186, lng: -97.7395 };

const stop = (id, lat, lng, overrides = {}) => ({
  id,
  location: { lat, lng },
  durationMinutes: 60,
  priority: 'normal',
  ...overrides,
});

describe('geo', () => {
  test('haversine returns roughly the known Austin–Dallas distance', () => {
    const miles = haversine({ lat: 30.2672, lng: -97.7431 }, { lat: 32.7767, lng: -96.797 });
    assert.ok(miles > 175 && miles < 195, `expected ~182 miles, got ${miles}`);
  });

  test('distance to itself is zero', () => {
    assert.equal(haversine(SHOP, SHOP), 0);
  });

  test('driving distance exceeds straight-line distance', () => {
    const a = { lat: 30.26, lng: -97.74 };
    const b = { lat: 30.45, lng: -97.62 };
    assert.ok(drivingMiles(a, b) > haversine(a, b), 'road circuity must inflate the straight line');
  });

  test('long trips assume a higher average speed than short hops', () => {
    const shortHop = driveMinutes({ lat: 30.26, lng: -97.74 }, { lat: 30.28, lng: -97.75 });
    const longHaul = driveMinutes({ lat: 30.26, lng: -97.74 }, { lat: 30.9, lng: -97.74 });
    const shortMph = drivingMiles({ lat: 30.26, lng: -97.74 }, { lat: 30.28, lng: -97.75 }) / (shortHop / 60);
    const longMph = drivingMiles({ lat: 30.26, lng: -97.74 }, { lat: 30.9, lng: -97.74 }) / (longHaul / 60);
    assert.ok(longMph > shortMph, 'highway miles should be faster than surface-street miles');
  });

  test('centroid ignores points without coordinates', () => {
    const middle = centroid([{ lat: 0, lng: 0 }, { lat: 2, lng: 2 }, null, { lat: undefined }]);
    assert.deepEqual(middle, { lat: 1, lng: 1 });
  });
});

describe('optimizeRoute', () => {
  test('untangles a deliberately bad ordering', () => {
    // Four stops on a line, handed over in a zig-zag order. Any sensible
    // optimizer must walk them in order rather than bouncing back and forth.
    const stops = [
      stop('a', 30.20, -97.74),
      stop('c', 30.40, -97.74),
      stop('b', 30.30, -97.74),
      stop('d', 30.50, -97.74),
    ];
    const result = optimizeRoute({ start: { lat: 30.15, lng: -97.74 }, stops });

    assert.equal(result.stops.length, 4);
    assert.deepEqual(result.stops.map((item) => item.id), ['a', 'b', 'c', 'd']);
    assert.ok(result.savedMinutes > 0, 'a zig-zag route must be improvable');
    assert.ok(result.totals.driveMinutes <= result.unoptimized.driveMinutes);
  });

  test('never returns a worse route than the one it was given', () => {
    const stops = [
      stop('1', 30.51, -97.68),
      stop('2', 30.25, -97.75),
      stop('3', 30.38, -97.70),
      stop('4', 30.19, -97.89),
      stop('5', 30.44, -97.62),
    ];
    const result = optimizeRoute({ start: SHOP, end: SHOP, stops });
    assert.ok(result.totals.driveMinutes <= result.unoptimized.driveMinutes);
    assert.ok(result.improvementPercent >= 0);
  });

  test('visits every stop exactly once', () => {
    const stops = Array.from({ length: 8 }, (_, index) =>
      stop(`s${index}`, 30.2 + index * 0.03, -97.9 + index * 0.04),
    );
    const result = optimizeRoute({ start: SHOP, stops });
    assert.deepEqual(
      result.stops.map((item) => item.id).sort(),
      stops.map((item) => item.id).sort(),
    );
  });

  test('handles an empty day without throwing', () => {
    const result = optimizeRoute({ start: SHOP, stops: [] });
    assert.equal(result.stops.length, 0);
    assert.equal(result.savedMinutes, 0);
    assert.equal(result.totals.driveMinutes, 0);
  });

  test('a single stop is already optimal', () => {
    const result = optimizeRoute({ start: SHOP, stops: [stop('only', 30.4, -97.7)] });
    assert.equal(result.stops.length, 1);
    assert.equal(result.savedMinutes, 0);
  });

  test('returning to the shop adds the trip home to the totals', () => {
    const stops = [stop('far', 30.55, -97.60)];
    const oneWay = optimizeRoute({ start: SHOP, stops });
    const roundTrip = optimizeRoute({ start: SHOP, end: SHOP, stops });
    assert.ok(roundTrip.totals.driveMinutes > oneWay.totals.driveMinutes);
  });

  test('pulls an emergency call earlier even when it is further away', () => {
    const stops = [
      stop('near', 30.32, -97.74),
      stop('emergency', 30.52, -97.62, { priority: 'emergency' }),
    ];
    const result = optimizeRoute({ start: SHOP, stops });
    assert.equal(result.stops[0].id, 'emergency', 'urgency must outrank proximity');
  });
});

describe('simulateRoute', () => {
  test('builds a timeline of arrivals and departures', () => {
    const result = simulateRoute([stop('a', 30.35, -97.72, { durationMinutes: 90 })], {
      start: SHOP,
      departAtMinutes: 8 * 60,
    });
    const [first] = result.stops;
    assert.ok(first.arrivalMinutes > 480, 'arrival must be after departure');
    assert.equal(first.departureMinutes, first.arrivalMinutes + 90);
  });

  test('waits for a promised window rather than arriving early', () => {
    const result = simulateRoute(
      [stop('a', 30.32, -97.74, { windowStart: 10 * 60, windowEnd: 12 * 60 })],
      { start: SHOP, departAtMinutes: 8 * 60 },
    );
    assert.equal(result.stops[0].arrivalMinutes, 600, 'must not arrive before the window opens');
    assert.ok(result.stops[0].waitMinutes > 0);
    assert.equal(result.stops[0].lateMinutes, 0);
  });

  test('flags a missed arrival window', () => {
    // A stop 20+ miles out cannot be reached by the time this window closes.
    const result = simulateRoute(
      [stop('a', 30.62, -97.55, { windowEnd: 8 * 60 + 10 })],
      { start: SHOP, departAtMinutes: 8 * 60 },
    );
    assert.ok(result.stops[0].lateMinutes > 0, 'arriving after the window closes is late');
  });

  test('lateness costs more than distance in the objective', () => {
    const onTime = simulateRoute([stop('a', 30.32, -97.74)], { start: SHOP, departAtMinutes: 480 });
    const late = simulateRoute([stop('a', 30.32, -97.74, { windowEnd: 400 })], { start: SHOP, departAtMinutes: 480 });
    assert.ok(late.cost > onTime.cost, 'a route that misses a window must score worse');
  });
});

describe('clock helpers', () => {
  test('converts minutes to a wall clock and back', () => {
    assert.equal(minutesToClock(512), '08:32');
    assert.equal(minutesToClock(0), '00:00');
    assert.equal(clockToMinutes('17:30'), 1050);
    assert.equal(clockToMinutes(minutesToClock(725)), 725);
  });
});

describe('dispatchDay', () => {
  const tech = (id, skills, overrides = {}) => ({
    id,
    name: `Tech ${id}`,
    skills,
    homeLocation: SHOP,
    startLocation: SHOP,
    existingStops: [],
    ...overrides,
  });

  test('assigns work to a technician with the required skills', () => {
    const result = dispatchDay({
      jobs: [stop('j1', 30.35, -97.72, { skillsRequired: ['plumbing'] })],
      technicians: [tech('plumber', ['plumbing']), tech('hvac', ['hvac-service'])],
    });
    assert.equal(result.assignments.length, 1);
    assert.equal(result.assignments[0].technicianId, 'plumber');
  });

  test('refuses to assign work nobody is qualified for, and says why', () => {
    const result = dispatchDay({
      jobs: [stop('j1', 30.35, -97.72, { skillsRequired: ['gas-line'] })],
      technicians: [tech('hvac', ['hvac-service'])],
    });
    assert.equal(result.assignments.length, 0);
    assert.equal(result.unassigned.length, 1);
    assert.match(result.unassigned[0].reason, /gas-line/, 'the reason must name the missing skill');
  });

  test('prefers the technician whose day grows least', () => {
    const near = tech('near', ['hvac-service'], { startLocation: { lat: 30.35, lng: -97.72 } });
    const far = tech('far', ['hvac-service'], { startLocation: { lat: 30.90, lng: -97.10 } });
    const result = dispatchDay({
      jobs: [stop('j1', 30.36, -97.73, { skillsRequired: ['hvac-service'] })],
      technicians: [far, near],
    });
    assert.equal(result.assignments[0].technicianId, 'near');
  });

  test('stops loading a technician once the day is full', () => {
    // Eight four-hour jobs cannot fit in one nine-hour day.
    const jobs = Array.from({ length: 8 }, (_, index) =>
      stop(`j${index}`, 30.3 + index * 0.01, -97.7, { durationMinutes: 240, skillsRequired: [] }),
    );
    const result = dispatchDay({
      jobs,
      technicians: [tech('solo', [])],
      dayStartMinutes: 8 * 60,
      dayEndMinutes: 17 * 60,
    });
    assert.ok(result.assignments.length < jobs.length, 'a nine-hour day cannot absorb 32 hours of work');
    assert.ok(result.unassigned.length > 0);
    assert.match(result.unassigned[0].reason, /full|skill/i);
  });

  test('places emergencies before low-priority work', () => {
    const result = dispatchDay({
      jobs: [
        stop('low', 30.31, -97.74, { priority: 'low', durationMinutes: 300 }),
        stop('urgent', 30.33, -97.74, { priority: 'emergency', durationMinutes: 300 }),
      ],
      technicians: [tech('solo', [])],
      dayEndMinutes: 17 * 60,
    });
    assert.equal(result.assignments[0].jobId, 'urgent', 'the emergency is placed first');
  });

  test('returns a route plan per technician', () => {
    const result = dispatchDay({
      jobs: [stop('a', 30.3, -97.7), stop('b', 30.4, -97.8)],
      technicians: [tech('one', [])],
    });
    assert.equal(result.plans.length, 1);
    assert.equal(result.plans[0].technicianId, 'one');
    assert.ok(result.summary.totalDriveMiles >= 0);
  });
});

describe('suggestTechnicians', () => {
  test('ranks eligible technicians ahead of ineligible ones', () => {
    const suggestions = suggestTechnicians(
      { id: 'job', location: { lat: 30.3, lng: -97.7 }, durationMinutes: 60, skillsRequired: ['plumbing'] },
      [
        { id: 'no-skill', name: 'A', skills: [], homeLocation: SHOP, existingStops: [] },
        { id: 'plumber', name: 'B', skills: ['plumbing'], homeLocation: SHOP, existingStops: [] },
      ],
    );
    assert.equal(suggestions[0].technicianId, 'plumber');
    assert.equal(suggestions[0].eligible, true);
    assert.equal(suggestions[1].eligible, false);
    assert.match(suggestions[1].reason, /plumbing/);
  });
});
