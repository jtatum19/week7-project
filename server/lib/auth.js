import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { db, save, table } from '../db.js';
import { token, uid } from './id.js';
import { unauthorized, forbidden } from './http.js';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours — one long shift.

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const [scheme, salt, expected] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !expected) return false;
  const actual = scryptSync(password, salt, 64).toString('hex');
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expected, 'hex');
  // Constant-time compare so response timing can't be used to guess the hash.
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createSession(userId) {
  const session = {
    id: uid(),
    token: token(),
    userId,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
  };
  table('sessions').push(session);
  save();
  return session;
}

export function destroySession(sessionToken) {
  const sessions = table('sessions');
  const index = sessions.findIndex((session) => session.token === sessionToken);
  if (index === -1) return false;
  sessions.splice(index, 1);
  save();
  return true;
}

function purgeExpired() {
  const sessions = table('sessions');
  const now = Date.now();
  for (let i = sessions.length - 1; i >= 0; i -= 1) {
    if (new Date(sessions[i].expiresAt).getTime() <= now) sessions.splice(i, 1);
  }
}

export function bearerToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)tr_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function currentUser(req) {
  const value = bearerToken(req);
  if (!value) return null;
  purgeExpired();
  const session = table('sessions').find((item) => item.token === value);
  if (!session) return null;
  const user = db().users.find((item) => item.id === session.userId);
  if (!user || user.active === false) return null;
  return user;
}

export function requireUser(req) {
  const user = currentUser(req);
  if (!user) throw unauthorized();
  return user;
}

/**
 * Roles are cumulative: admin > dispatcher > tech. A technician can work their
 * own jobs but must not be able to void invoices or blast the customer list.
 */
const RANK = { tech: 1, dispatcher: 2, admin: 3 };

export function requireRole(req, minimum) {
  const user = requireUser(req);
  if ((RANK[user.role] || 0) < (RANK[minimum] || 0)) {
    throw forbidden(`This action requires the ${minimum} role or higher`);
  }
  return user;
}

/** Strip the password hash before any user object crosses the wire. */
export const publicUser = (user) => {
  if (!user) return null;
  const { passwordHash, ...rest } = user;
  return rest;
};
