import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { safeEvent } from './events.mjs';

export async function routing() {
  try { return JSON.parse(await readFile(join(homedir(), '.config/iyen/subscription-events.json'), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}
export async function report(input, config) {
  config ??= await routing();
  const event = safeEvent(input);
  if (config.local === true && !config.machine) {
    const { receive } = await import('./receive.mjs');
    return receive(event);
  }
  if (!['mac-mini', 'oracle', 'jomarchy'].includes(config.machine) ||
      !config.receiver?.startsWith('/') || !config.node?.startsWith('/')) throw new Error('invalid subscription route');
  return new Promise((resolve, reject) => {
    const child = execFile(config.hc || join(homedir(), '.local/bin/hc'),
      ['exec', '-i', '--on', config.machine, '--timeout', '5', '--', config.node, config.receiver],
      { timeout: 7000, maxBuffer: 16_384 }, (error, stdout) => {
        if (error) return reject(new Error('subscription final inbox unavailable'));
        try {
          const ack = JSON.parse(stdout);
          if (ack.runId !== event.runId || !ack.receivedAt || event.type === 'failure' && !ack.eventId) throw new Error();
          resolve(ack);
        } catch { reject(new Error('subscription final inbox receipt invalid')); }
      });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(event));
  });
}
