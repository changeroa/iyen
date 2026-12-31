import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { enqueue, inboxDir, readEvent, eventKey } from '../inbox.mjs';
import { atomic } from '../slack-common.mjs';
import { notification, safeEvent, sameAccount } from './events.mjs';

export async function receive(input, dir = inboxDir(), now = Date.now()) {
  const event = safeEvent(input), states = join(dir, 'subscription-runs');
  await mkdir(states, { recursive: true, mode: 0o700 });
  // Each observation is immutable by sequence. Concurrent receiver processes cannot let an old arrival overwrite
  // a later recovery; readers choose the greatest sequence per run, not the last network arrival.
  const file = join(states, `${event.runId}.${event.sequence}.json`);
  await atomic(file, { ...event, receivedAt: new Date(now).toISOString() });
  if (event.type !== 'failure') return { runId: event.runId, receivedAt: new Date(now).toISOString() };
  const all = await Promise.all((await readdir(states)).filter((name) => name.endsWith('.json')).map(async (name) => {
    try { return JSON.parse(await readFile(join(states, name), 'utf8')); } catch { return null; }
  }));
  const item = {
    source: 'subscription', id: `${event.runId}.${event.sequence}`, kind: 'error', at: event.observedAt,
    receivedAt: new Date(now).toISOString(), text: notification(event, sameAccount(all.filter(Boolean), event)), subscription: event,
  };
  enqueue(item, dir);
  // ACK means the final lead inbox item exists, not just a sender queue or a successful spawn.
  const saved = readEvent(dir, eventKey(item));
  if (!saved) throw new Error('final inbox receipt missing');
  return { eventId: saved.eventId, runId: event.runId, receivedAt: saved.receivedAt,
    latencyMs: Date.parse(saved.receivedAt) - Date.parse(event.observedAt) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let text = '';
    for await (const chunk of process.stdin) {
      text += chunk;
      if (Buffer.byteLength(text) > 16_384) throw new Error('event too large');
    }
    console.log(JSON.stringify(await receive(JSON.parse(text))));
  } catch { console.error('subscription event not received'); process.exitCode = 1; }
}
