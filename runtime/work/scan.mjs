// Finds what the hooks missed. The inbox files and turns.jsonl are the source: anything in them that the ledger does not have is added.
import {closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {readJson, receipt} from '../inbox.mjs';
import {SHADOW_COPY} from '../lead-mode.mjs';
import {receiptsOf} from '../outbound.mjs';
import {closed, handed, messageKey, received, turnRun, who} from './events.mjs';

const NOT_ITEMS = ['active-event.json', 'dispatcher-health.json', 'lead-lease.json'];
const time = item => Date.parse(item.receivedAt ?? item.at);

/** Items of one inbox that a person or a bot wrote, with their finish receipt. `seen` skips files that did not change. */
export async function* inboxItems(dir, seen = new Map()) {
  let names;
  try { names = readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (existsSync(join(dir, SHADOW_COPY))) return;
  let read = 0;
  for (const name of names) {
    if (!name.endsWith('.json') || NOT_ITEMS.includes(name)) continue;
    const path = join(dir, name);
    let item;
    try {
      const {mtimeMs} = statSync(path);
      if (seen.get(path) === mtimeMs) continue;
      if (++read % 100 === 0) await setImmediate();   // workd answers its socket meanwhile
      item = readJson(path);
      seen.set(path, mtimeMs);
    } catch { continue; }                              // read again next time
    if (item?.source && item.id && Number.isFinite(time(item))) yield {item, finish: readJson(receipt(dir, item.eventId, 'finish'))};
  }
}
export const sentFor = item => {
  const stateDir = item.config ? readJson(item.config, {}).stateDir : null;
  return stateDir ? receiptsOf(stateDir, item.id) : [];
};
export async function scanInbox({dir, cfg, spool, write, since, seen}) {
  let added = 0;
  for await (const {item, finish} of inboxItems(dir, seen)) {
    const key = messageKey(item, who(cfg).actor);
    if (!key || !(time(item) >= since || (finish ? Date.parse(finish.at) >= since : item.status !== 'handled'))) continue;
    const events = [received(item, cfg), handed(item, cfg)];
    if (finish && !spool.has(`message.closed:${key}:1`)) events.push(closed(item, finish, sentFor(item), cfg));
    const missing = events.filter(e => e && !spool.has(e.key));
    if (missing.length) { write(missing); added += missing.length; }
  }
  return added;
}

/** Whole lines after `offset`; a file that got shorter is read from its start. */
export function linesAfter(path, offset = 0) {
  let file;
  try { file = openSync(path, 'r'); } catch (error) { if (error.code === 'ENOENT') return {lines: [], offset: 0}; throw error; }
  try {
    const {size} = fstatSync(file), from = offset > size ? 0 : offset, buffer = Buffer.alloc(size - from);
    readSync(file, buffer, 0, buffer.length, from);
    const end = buffer.lastIndexOf(10) + 1;
    return {lines: buffer.subarray(0, end).toString('utf8').split('\n').filter(Boolean), offset: from + end};
  } finally { closeSync(file); }
}
export const turnsIn = lines => lines.flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
export function scanTurns({path, cfg, spool, write, since}) {
  const {lines, offset} = linesAfter(path, spool.get('turns_offset'));
  const events = turnsIn(lines).filter(turn => (turn.endedAt ?? turn.startedAt) >= since).flatMap(turn => {
    const run = turnRun(turn, cfg);
    return run ? [run.started, run.ended].filter(e => e && !spool.has(e.key)) : [];
  });
  for (let i = 0; i < events.length; i += 200) write(events.slice(i, i + 200));
  spool.set('turns_offset', offset);
  return events.length;
}
export const readTurns = path => turnsIn(existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []);
