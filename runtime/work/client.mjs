// The programs' side of the work record. It never throws and never keeps the caller longer than 0.3 seconds: when workd does
// not answer, the record goes to a file in ~/.work/fallback and workd takes it in later.
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs';
import {createConnection} from 'node:net';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// import.meta.main came with Node 24.
export const isMain = url => process.argv[1] !== undefined && url === pathToFileURL(realpathSync(process.argv[1])).href;
export const SOCKET_MS = 300;
export const workDir = () => process.env.WORK_DIR || join(homedir(), '.work');
export const socketPath = (dir = workDir()) => join(dir, 'workd.sock');
const configs = new Map();
export function workConfig(dir = workDir()) {
  if (!configs.has(dir)) configs.set(dir, JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')));
  return configs.get(dir);
}
export const disabled = (dir = workDir()) => existsSync(join(dir, 'disabled'));
/** Off until this machine is set up, off with ~/.work/disabled, and never for a shadow lead or a test. */
export function recording(dir = workDir()) {
  if (process.env.DORI_LEAD_MODE === 'shadow') return false;
  if (!process.env.WORK_DIR && (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test')) return false;
  return existsSync(join(dir, 'config.json')) && !disabled(dir);
}

/** One request, one line back. Rejects when workd is not there or is too slow. */
export function call(request, {dir = workDir(), timeout = SOCKET_MS} = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(dir));
    let text = '';
    const timer = setTimeout(() => socket.destroy(new Error('workd_timeout')), timeout);
    const fail = error => { clearTimeout(timer); reject(error ?? new Error('workd_closed')); };
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => {
      text += chunk;
      if (!text.endsWith('\n')) return;
      clearTimeout(timer);
      socket.destroy();
      try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
    });
    socket.on('error', fail);
    socket.on('close', () => fail());
  });
}
let kept = 0;
export function keep(request, dir = workDir()) {
  const folder = join(dir, 'fallback'), path = join(folder, `${Date.now()}-${process.pid}-${String(kept++).padStart(6, '0')}-${randomUUID().slice(0, 8)}.json`);
  mkdirSync(folder, {recursive: true, mode: 0o700});
  writeFileSync(path + '.tmp', JSON.stringify(request), {flag: 'wx', mode: 0o600});
  renameSync(path + '.tmp', path);
}
/** Records facts ({events}). Resolves to workd's answer, {queued: true} from a file, or null when nothing was kept. */
export async function post(request, {dir = workDir(), timeout = SOCKET_MS} = {}) {
  try {
    try {
      const answer = await call({op: 'write', ...request}, {dir, timeout});
      if (!answer.error) return answer;
      throw new Error(answer.error);
    } catch {
      keep({events: request.events}, dir);
      return {queued: true, fallback: true};
    }
  } catch (error) {
    console.error('work_record_failed ' + error.message);
    return null;
  }
}
