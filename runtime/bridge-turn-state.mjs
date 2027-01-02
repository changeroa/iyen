import {ROLES} from './roles.mjs';

const MAX_AGE_MS = 30_000;

export const turnStateCommand = `for role in ${ROLES.join(' ')}; do printf '%s\\t' "$role"; cat "$HOME/roles/metrics/turn-state-$role.json" 2>/dev/null; printf '\\n'; done`;

function isTurn(turn) {
 return typeof turn?.channel === 'string' && /^[A-Z0-9]+$/.test(turn.channel) &&
  typeof turn.thread === 'string' && /^\d+\.\d+$/.test(turn.thread) &&
  typeof turn.mention === 'string' && !!turn.mention && Number.isFinite(turn.receivedAt);
}

// role -> its turn-state row; a missing, invalid or old row leaves the role out (unknown).
function freshRows(stdout, nowMs) {
 const rows = new Map();
 const seen = new Set();
 for (const line of stdout.split('\n')) {
  const separator = line.indexOf('\t');
  const role = line.slice(0, separator);
  if (separator < 0 || !ROLES.includes(role)) continue;
  if (seen.has(role)) { rows.delete(role); continue; }
  seen.add(role);
  let row;
  try { row = JSON.parse(line.slice(separator + 1)); } catch { continue; }
  if (row?.role !== role) continue;
  const age = nowMs - row.updatedAt;
  if (row.version !== 1 || !Number.isFinite(row.updatedAt) || !(age >= 0 && age < MAX_AGE_MS) ||
      !Array.isArray(row.pending) || !row.pending.every(isTurn)) continue;
  if (row.active === null || (isTurn(row.active) && Number.isFinite(row.active.startedAt))) rows.set(role, row);
 }
 return rows;
}

const keyOf = turn => `${turn.channel}/${turn.thread}`;

// role -> the threads it is at work on: the running turn, and what a standing window holds or a worker is doing for it
// (`working`, IYEN-259 11-1). A mention that only waits for its turn does not count here.
export function parseTurnStates(stdout, nowMs) {
 return new Map([...freshRows(stdout, nowMs)].map(([role, {active, pending}]) =>
  [role, new Set([active, ...pending.filter(turn => turn.working)].filter(Boolean).map(keyOf))]));
}

// 'busy': a turn runs or waits in this thread. 'idle': every role reports that none does. Otherwise 'unknown'.
export function threadStatus(stdout, key, nowMs) {
 const rows = freshRows(stdout, nowMs);
 for (const {active, pending} of rows.values()) if ([active, ...pending].some(turn => turn && keyOf(turn) === key)) return 'busy';
 return ROLES.every(role => rows.has(role)) ? 'idle' : 'unknown';
}

export function canCheckHandoff(states, key) {
 // An unknown role may be running this thread, even if the candidate's role is idle.
 return ROLES.every(role => states.has(role) && !states.get(role).has(key));
}
