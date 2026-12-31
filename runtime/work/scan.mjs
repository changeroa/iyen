// Finds what the hooks missed. The inbox files are the source: anything in them that the ledger does not have is added.
import {existsSync, readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {readJson, receipt} from '../inbox.mjs';
import {SHADOW_COPY} from '../lead-mode.mjs';
import {sentFor} from '../outbound.mjs';
import {finished, handed, received} from './events.mjs';

const NOT_ITEMS = ['active-event.json', 'dispatcher-health.json', 'lead-lease.json'];
const time = item => Date.parse(item.receivedAt ?? item.at);

/**
 * The item with the time the lead took it. A quick finish leaves none in the item: the dispatcher copies it from the
 * accept receipt on its next tick, and by then the item is closed.
 */
export const withAccept = (dir, item) => {
  if (item.acceptedAt) return item;
  const acceptedAt = readJson(receipt(dir, item.eventId, 'accept'))?.at;
  return acceptedAt ? {...item, acceptedAt} : item;
};

/** Items of one inbox with their finish receipt. `seen` skips files that did not change. */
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
    if (item?.source && item.id && Number.isFinite(time(item))) yield {item: withAccept(dir, item), finish: readJson(receipt(dir, item.eventId, 'finish'))};
  }
}
export async function scanInbox({dir, cfg, spool, write, since, seen}) {
  let added = 0;
  for await (const {item, finish} of inboxItems(dir, seen)) {
    if (!(time(item) >= since || (finish ? Date.parse(finish.at) >= since : item.status !== 'handled'))) continue;
    let events;
    try {
      const got = received(item, cfg);
      if (!got) continue;
      events = finish && !spool.has(`message.closed:${got.subject}:1`) ? finished(item, finish, sentFor(item), cfg) : [got, handed(item, cfg)].filter(Boolean);
    } catch { continue; }                              // one odd item does not hide the others
    const missing = events.filter(e => !spool.has(e.key));
    // What happened before this machine began to record is not something a program missed.
    const lost = missing.filter(e => Date.parse(e.at) >= since), early = missing.filter(e => !lost.includes(e));
    if (early.length) write(early);
    if (lost.length) write(lost, {scanned: true});
    added += missing.length;
  }
  return added;
}
