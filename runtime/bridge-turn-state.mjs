const MAX_AGE_MS = 30_000;
const ROLES = ['po', 'pm', 'plan', 'design', 'dev'];

export const turnStateCommand = `for role in ${ROLES.join(' ')}; do printf '%s\\t' "$role"; cat "$HOME/roles/metrics/turn-state-$role.json" 2>/dev/null; printf '\\n'; done`;

function isTurn(turn) {
 return typeof turn?.channel === 'string' && /^[A-Z0-9]+$/.test(turn.channel) &&
  typeof turn.thread === 'string' && /^\d+\.\d+$/.test(turn.thread) &&
  typeof turn.mention === 'string' && !!turn.mention && Number.isFinite(turn.receivedAt);
}

export function parseTurnStates(stdout, nowMs) {
 const states = new Map();
 const seen = new Set();
 for (const line of stdout.split('\n')) {
  const separator = line.indexOf('\t');
  const role = line.slice(0, separator);
  if (separator < 0 || !ROLES.includes(role)) continue;
  if (seen.has(role)) { states.delete(role); continue; }
  seen.add(role);
  let row;
  try { row = JSON.parse(line.slice(separator + 1)); } catch { continue; }
  if (row?.role !== role) continue;
  const age = nowMs - row.updatedAt;
  if (row.version !== 1 || !Number.isFinite(row.updatedAt) || !(age >= 0 && age < MAX_AGE_MS) ||
      !Array.isArray(row.pending) || !row.pending.every(isTurn)) continue;
  if (row.active === null) states.set(row.role, null);
  else if (isTurn(row.active) && Number.isFinite(row.active.startedAt)) {
   states.set(row.role, `${row.active.channel}/${row.active.thread}`);
  }
 }
 return states;
}

export function canCheckHandoff(states, key) {
 // An unknown role may be running this thread, even if the candidate's role is idle.
 return ROLES.every(role => states.has(role) && states.get(role) !== key);
}
