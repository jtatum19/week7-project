import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.FIELDPULSE_DATA_DIR || join(here, '..', 'data');
const DB_FILE = join(DATA_DIR, 'db.json');

export const COLLECTIONS = [
  'users',
  'customers',
  'properties',
  'assets',
  'priceBook',
  'estimates',
  'jobs',
  'invoices',
  'agreements',
  'campaigns',
  'emails',
  'automations',
  'activity',
  'sessions',
];

const emptyDb = () => ({
  ...Object.fromEntries(COLLECTIONS.map((name) => [name, []])),
  settings: null,
});

let state = emptyDb();
let loaded = false;
let writeTimer = null;
let dirty = false;

function ensureDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
}

export function load() {
  ensureDir();
  if (existsSync(DB_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(DB_FILE, 'utf8'));
      state = { ...emptyDb(), ...parsed };
      // A collection added in a later version won't exist in an older file.
      for (const name of COLLECTIONS) if (!Array.isArray(state[name])) state[name] = [];
    } catch (err) {
      throw new Error(`Could not parse ${DB_FILE}: ${err.message}`);
    }
  }
  loaded = true;
  return state;
}

export function db() {
  if (!loaded) load();
  return state;
}

/**
 * Write to a temp file and rename. rename() is atomic on POSIX, so a crash
 * mid-write leaves the previous database intact rather than a truncated file.
 */
export function flush() {
  if (!loaded) return;
  ensureDir();
  const tmp = `${DB_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, DB_FILE);
  dirty = false;
}

/**
 * Writes are coalesced: a burst of mutations inside one request produces a
 * single disk write shortly after, instead of re-serializing the whole database
 * on every field change.
 */
export function save() {
  dirty = true;
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    if (dirty) flush();
  }, 40);
  if (typeof writeTimer.unref === 'function') writeTimer.unref();
}

export function replaceAll(next) {
  state = { ...emptyDb(), ...next };
  loaded = true;
  flush();
  return state;
}

export const table = (name) => {
  const rows = db()[name];
  if (!Array.isArray(rows)) throw new Error(`Unknown collection: ${name}`);
  return rows;
};

export const find = (name, id) => table(name).find((row) => row.id === id) || null;

export const where = (name, predicate) => table(name).filter(predicate);

export function insert(name, row) {
  table(name).push(row);
  save();
  return row;
}

export function update(name, id, patch) {
  const row = find(name, id);
  if (!row) return null;
  // id is never patchable — a client sending one would silently orphan children.
  const { id: _ignored, ...rest } = patch;
  Object.assign(row, rest, { updatedAt: new Date().toISOString() });
  save();
  return row;
}

export function remove(name, id) {
  const rows = table(name);
  const index = rows.findIndex((row) => row.id === id);
  if (index === -1) return false;
  rows.splice(index, 1);
  save();
  return true;
}

// Flush pending writes on shutdown so an in-flight change is never lost.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (dirty) flush();
    process.exit(0);
  });
}
process.on('exit', () => {
  if (dirty) flush();
});
