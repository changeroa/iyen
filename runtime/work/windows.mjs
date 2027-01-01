// What this machine's hc says about its own terminals, for work.observe. It only reads. An hc that is not running is not
// started: every hc command, `server status` too, would start one, so its socket is tried first.
import {execFile} from 'node:child_process';
import {createConnection} from 'node:net';
import {homedir} from 'node:os';
import {join} from 'node:path';

const AT_ONCE = 8;
const kindOf = (error, out) => error?.killed ? 'timeout' : out ? 'bad_response' : 'hc_unavailable';

/** Where herdr-core listens: under XDG_RUNTIME_DIR on Linux, in its state folder on a Mac. */
export function sockets(env = process.env, home = homedir()) {
  if (env.HC_SOCKET) return [env.HC_SOCKET];
  const name = env.HC_SESSION || 'default';
  return [...(env.XDG_RUNTIME_DIR ? [join(env.XDG_RUNTIME_DIR, 'herdr-core', `${name}.sock`)] : []),
    join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'herdr-core', name, `${name}.sock`)];
}
const listens = path => new Promise(resolve => {
  const socket = createConnection(path), done = value => { socket.destroy(); resolve(value); };
  socket.setTimeout(1000, () => done(false));
  socket.once('connect', () => done(true));
  socket.once('error', () => done(false));
});
export const coreRuns = async () => (await Promise.all(sockets().map(listens))).some(Boolean);

function ask(exec, hc, args, timeout) {
  return new Promise(resolve => exec(hc, args, {timeout, maxBuffer: 8 * 1024 * 1024}, (error, stdout, stderr) => {
    let found;
    try { found = JSON.parse(stdout || stderr); } catch {}
    if (found?.error) return resolve({kind: found.error.kind});
    if (error || found === null || typeof found !== 'object') return resolve({failed: kindOf(error, stdout)});
    resolve({found});
  }));
}

/** One window: what `hc get` says, `bad` and why when it cannot be read, nothing when it is no longer running. */
async function window(exec, hc, address, timeout) {
  const {found, kind, failed} = await ask(exec, hc, ['get', address, '--json'], timeout);
  if (kind === 'not_found' || found?.state === 'finished') return null;
  if (!found?.state || !Number.isSafeInteger(found.created_ms)) return {address, bad: true, error: failed ?? 'bad_response'};
  const runs = String(found.labels?.['work.run'] ?? '').split(',').map(v => v.trim()).filter(v => v.startsWith('run:'));
  return {address, born_ms: found.created_ms, status: found.status?.state ?? null, run_ids: runs};
}

/** {age_ms, error, windows}: every running terminal of this machine, or why they could not be asked. */
export async function scanWindows({hc = 'hc', exec = execFile, running = coreRuns, timeout = 10_000} = {}) {
  const started = Date.now();
  const done = (error, windows = []) => ({age_ms: Date.now() - started, error, windows});
  if (!await running()) return done('hc_unavailable');
  const list = await ask(exec, hc, ['ls', '--all', '--json'], timeout);
  if (!Array.isArray(list.found?.terminals)) return done(list.failed ?? 'bad_response');
  const own = list.found.terminals.filter(t => typeof t?.address !== 'string' || !t.address.includes('/'));
  if (own.some(t => typeof t?.address !== 'string')) return done('bad_response');
  const live = own.filter(t => t.state !== 'finished'), windows = [];
  for (let i = 0; i < live.length; i += AT_ONCE) {
    windows.push(...await Promise.all(live.slice(i, i + AT_ONCE).map(t => window(exec, hc, t.address, timeout))));
  }
  return done(null, windows.filter(Boolean));
}
