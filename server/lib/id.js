import { randomUUID, randomBytes } from 'node:crypto';

export const uid = () => randomUUID();

export const token = (bytes = 32) => randomBytes(bytes).toString('hex');

/**
 * Sequential, human-facing document numbers (EST-1042, INV-2051, WO-3311).
 * `existing` is the list of numbers already issued so we never collide after
 * a record is deleted or the seed is regenerated.
 */
export function nextNumber(prefix, existing, start = 1000) {
  let max = start - 1;
  for (const value of existing) {
    if (typeof value !== 'string') continue;
    const match = value.match(/(\d+)\s*$/);
    if (!match) continue;
    max = Math.max(max, Number(match[1]));
  }
  return `${prefix}-${max + 1}`;
}
