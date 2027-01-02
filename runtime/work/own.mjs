// Which turns the lead made itself, so that they do not wake it (IYEN-400). The actor name cannot say this: a lane on the
// lead's machine records under the same name. Only the lead's own terminal marks, and only what the database took.
// No mark means wake.
import {mkdirSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {workDir} from './client.mjs';
import {hash} from './events.mjs';

/** While a command waits for the database's answer its turn is left for the next look. */
export const PENDING_MS = 15_000;
const KEEP_MS = 7 * 86_400_000;
/** start.ts names the lead's terminal. A lane may inherit the name, but it runs in a terminal of its own. */
export const isLead = (env = process.env) => Boolean(env.HC_TERMINAL_ID) && env.HC_TERMINAL_ID === env.IYEN_LEAD_TERMINAL;
const folder = dir => join(dir, 'own');
const pendingFile = (ob, dir) => join(folder(dir), 'pending-' + hash(ob, 32));
const ownFile = (ob, rev, dir) => join(folder(dir), 'own-' + hash(`${ob}:${rev}`, 32));
const age = (path, now) => { try { return now - statSync(path).mtimeMs; } catch { return Infinity; } };
function touch(path, dir) {
  mkdirSync(folder(dir), {recursive: true, mode: 0o700});
  writeFileSync(path, '', {mode: 0o600});
}
export const isOwn = (ob, rev, dir = workDir()) => age(ownFile(ob, rev, dir), Date.now()) < Infinity;
export const isPending = (ob, dir = workDir()) => age(pendingFile(ob, dir), Date.now()) < PENDING_MS;
export function own(ob, rev, dir = workDir()) {
  touch(ownFile(ob, rev, dir), dir);
  for (const name of readdirSync(folder(dir))) if (age(join(folder(dir), name), Date.now()) > KEEP_MS) rmSync(join(folder(dir), name), {force: true});
}
/**
 * Sends a change and marks the turns it makes ([ob_id, rev]) once the database has applied it. A mark that cannot be
 * written does not stop the command: the lead is then woken as before.
 */
export async function asOwn(turns, send, {env = process.env, dir = workDir()} = {}) {
  if (!isLead(env) || !turns.length) return send();
  const safely = fn => { try { for (const turn of turns) fn(...turn); } catch (error) { console.error('work_own_mark_failed ' + error.message); } };
  safely(ob => touch(pendingFile(ob, dir), dir));
  try {
    const answer = await send();
    if (answer.result === 'applied' && !answer.error) safely((ob, rev) => own(ob, rev, dir));
    return answer;
  } finally { safely(ob => rmSync(pendingFile(ob, dir), {force: true})); }
}
