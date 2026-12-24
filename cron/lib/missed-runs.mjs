// Rounds a scheduled job missed because no model was reachable: one file per round, so concurrent jobs
// never overwrite each other. Status: missed -> attempted -> done | failed. Only "missed" is ever replayed.
//   node missed-runs.mjs record <state-dir> <job> <YYYYMMDDTHHMMSS> <reason> [slots]
//   node missed-runs.mjs status <state-dir> <job> <round> [new-status]
import {mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const dir = state => join(state, 'missed');
const file = (state, job, round) => join(dir(state), `${job}@${round}.json`);
function write(state, entry) {
  mkdirSync(dir(state), {recursive: true});
  const path = file(state, entry.job, entry.round);
  writeFileSync(`${path}.tmp`, JSON.stringify(entry, null, 1) + '\n');
  renameSync(`${path}.tmp`, path);
}

/** The round a run started at `ts` covers: its slot (the job starts up to 15 minutes early), else the start time. */
export function roundOf(ts, slots = '') {
  const date = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
  const minutes = hhmm => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const start = `${ts.slice(9, 11)}:${ts.slice(11, 13)}`;
  const slot = slots.split(/\s+/).filter(s => s && minutes(s) <= minutes(start) + 15).sort().at(-1);
  return `${date}T${slot ?? start}`;
}

export function readRound(state, job, round) {
  try { return JSON.parse(readFileSync(file(state, job, round), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
}

export function listRounds(state) {
  let names;
  try { names = readdirSync(dir(state)); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return names.filter(n => n.endsWith('.json')).sort().map(n => JSON.parse(readFileSync(join(dir(state), n), 'utf8')));
}

export function recordMissed(state, job, round, reason) {
  if (readRound(state, job, round)) return;
  const at = new Date().toISOString();
  write(state, {job, round, status: 'missed', reason, at, updatedAt: at});
}

export function setStatus(state, job, round, status) {
  write(state, {...readRound(state, job, round), status, updatedAt: new Date().toISOString()});
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command, state, job, a, b, c] = process.argv.slice(2);
  if (command === 'record') recordMissed(state, job, roundOf(a, c), b);
  else if (command === 'status' && b) setStatus(state, job, a, b);
  else if (command === 'status') process.stdout.write(readRound(state, job, a)?.status ?? '');
  else process.exit(64);
}
