// Rounds a scheduled job missed because no model was reachable: one file per round, so concurrent jobs
// never overwrite each other. Status: missed -> attempted -> done | failed. Only "missed" is ever replayed.
//   node missed-runs.mjs record <state-dir> <job> <YYYYMMDDTHHMMSS> <reason> [slots]
//   node missed-runs.mjs status <state-dir> <job> <round> [new-status]
//   node missed-runs.mjs close-dead <state-dir> <job>               (attempted -> failed, prints the rounds)
//   node missed-runs.mjs close-today <state-dir> <job> <YYYYMMDDTHHMMSS> (a regular run succeeded: that day's missed -> done)
//   node missed-runs.mjs published <state-dir> <job> <round> <queue> (exit 1 while the round's item is unpublished)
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

/** Call only while holding the job's lock: no replay can be running, so "attempted" means it died. */
export function closeDead(state, job) {
  return listRounds(state).filter(r => r.job === job && r.status === 'attempted')
    .map(({round}) => (setStatus(state, job, round, 'failed'), round));
}

/** A run outside the replay succeeded, so that day's missed rounds are covered and must not run again. */
export function closeDay(state, job, ts) {
  const date = roundOf(ts).slice(0, 10);
  for (const r of listRounds(state)) {
    if (r.job === job && r.status === 'missed' && r.round.startsWith(date)) setStatus(state, job, r.round, 'done');
  }
}

/** No item for the slot: nothing to publish. "publishing" may already be on the account and is left to a person. */
export function isPublished(items, round) {
  const item = items.find(i => `${i.date}T${i.time}` === round);
  return !item || item.status === 'posted' || item.status === 'publishing';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command, state, job, a, b, c] = process.argv.slice(2);
  if (command === 'record') recordMissed(state, job, roundOf(a, c), b);
  else if (command === 'status' && b) setStatus(state, job, a, b);
  else if (command === 'status') process.stdout.write(readRound(state, job, a)?.status ?? '');
  else if (command === 'close-dead') process.stdout.write(closeDead(state, job).join('\n'));
  else if (command === 'close-today') closeDay(state, job, a);
  else if (command === 'published' && b) process.exit(isPublished(JSON.parse(readFileSync(b, 'utf8')).items, a) ? 0 : 1);
  else process.exit(64);
}
