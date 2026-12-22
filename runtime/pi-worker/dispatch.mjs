import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { classify, eventKey, inboxDir, readEvent, save } from '../inbox.mjs';

import { runHerdr, workerFrame } from './herdr.mjs';
import { readCompletion, readTask, validText } from './request.mjs';

const worker = new URL('./worker.mjs', import.meta.url);

function validate(id, checkout, skillUri) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !isAbsolute(checkout) ||
      checkout.length > 1024 || !/^skill:\/\/[A-Za-z0-9._~/%-]+\/SKILL\.md$/.test(skillUri) || skillUri.length > 512) {
    throw new Error('Expected a UUID, absolute remote checkout path, and Skillar SKILL.md URI');
  }
}

function receipt(response, { id, machine, skillUri, task }) {
  const { lines, result, terminal } = workerFrame(response, machine, id);
  const metadata = { id, status: result.status, terminal, receivedAt: new Date().toISOString() };
  if (result.status === 'blocked' && validText(result.reason) && validText(result.resume)) {
    return { ...metadata, reason: result.reason, resume: result.resume };
  }
  if (result.status === 'completed' && lines.includes(`IYEN_PI_SKILL_READ ${id} ${skillUri}`)) {
    return { ...metadata, ...readCompletion(result, task.files) };
  }
  throw new Error('Invalid worker result');
}

async function dispatch(id, checkout, skillUri, task) {
  validate(id, checkout, skillUri);
  const dir = inboxDir();
  const machine = process.env.IYEN_PI_WORKER_MACHINE;
  if (!machine || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(machine)) throw new Error('Set IYEN_PI_WORKER_MACHINE to the configured Herdr machine alias');
  const request = { id, checkout, skillUri, machine, task };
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
    result = receipt(await runHerdr(machine, id, source, JSON.stringify(request)), request);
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
