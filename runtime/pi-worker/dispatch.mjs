import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { classify, eventKey, inboxDir, readEvent, save } from '../inbox.mjs';

import { readCompletion, readTask, validText } from './request.mjs';

const exec = promisify(execFile);
const worker = new URL('./worker.mjs', import.meta.url);
const marker = 'IYEN_PI_RESULT ';

function validate(id, checkout, skillUri) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !isAbsolute(checkout) ||
      checkout.length > 1024 || !/^skill:\/\/[A-Za-z0-9._~/%-]+\/SKILL\.md$/.test(skillUri) || skillUri.length > 512) {
    throw new Error('Expected a UUID, absolute remote checkout path, and Skillar SKILL.md URI');
  }
}

function receipt(response, { id, machine, skillUri, task, provider }) {
  const prefix = machine + '/';
  if (response.wait?.reason !== 'exit' || response.wait.exit_code !== 0 ||
      typeof response.address !== 'string' || !response.address.startsWith(prefix) ||
      !/^t[0-9a-z]+$/.test(response.address.slice(prefix.length))) throw new Error('Worker execution unconfirmed');
  const lines = response.output?.split(/\r?\n/) ?? [];
  const frames = lines.filter((line) => line.startsWith(marker));
  if (frames.length !== 1) throw new Error('No unambiguous worker result');
  const result = JSON.parse(frames[0].slice(marker.length));
  if (result?.id !== id) throw new Error('Invalid worker result ID');
  const metadata = { id, status: result.status, terminal: response.address, receivedAt: new Date().toISOString() };
  if (result.status === 'blocked' && validText(result.reason) && validText(result.resume)) {
    return { ...metadata, reason: result.reason, resume: result.resume };
  }
  if (result.status === 'completed' && lines.includes(`IYEN_PI_SKILL_READ ${id} ${skillUri}`)) {
    if (provider) {
      const started = lines.filter((line) => line.startsWith(`IYEN_PI_PROVIDER ${id} ${provider} `));
      const sessions = lines.filter((line) => line.startsWith(`IYEN_CLAUDE_RECEIPT ${id} `));
      const startedAt = started[0]?.split(' ').at(-1);
      const [, , version, sessionId] = sessions[0]?.split(' ') ?? [];
      if (started.length !== 1 || sessions.length !== 1 || !Number.isFinite(Date.parse(startedAt)) ||
          version !== '2.1.337' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) {
        throw new Error('No unambiguous Claude session receipt');
      }
      Object.assign(metadata, { provider, startedAt, claude: { version, sessionId } });
    }
    return { ...metadata, ...readCompletion(result, task.files) };
  }
  throw new Error('Invalid worker result');
}

async function dispatch(id, checkout, skillUri, task) {
  validate(id, checkout, skillUri);
  const dir = inboxDir();
  const machine = process.env.IYEN_PI_WORKER_MACHINE;
  if (!machine || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(machine)) throw new Error('Set IYEN_PI_WORKER_MACHINE to the configured Herdr machine alias');
  const provider = process.env.IYEN_PI_WORKER_PROVIDER;
  if (provider !== undefined && provider !== 'anthropic-subscription') {
    throw new Error('Set IYEN_PI_WORKER_PROVIDER to anthropic-subscription or leave it unset');
  }
  const request = { id, checkout, skillUri, machine, task, ...(provider ? { provider } : {}) };
  // Ship the shared contract with the worker; the remote host need not install Iyen.
  const source = (await readFile(new URL('./request.mjs', import.meta.url), 'utf8')) + '\n' + await readFile(worker, 'utf8');
  const event = { source: 'lane', id: `pi-${id}`, taskId: id, request, status: 'reserved', class: 'notice', at: new Date().toISOString() };
  event.eventId = eventKey(event);
  // A reservation is invisible to the dispatcher until a terminal report is verified.
  if (!save(dir, event, true)) {
    const recorded = readEvent(dir, event.eventId);
    if (JSON.stringify(recorded?.request) !== JSON.stringify(request)) {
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
  const [id, checkout, skillUri, taskJson, ...rest] = process.argv.slice(2);
  if (!id || !checkout || !skillUri || !taskJson || rest.length) {
    throw new Error('Usage: pi-worker TASK_ID ABSOLUTE_CHECKOUT SKILL_URI TASK_JSON');
  }
  const result = await dispatch(id, checkout, skillUri, readTask(JSON.parse(taskJson)));
  console.log(JSON.stringify(result));
  if (result.status === 'pending_or_unconfirmed') process.exitCode = 2;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
