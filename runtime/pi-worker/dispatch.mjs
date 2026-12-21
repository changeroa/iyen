import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const worker = new URL('./worker.mjs', import.meta.url);
const marker = 'IYEN_PI_RESULT ';

function validate(id, checkout, skillUri) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !isAbsolute(checkout) ||
      checkout.length > 1024 || !/^skill:\/\/[A-Za-z0-9._~/%-]+\/SKILL\.md$/.test(skillUri) || skillUri.length > 512) {
    throw new Error('Expected a UUID, absolute remote checkout path, and Skillar SKILL.md URI');
  }
}

async function reserve(state, file, request) {
  await mkdir(state, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(state, '.reserve-'));
  try {
    const draft = join(temp, 'request.json');
    await writeFile(draft, JSON.stringify(request), { mode: 0o600 });
    // Publish a fully written claim without replacing another caller's reservation.
    await link(draft, file);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function receipt(response, { id, machine, skillUri }) {
  const prefix = machine + '/';
  if (response.wait?.reason !== 'exit' || response.wait.exit_code !== 0 ||
      typeof response.address !== 'string' || !response.address.startsWith(prefix) ||
      !/^t[0-9a-z]+$/.test(response.address.slice(prefix.length))) throw new Error('Worker execution unconfirmed');
  const lines = response.output?.split(/\r?\n/) ?? [];
  const frames = lines.filter((line) => line.startsWith(marker));
  if (frames.length !== 1) throw new Error('No unambiguous worker result');
  const result = JSON.parse(frames[0].slice(marker.length));
  if (result.id !== id || !(
    result.status === 'blocked' && result.reason && result.resume ||
    result.status === 'completed' && result.summary && result.evidence?.length &&
      lines.includes(`IYEN_PI_SKILL_READ ${id} ${skillUri}`)
  )) throw new Error('Invalid worker result');
  return { ...result, terminal: response.address, receivedAt: new Date().toISOString() };
}

async function dispatch(id, checkout, skillUri) {
  validate(id, checkout, skillUri);
  const state = process.env.IYEN_PI_WORKER_STATE || join(homedir(), '.dori', 'state', 'pi-worker');
  const file = join(state, id + '.json');
  const machine = process.env.IYEN_PI_WORKER_MACHINE;
  if (!machine || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(machine)) throw new Error('Set IYEN_PI_WORKER_MACHINE to the configured Herdr machine alias');
  const request = { id, checkout, skillUri, machine };
  const source = await readFile(worker, 'utf8');
  if (!(await reserve(state, file, request))) {
    const recorded = JSON.parse(await readFile(file, 'utf8'));
    if (recorded.checkout !== checkout || recorded.skillUri !== skillUri || recorded.machine !== machine) {
      throw new Error('Task ID already belongs to another request');
    }
    return recorded.result ?? { id, status: 'pending_or_unconfirmed', duplicate: true };
  }
  let result;
  try {
    const { stdout } = await exec(process.env.IYEN_HC_BIN || 'hc', [
      'run', '--on', machine, '--json', '--no-parent', '--no-notify', '--timeout', '130',
      '--label', `iyen-task=${id}`, '--', '/bin/sh', '-lc', 'exec node "$@"', 'iyen-pi-worker',
      '--input-type=module', '-e', source, '--', JSON.stringify(request),
    ], { timeout: 140000, maxBuffer: 256 * 1024 });
    result = receipt(JSON.parse(stdout), request);
  } catch {
    return { id, status: 'pending_or_unconfirmed', reason: 'Check the Herdr terminal with the task label before retrying.' };
  }
  const draft = file + '.result';
  await writeFile(draft, JSON.stringify({ ...request, result }), { mode: 0o600, flag: 'wx' });
  await rename(draft, file);
  return result;
}

try {
  const [id, checkout, skillUri, ...rest] = process.argv.slice(2);
  if (!id || !checkout || !skillUri || rest.length) throw new Error('Usage: pi-worker TASK_ID ABSOLUTE_CHECKOUT SKILL_URI');
  const result = await dispatch(id, checkout, skillUri);
  console.log(JSON.stringify(result));
  if (result.status === 'pending_or_unconfirmed') process.exitCode = 2;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
