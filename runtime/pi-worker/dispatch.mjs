import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { classify, eventKey, inboxDir, readEvent, save } from '../inbox.mjs';

const exec = promisify(execFile);
const worker = new URL('./worker.mjs', import.meta.url);
const marker = 'IYEN_PI_RESULT ';

function validate(id, checkout, skillUri) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !isAbsolute(checkout) ||
      checkout.length > 1024 || !/^skill:\/\/[A-Za-z0-9._~/%-]+\/SKILL\.md$/.test(skillUri) || skillUri.length > 512) {
    throw new Error('Expected a UUID, absolute remote checkout path, and Skillar SKILL.md URI');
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
  const validText = (text) => typeof text === 'string' && text.length > 0 && text.length <= 1024;
  if (result.id !== id || !(
    result.status === 'blocked' && validText(result.reason) && validText(result.resume) ||
    result.status === 'completed' && validText(result.summary) && Array.isArray(result.evidence) &&
      result.evidence.length > 0 && result.evidence.length <= 8 && result.evidence.every((item) =>
        item && validText(item.name) && Number.isSafeInteger(item.line) && item.line > 0 && validText(item.text)) &&
      lines.includes(`IYEN_PI_SKILL_READ ${id} ${skillUri}`)
  )) throw new Error('Invalid worker result');
  return { ...result, terminal: response.address, receivedAt: new Date().toISOString() };
}

async function dispatch(id, checkout, skillUri) {
  validate(id, checkout, skillUri);
  const dir = inboxDir();
  const machine = process.env.IYEN_PI_WORKER_MACHINE;
  if (!machine || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(machine)) throw new Error('Set IYEN_PI_WORKER_MACHINE to the configured Herdr machine alias');
  const request = { id, checkout, skillUri, machine };
  const source = await readFile(worker, 'utf8');
  const event = { source: 'lane', id: `pi-${id}`, taskId: id, request, status: 'reserved', class: 'notice', at: new Date().toISOString() };
  event.eventId = eventKey(event);
  // A reservation is invisible to the dispatcher until a terminal report is verified.
  if (!save(dir, event, true)) {
    const recorded = readEvent(dir, event.eventId);
    if (recorded?.request?.checkout !== checkout || recorded.request.skillUri !== skillUri || recorded.request.machine !== machine) {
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
  const report = { ...event, kind: result.status === 'completed' ? 'done' : 'blocker', result,
    text: result.status === 'completed' ? result.summary : `${result.reason} ${result.resume}`,
    status: 'pending', at: result.receivedAt, receivedAt: result.receivedAt, config: null };
  save(dir, { ...report, class: classify(report) });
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
