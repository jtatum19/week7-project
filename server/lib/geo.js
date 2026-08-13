const EARTH_RADIUS_MILES = 3958.8;
const toRad = (deg) => (deg * Math.PI) / 180;

/** Great-circle distance in miles. */
export function haversine(a, b) {
  if (!a || !b) return 0;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Straight-line distance understates real driving. A circuity factor of ~1.28 is
 * the commonly used approximation for US metro street grids, which keeps ETAs
 * honest without needing a routing API.
 */
export const CIRCUITY_FACTOR = 1.28;

export const drivingMiles = (a, b) => haversine(a, b) * CIRCUITY_FACTOR;

/**
 * Drive time in minutes. Average speed is lower for short hops (surface streets,
 * lights) and higher for long ones (highway), which matters a lot when a route
 * mixes a 2-mile hop with a 30-mile run out to a rural call.
 */
export function driveMinutes(a, b) {
  const miles = drivingMiles(a, b);
  if (miles === 0) return 0;
  const mph = miles < 3 ? 22 : miles < 10 ? 32 : miles < 25 ? 45 : 55;
  return Math.round((miles / mph) * 60);
}

export function totalRouteMiles(points) {
  let miles = 0;
  for (let i = 1; i < points.length; i += 1) miles += drivingMiles(points[i - 1], points[i]);
  return miles;
}

export function centroid(points) {
  const valid = points.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (!valid.length) return null;
  return {
    lat: valid.reduce((t, p) => t + p.lat, 0) / valid.length,
    lng: valid.reduce((t, p) => t + p.lng, 0) / valid.length,
  };
}

/** Bounding box with padding, used by the map view to frame a set of stops. */
export function bounds(points, pad = 0.01) {
  const valid = points.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (!valid.length) return null;
  const lats = valid.map((p) => p.lat);
  const lngs = valid.map((p) => p.lng);
  return {
    minLat: Math.min(...lats) - pad,
    maxLat: Math.max(...lats) + pad,
    minLng: Math.min(...lngs) - pad,
    maxLng: Math.max(...lngs) + pad,
  };
}
