// Lines the policy review says must be handled now go straight to the lead inbox. They are queued on disk first, so a
// failed inbox write is retried by a later run. Only run-job calls this, under the job lock.
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {atomic, json, selectedConfigPath} from '../../runtime/slack-common.mjs';
import {enqueue, inboxDir} from '../../runtime/inbox.mjs';

const load = async file => ({pending: [], sent: {}, ...await json(file, {})});
const keyOf = line => createHash('sha256').update(line.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 32);

export async function queue(file, {lines, targets, report}) {
  const state = await load(file);
  const known = new Set([...Object.keys(state.sent), ...state.pending.map(entry => entry.key)]);
  for (const line of lines) {
    const key = keyOf(line);
    if (!line.trim() || known.has(key)) continue;
    known.add(key);
    state.pending.push({key, line, targets, report});
  }
  await atomic(file, state);
}

export async function flush(file, put = enqueue) {
  const state = await load(file);
  let failed;
  for (const entry of [...state.pending]) {
    const {key, line, targets, report} = entry;
    const now = new Date();
    try {
      // false means the item is already there, from a run that stopped before saving the queue.
      // A machine note has no channel of its own. owner lets the lead send and read with --event, as with overdue.
      put({id: `urgent-${key}`, source: 'policy-review', owner: true, config: selectedConfigPath(), ts: String(now.getTime() / 1000), receivedAt: now.toISOString(),
        line, targets, report, text: `[정책 점검 긴급] ${line}\n점검 대상: ${targets.join(', ')}\n보고: ${report}`}, inboxDir());
    } catch (error) {
      failed = error;
      continue;
    }
    state.sent[key] = now.toISOString();
    state.pending = state.pending.filter(other => other !== entry);
    await atomic(file, state);
  }
  if (failed) throw failed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  flush(process.argv[2]).catch(error => {
    console.error(`policy urgent: inbox delivery failed: ${error.code ?? error.name}`);
    process.exitCode = 1;
  });
}
