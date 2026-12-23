import { constants } from 'node:fs';
import { lstat, open, mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { enqueue, inboxDir, readEvent, root, save } from '../inbox.mjs';
import { authorizeWrite, parseDocumentEdits, WriteDenial } from './write-request.mjs';
import { githubWrite } from './write-github.mjs';

import { runHerdr, workerFrame } from './herdr.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

async function privateDir(path) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error('Expected an owner-only directory');
  }
}

async function privateJson(path, maxBytes = 64 * 1024) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 || stat.size > maxBytes) {
      throw new Error('Expected an owner-only configuration or approval file');
    }
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}

function deliver(dir, result, revision) {
  // A later outcome needs a fresh delivery key: the prior blocker may already have a finish receipt.
  const id = `pi-${result.id}${revision > 1 ? `-r${revision}` : ''}`;
  const event = { source: 'lane', id, taskId: result.id, taskMode: 'write', result,
    kind: result.status === 'completed' ? 'done' : 'blocker',
    text: [result.reason ?? 'Approved document changes published for review.', result.resume,
      result.files?.join(', '), result.commitUrl, result.prUrl].filter(Boolean).join(' ') };
  if (revision === 1) {
    // Claim the same inbox key as the read path before making any external request.
    const existing = readEvent(dir, `lane-${id}`);
    if (existing?.status === 'reserved' && existing.taskMode === 'write') {
      const at = new Date().toISOString();
      save(dir, { ...event, eventId: `lane-${id}`, config: null, status: 'pending', class: 'needed', at, receivedAt: at });
      return;
    }
  }
  enqueue(event, dir);
}

async function propose(machine, scope, sources) {
  const source = await readFile(new URL('./write-worker.mjs', import.meta.url), 'utf8');
  const { id, instruction } = scope;
  const payload = JSON.stringify({ id, instruction, sources });
  if (Buffer.byteLength(payload) > 100 * 1024) throw new Error('Document prompt too large');
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TERM', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'SSH_AUTH_SOCK']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const { result, terminal } = workerFrame(await runHerdr(machine, id, source, payload, env), machine, id);
  if (result.status !== 'proposed') throw new Error('No Pi proposal');
  return { proposal: result.proposal, terminal };
}

const stages = {
  safety: 'Could not verify the approved repository and worker configuration.',
  sources: 'Could not read the approved documents at the pinned base commit.',
  proposal: 'Pi did not return a verifiable change to the approved documents.',
  commit: 'Could not prepare a commit on the approved base.',
  push: 'Could not confirm the approved branch points to the prepared commit.',
  pr: 'Could not confirm an open draft PR for the approved branch and commit.',
};

export async function dispatchWrite(id, request, {
  dir = inboxDir(), configDir = join(root, 'pi-write'), proposeEdits = propose, connect = githubWrite,
} = {}) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Expected a task UUID');
  let scope, config;
  try {
    if (request?.id !== id) throw new WriteDenial('invalid_request');
    await privateDir(configDir);
    await privateDir(join(configDir, 'approvals'));
    config = await privateJson(join(configDir, 'config.json'));
    let approval;
    try { approval = await privateJson(join(configDir, 'approvals', `${id}.json`)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    scope = authorizeWrite(request, approval, new Map(Object.entries(config.repositories)));
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(config.machine ?? '') ||
        typeof config.token !== 'string' || !/^[A-Za-z0-9_]+$/.test(config.token)) throw new Error('Invalid write configuration');
  } catch (error) {
    const denial = error instanceof WriteDenial ? error : new WriteDenial('write_configuration');
    const result = { id, status: 'blocked', stage: 'authorization', code: denial.code, reason: denial.message,
      resume: 'Confirm the requested operation and scope with the lead before retrying.' };
    // Separate rejected requests from the approved task's result, even when IDs match.
    enqueue({ source: 'lane', id: `pi-${id}-denied-${denial.code}`, taskId: id, taskMode: 'write', result, kind: 'blocker', text: result.reason }, dir);
    return result;
  }

  const stateDir = join(dir, 'pi-write');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await privateDir(stateDir);
  const lock = join(stateDir, `${id}.lock`);
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { id, status: 'pending_or_unconfirmed', reason: 'A write attempt already holds the task lock.' };
  }
  const path = join(stateDir, `${id}.json`);
  let state;
  const checkpoint = async (changes) => {
    const next = { ...state, ...changes };
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
    state = next;
  };
  try {
    try { state = await privateJson(path, 320 * 1024); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (state && !isDeepStrictEqual(state.scope, scope)) throw new Error('Task ID already belongs to another write request');
    const event = readEvent(dir, `lane-pi-${id}`);
    if (event && event.taskMode !== 'write') throw new Error('Task ID already belongs to a read request');
    if (!event && !save(dir, { source: 'lane', id: `pi-${id}`, taskId: id, taskMode: 'write',
      status: 'reserved', class: 'notice', at: new Date().toISOString() }, true)) throw new Error('Task ID already reserved');
    if (!state) await checkpoint({ scope, revision: 0, commitDate: new Date().toISOString() });
    if (state.result) deliver(dir, state.result, state.revision);
    if (state.result?.status === 'completed') return state.result;

    const gh = connect(scope, config.token);
    let stage = 'safety';
    let result;
    try {
      await gh.assertSafe();
      const head = await gh.branchHead();
      if (head && head !== state.commit) throw new Error('Branch already exists or changed');
      if (!state.commit) {
        stage = 'sources';
        const { root: tree, sources } = await gh.sources();
        if (!state.proposal) {
          stage = 'proposal';
          const { proposal, terminal } = await proposeEdits(config.machine, scope, sources);
          const originals = new Map(sources.map(({ file, text }) => [file, text]));
          const edits = [...parseDocumentEdits(proposal, scope.files)].filter(([file, text]) => text !== originals.get(file));
          if (!edits.length) throw new Error('No changes');
          await checkpoint({ proposal: { edits: edits.map(([file, text]) => ({ file, text })) },
            files: edits.map(([file]) => file).sort(), terminal });
        }
        stage = 'commit';
        await checkpoint({ commit: await gh.prepareCommit(tree, state.proposal, state.commitDate), proposal: undefined });
      }
      stage = 'push';
      await gh.push(state.commit);
      stage = 'pr';
      const prUrl = await gh.openPull(state.commit);
      result = { id, status: 'completed', prUrl };
    } catch {
      result = { id, status: 'blocked', stage, reason: stages[stage],
        resume: 'Check this stage and redeliver the identical approved request with the same ID.' };
    }
    if (state.files) result.files = state.files;
    if (state.terminal) result.terminal = state.terminal;
    if (state.commit) result.commitUrl = gh.commitUrl(state.commit);
    if (!isDeepStrictEqual(result, state.result)) await checkpoint({ result, revision: state.revision + 1 });
    deliver(dir, state.result, state.revision);
    return state.result;
  } finally { await rmdir(lock); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [id, requestPath, ...rest] = process.argv.slice(2);
    if (!id || !requestPath || rest.length) throw new Error('Usage: pi-worker-write TASK_ID REQUEST_JSON_FILE');
    let request;
    try { request = JSON.parse(await readFile(requestPath, 'utf8')); } catch { /* Report as unauthorized. */ }
    const result = await dispatchWrite(id, request);
    console.log(JSON.stringify(result));
    if (result.status !== 'completed') process.exitCode = 2;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
