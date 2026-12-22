import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const marker = 'IYEN_PI_RESULT ';

export async function runHerdr(machine, id, source, payload, env = process.env) {
  const { stdout } = await exec(process.env.IYEN_HC_BIN || 'hc', [
    'run', '--on', machine, '--json', '--no-parent', '--no-notify', '--timeout', '130',
    '--label', `iyen-task=${id}`, '--', '/bin/sh', '-lc', 'exec node "$@"', 'iyen-pi-worker',
    '--input-type=module', '-e', source, '--', payload,
  ], { env, timeout: 140000, maxBuffer: 768 * 1024 });
  return JSON.parse(stdout);
}

export function workerFrame(response, machine, id) {
  const prefix = machine + '/';
  if (response.wait?.reason !== 'exit' || response.wait.exit_code !== 0 ||
      typeof response.address !== 'string' || !response.address.startsWith(prefix) ||
      !/^t[0-9a-z]+$/.test(response.address.slice(prefix.length))) throw new Error('Worker execution unconfirmed');
  const lines = response.output?.split(/\r?\n/) ?? [];
  const frames = lines.filter((line) => line.startsWith(marker));
  if (frames.length !== 1) throw new Error('No unambiguous worker result');
  const result = JSON.parse(frames[0].slice(marker.length));
  if (result?.id !== id) throw new Error('Invalid worker result ID');
  return { lines, result, terminal: response.address };
}
