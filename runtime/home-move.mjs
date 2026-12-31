// Moves the lead's state from ~/.dori to ~/.iyen, and back (IYEN-383). ~/.dori is copied, never removed.
//   node runtime/home-move.mjs plan   what would be copied, rewritten and restarted; changes nothing
//   node runtime/home-move.mjs move   stop the services, copy, compare, point everything at ~/.iyen, start them
//   node runtime/home-move.mjs back   stop them, copy what changed since the move back to ~/.dori, start them on it
// Run it from the checkout, with the lead stopped (`iyen lead stop`).
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readlinkSync, readSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = homedir();
const OLD = join(HOME, '.dori');
const NEW = join(HOME, '.iyen');
const CHECKOUT = process.env.IYEN_CHECKOUT ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const AGENTS = join(HOME, 'Library/LaunchAgents');
const LAUNCHCTL = process.env.IYEN_LAUNCHCTL ?? '/bin/launchctl';
const DOMAIN = `gui/${process.getuid()}`;
// Folders whose code the checkout replaces. A file the checkout does not hold is this machine's own and is copied.
const CODE = ['runtime', 'bin', 'cron/bin', 'cron/lib'];
// State although it lies in a code folder: policy-sync and the owner write it.
const LIVE = (rel) => rel === 'runtime/LEAD.md' || (rel.startsWith('runtime/policy-sync/') && !rel.endsWith('.sh'));
// Left where they are: nothing reads them.
const SKIP = new Set(['archive', 'backups', 'scratch', 'disabled']);
// Never rewritten: conversations, repositories, key files.
const VERBATIM = /^(pi-lead\/sessions|worktrees|memory|secrets|src|tools|pi-1\.11\.0|state\/home-move|state\/runtime-drift-repo)(\/|$)|(^|\/)(node_modules|\.git)(\/|$)/;
const OUTSIDE = () => [join(HOME, '.omo/agent/mcp.json'), join(HOME, '.config/iyen/lane-pi.env')].filter(existsSync);
const MESSENGER = /\.(slack|slack-dat|telegram|discord|kakao)$/;
const CP = process.env.IYEN_CP ?? 'cp';
// macOS clones on APFS: a copy takes no space until one side is written.
const CLONE = process.platform === 'darwin' || process.env.IYEN_CP ? ['-c'] : [];
const REWRITE_MAX = 8 * 1024 * 1024;
const PROBE = 64 * 1024 * 1024;
// Left free beside the clones: their directory entries, and records written while both folders are in use.
const RESERVE = 1024 * 1024 * 1024;

const inCode = (rel) => CODE.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
const replaced = (rel) => inCode(rel) && !LIVE(rel) && existsSync(join(CHECKOUT, rel));
const skipped = (rel) => SKIP.has(rel) || !rel.startsWith('worktrees/') && /\.bak($|[-.])/.test(rel.split('/').at(-1));
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every mention of a path under ~/.dori, pointed at the state folder or, for code, at the checkout. */
export function rewrite(text) {
  const from = new RegExp(`(${escape(HOME)}|\\$HOME|\\$\\{HOME\\}|~|__HOME__)/\\.dori(?![\\w-])((?:/[\\w.@-]+)*)`, 'g');
  return text.replace(from, (all, prefix, tail) => {
    const rel = tail.slice(1);
    const bare = rel.replace(/\.+$/, ''); // a sentence's full stop
    if (bare && skipped(bare)) return all;
    if (bare && replaced(bare)) return `${CHECKOUT}${tail}`;
    return `${prefix}/.iyen${tail}`;
  });
}

/** The reverse, for records written while ~/.iyen was in use. */
export const restore = (text) => text.replaceAll(`${CHECKOUT}/`, `${OLD}/`)
  .replace(new RegExp(`(${escape(HOME)}|\\$HOME|\\$\\{HOME\\}|~)/\\.iyen(?![\\w-])`, 'g'), '$1/.dori');

function* walk(base, dir = '') {
  for (const entry of readdirSync(join(base, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (skipped(rel) || entry.name === 'node_modules' && inCode(rel)) continue;
    if (entry.isDirectory()) { yield { rel, type: 'dir' }; yield* walk(base, rel); }
    else if (entry.isSymbolicLink()) yield { rel, type: 'link' };
    else if (entry.isFile()) yield { rel, type: 'file' }; // sockets and pipes belong to running programs
  }
}

// In pieces: a file can be larger than one buffer.
function sha(file) {
  const hash = createHash('sha256'), piece = Buffer.allocUnsafe(1024 * 1024), fd = openSync(file, 'r');
  try {
    for (let n; (n = readSync(fd, piece, 0, piece.length, null)) > 0;) hash.update(piece.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

const cp = (from, to) => execFileSync(CP, [...CLONE, '-p', from, to]);
const free = () => { const fs = statfsSync(HOME); return fs.bavail * fs.bsize; };

/** `cp -c` can copy the ordinary way without a word where it cannot clone, so a trial copy is measured. */
function clones() {
  if (!CLONE.length || !existsSync(OLD) || statSync(OLD).dev !== statSync(HOME).dev) return false;
  const dir = mkdtempSync(join(HOME, '.iyen-clone-'));
  try {
    const source = join(dir, 'source');
    const fd = openSync(source, 'w');
    try { writeFileSync(fd, randomBytes(PROBE)); fsyncSync(fd); } finally { closeSync(fd); }
    const before = free();
    cp(source, join(dir, 'copy'));
    execFileSync('sync');
    return before - free() < PROBE / 8;
  } catch { return false; } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The space the move needs. Clones need it only for what is written again afterwards. */
function needed({ files, bytes }, cloned) {
  if (!cloned) return Math.ceil(bytes * 1.1);
  let written = 0;
  for (const { rel, type } of files) {
    if (type !== 'file') continue;
    const { size } = statSync(join(OLD, rel));
    const session = rel.startsWith('pi-lead/sessions/') && rel.endsWith('.jsonl');
    if (session || !VERBATIM.test(rel) && size <= REWRITE_MAX) written += size;
  }
  return written + RESERVE;
}

function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  const stat = statSync(from);
  // cp keeps the contents out of this process: some state files are large.
  cp(from, to);
  chmodSync(to, stat.mode & 0o7777);
}

function textOf(file) {
  if (statSync(file).size > REWRITE_MAX) return null;
  const bytes = readFileSync(file);
  if (bytes.includes(0)) return null;
  const text = bytes.toString('utf8');
  return Buffer.from(text).equals(bytes) ? text : null;
}

// A Date rounds to the nearest millisecond, which can be later than the source: `back` would take the file for new.
const keepTime = (file, { atime, mtimeMs }) => utimesSync(file, atime, (Math.floor(mtimeMs) - 1) / 1000);

/** Writes new contents and keeps the time, so `back` can tell what changed after the move from what the move changed. */
function edit(file, change) {
  const text = textOf(file);
  if (text === null) return false;
  const next = change(text);
  if (next === text) return false;
  const stat = statSync(file);
  writeFileSync(file, next);
  chmodSync(file, stat.mode & 0o7777);
  keepTime(file, stat);
  return true;
}

/** pi continues the newest session of the folder it starts in, so the copied sessions have to name the new folder. */
function moveSessions(dir, from, to) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
    const file = join(dir, name);
    const bytes = readFileSync(file);
    const end = bytes.indexOf(10);
    const head = bytes.subarray(0, end < 0 ? bytes.length : end).toString('utf8');
    const next = head.replace(`"cwd":${JSON.stringify(from)}`, `"cwd":${JSON.stringify(to)}`);
    if (next === head) continue;
    const stat = statSync(file);
    writeFileSync(file, Buffer.concat([Buffer.from(next), bytes.subarray(head ? Buffer.byteLength(head) : 0)]), { mode: stat.mode & 0o7777 });
    keepTime(file, stat);
  }
}

const launchctl = (...args) => execFileSync(LAUNCHCTL, args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const loaded = (label) => { try { launchctl('print', `${DOMAIN}/${label}`); return true; } catch { return false; } };

function services() {
  if (!existsSync(AGENTS)) return [];
  return readdirSync(AGENTS).filter((n) => n.endsWith('.plist'))
    .map((name) => ({ label: name.slice(0, -6), file: join(AGENTS, name) }))
    .filter((s) => /\/\.(dori|iyen)(?![\w-])/.test(readFileSync(s.file, 'utf8')));
}

// Messengers stop last and start first, so they are away as briefly as possible.
const stopOrder = (list) => [...list].sort((a, b) => MESSENGER.test(a.label) - MESSENGER.test(b.label));
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function gone(what, done) {
  for (let i = 0; !done(); i++) {
    if (i === 300) throw new Error(`${what} did not stop`);
    pause(100);
  }
}
const pidOf = (label) => { try { return Number(/\bpid = (\d+)/.exec(launchctl('print', `${DOMAIN}/${label}`))?.[1] ?? 0); } catch { return 0; } };
// bootout returns before the old process is gone, and it can still write until then.
function stop(list) {
  for (const s of stopOrder(list)) {
    const pid = pidOf(s.label);
    launchctl('bootout', `${DOMAIN}/${s.label}`);
    gone(s.label, () => !loaded(s.label) && !(pid && alive(pid)));
  }
}
function start(list) {
  const failed = [];
  for (const s of stopOrder(list).reverse()) {
    // bootout returns before the old process is gone, and bootstrap fails until it is.
    for (let attempt = 1; ; attempt++) {
      try { if (!loaded(s.label)) launchctl('bootstrap', DOMAIN, s.file); break; }
      catch (error) {
        if (attempt === 10) { failed.push(`${s.label}: ${String(error.stderr ?? error.message).trim()}`); break; }
        pause(1000);
      }
    }
  }
  if (failed.length) throw new Error(`services did not start:\n${failed.join('\n')}`);
}

function json(file) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } }

/** `background` commands whose runner still lives. A runner keeps writing to the folder it was started with. */
function runningJobs(state) {
  const set = json(join(state, 'config.json'))?.inboxDir;
  const dir = join(set ? set.replace(/^~(?=\/)/, HOME) : join(state, 'state/unified-inbox'), 'jobs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => json(join(dir, n)))
    .filter((job) => job?.state === 'running' && job.pid && runner(job));
}

// A pid can be reused, so the process must also carry the job id.
function runner({ pid, id }) {
  try { return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)]).toString().includes(id); } catch { return false; }
}

// The dispatcher starts a persistent command again, in the folder in use by then. Any other one would be lost.
function preconditions(state, running) {
  const problems = [];
  const lease = json(join(state, 'state/unified-inbox/lead-lease.json'));
  if (lease?.pid && alive(lease.pid)) problems.push(`the lead is running (pid ${lease.pid}); run \`iyen lead stop\` first`);
  const restarts = running.some((s) => s.label.endsWith('.lead-dispatcher'));
  const held = runningJobs(state).filter((job) => !job.persistent || !restarts);
  if (held.length) {
    problems.push(`background commands are running: ${held.map((j) => `${j.id} (${j.note})`).join(', ')}; wait for them or cancel them with \`wakes\``);
  }
  return problems;
}

/** Called with the services down. The records stay "running", so the dispatcher starts these again. */
function stopRunners(state) {
  for (const job of runningJobs(state)) {
    process.kill(-job.pid, 'SIGTERM');
    gone(`background command ${job.id}`, () => !runner(job));
    console.log(`stopped a standing background command, the dispatcher starts it again: ${job.note}`);
  }
}

/**
 * git records a linked worktree and its repository by absolute path in both directions. Points the ones under `base`
 * at each other, after they were copied from `other`.
 */
function repairWorktrees(base, other) {
  const failed = [];
  const repair = (dir, ...paths) => {
    try { execFileSync('git', ['-C', dir, 'worktree', 'repair', ...paths], { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { failed.push(`${dir}: ${String(error.stderr ?? error.message).trim()}`); }
  };
  for (const { rel, type } of walk(base)) {
    if (rel.split('/').at(-1) !== '.git') continue;
    const file = join(base, rel), dir = dirname(file);
    if (type === 'file') {
      const gitdir = /^gitdir: (.+)$/m.exec(readFileSync(file, 'utf8'))?.[1];
      if (!gitdir?.includes('/worktrees/')) continue;
      const here = gitdir.replace(`${other}/`, `${base}/`);
      if (here !== gitdir && existsSync(here)) writeFileSync(file, `gitdir: ${here}\n`);
      repair(dir);
    } else if (type === 'dir' && existsSync(join(file, 'worktrees'))) {
      // A repository that moved while its worktree lies outside both folders.
      for (const name of readdirSync(join(file, 'worktrees'))) {
        const link = join(file, 'worktrees', name, 'gitdir');
        if (!existsSync(link)) continue;
        const tree = dirname(readFileSync(link, 'utf8').trim());
        if (![base, other].some((root) => tree.startsWith(`${root}/`)) && existsSync(tree)) repair(dir, tree);
      }
    }
  }
  if (failed.length) console.error(`git worktrees not repaired:\n${failed.join('\n')}`);
}

function openLanes() {
  const dir = join(OLD, 'state/lanes');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => json(join(dir, n)))
    .filter((lane) => lane?.key && !lane.closedAt && lane.status !== 'closed').map((lane) => lane.key);
}

function survey() {
  const files = [];
  let bytes = 0;
  for (const item of walk(OLD)) {
    if (item.type !== 'dir' && replaced(item.rel)) continue;
    if (item.type === 'file') bytes += statSync(join(OLD, item.rel)).size;
    files.push(item);
  }
  return { files, bytes };
}

// Folders that hold programs and job definitions, the ones only this machine has among them.
const PROGRAMS = [...CODE, 'cron/jobs', 'private'];

/**
 * Copied files that would stop working after the move: a `../` path into code that is not copied, or a mention of
 * .dori that the rewrite leaves (join(home, '.dori'), $H/.dori). The lead fixes them in ~/.dori first.
 */
function broken({ files }) {
  const out = [];
  for (const { rel, type } of files) {
    if (type !== 'file' || LIVE(rel) || VERBATIM.test(rel) || !PROGRAMS.some((dir) => rel.startsWith(`${dir}/`))) continue;
    const text = textOf(join(OLD, rel));
    if (text === null) continue;
    for (const [path] of text.matchAll(/(?<![\w.])\.\.?\/[\w.@/-]*[\w@-]/g)) {
      const target = posix.join(posix.dirname(rel), path);
      if (replaced(target)) out.push(`${rel}: ${path} is code that is not copied`);
    }
    if (/\.dori(?![\w-])/.test(rewrite(text))) out.push(`${rel}: a .dori path the move does not rewrite`);
  }
  return [...new Set(out)];
}

function moveProblems(found, cloned) {
  const problems = preconditions(OLD, services().filter((s) => loaded(s.label)));
  if (!existsSync(OLD)) problems.push(`${OLD} is missing`);
  if (existsSync(NEW)) problems.push(`${NEW} is already there; move it aside first`);
  if (CHECKOUT === OLD) problems.push('run this from the checkout, not from the copy in ~/.dori');
  const stale = broken(found);
  if (stale.length) problems.push(`files that would break after the move:\n  ${stale.join('\n  ')}`);
  const need = needed(found, cloned), have = free();
  if (have < need) problems.push(`not enough disk space: ${need} bytes needed, ${have} free`);
  return problems;
}

function plan(allowLanes) {
  const found = survey(), { files, bytes } = found;
  const cloned = clones();
  const own = files.filter((f) => f.type !== 'dir' && inCode(f.rel) && !LIVE(f.rel)).map((f) => f.rel);
  console.log(`copy ${files.filter((f) => f.type === 'file').length} files, ${bytes} bytes, ${OLD} -> ${NEW}`);
  console.log(cloned ? 'copies are clones: space is needed only for what is written again' : 'copies take their full size');
  console.log(`code the checkout does not hold (copied): ${own.join(', ') || 'none'}`);
  console.log(`services: ${services().map((s) => `${s.label}${loaded(s.label) ? '' : ' (off)'}`).join(', ') || 'none'}`);
  console.log(`other files to edit: ${OUTSIDE().join(', ') || 'none'}`);
  const lanes = openLanes();
  console.log(`open lanes: ${lanes.join(', ') || 'none'}${lanes.length && !allowLanes ? ' (close them, or pass --with-open-lanes)' : ''}`);
  const problems = moveProblems(found, cloned);
  console.log(problems.length ? `not ready:\n${problems.join('\n')}` : 'ready');
}

function move(allowLanes) {
  const problems = moveProblems(survey(), clones());
  const lanes = openLanes();
  // A lane that is already running has the old paths in its brief.
  if (lanes.length && !allowLanes) problems.push(`lanes are open: ${lanes.join(', ')}; close them, or pass --with-open-lanes`);
  if (problems.length) throw new Error(problems.join('\n'));
  const running = services().filter((s) => loaded(s.label));
  const records = join(NEW, 'state/home-move');
  const saved = [];
  let state = [];
  try {
    stop(running);
    const late = preconditions(OLD, running);
    if (late.length) throw new Error(late.join('\n'));
    stopRunners(OLD);
    // Listed only now: a messenger can take a message up to the moment it stops.
    const { files } = survey();
    const times = new Map();
    for (const { rel, type } of files) {
      const from = join(OLD, rel), to = join(NEW, rel);
      if (type === 'dir') mkdirSync(to, { recursive: true, mode: statSync(from).mode & 0o7777 });
      else if (type === 'link') { mkdirSync(dirname(to), { recursive: true }); symlinkSync(rewrite(readlinkSync(from)), to); }
      else { times.set(rel, statSync(from).mtimeMs); copy(from, to); }
    }
    const copied = [...times.keys()];
    const wrong = copied.filter((rel) => sha(join(OLD, rel)) !== sha(join(NEW, rel))
      || (statSync(join(OLD, rel)).mode & 0o7777) !== (statSync(join(NEW, rel)).mode & 0o7777));
    if (wrong.length) throw new Error(`copies differ: ${wrong.join(', ')}`);
    console.log(`copied and compared ${copied.length} files`);
    const edited = copied.filter((rel) => !VERBATIM.test(rel) && edit(join(NEW, rel), rewrite));
    moveSessions(join(NEW, 'pi-lead/sessions'), OLD, NEW);
    console.log(`rewrote paths in ${edited.length} copied files`);
    repairWorktrees(NEW, OLD);
    mkdirSync(records, { recursive: true, mode: 0o700 });
    for (const [i, file] of [...services().map((s) => s.file), ...OUTSIDE()].entries()) {
      const backup = join(records, `${i}.orig`);
      copy(file, backup);
      saved.push({ file, backup });
      edit(file, rewrite);
    }
    state = files.filter((f) => f.type === 'file' && f.rel.startsWith('state/')).map((f) => f.rel);
    writeFileSync(join(records, 'move.json'), JSON.stringify({ at: Date.now(), saved, services: running, state }, null, 1), { mode: 0o600 });
    // Something that is no service may have written while we copied.
    const missed = survey().files.filter((f) => f.type === 'file' && times.get(f.rel) !== statSync(join(OLD, f.rel)).mtimeMs);
    if (missed.length) throw new Error(`written during the copy: ${missed.map((f) => f.rel).join(', ')}`);
    // Written last: from here every program that asks runtime/home.mjs uses ~/.iyen.
    writeFileSync(join(NEW, '.home'), `${new Date().toISOString()}\n`);
    start(running);
  } catch (error) {
    console.error(`move failed, putting ~/.dori back in use: ${error.message}`);
    attempt(() => stop(running.filter((s) => loaded(s.label))));
    // A service that did start may already have taken a message into ~/.iyen.
    if (existsSync(join(NEW, '.home'))) attempt(() => { copyBack(state); repairWorktrees(OLD, NEW); });
    else if (existsSync(NEW)) attempt(() => repairWorktrees(OLD, NEW));
    for (const { file, backup } of saved) attempt(() => copy(backup, file));
    if (existsSync(NEW)) attempt(() => renameSync(NEW, `${NEW}.failed-${Date.now()}`));
    start(running);
    throw error;
  }
  console.log(`moved. services started: ${running.map((s) => s.label).join(', ') || 'none'}`);
  console.log('now: run `iyen lead start` from the checkout and send a test message to each messenger');
}

/** One step of putting things right: its failure is reported and the rest still runs. */
function attempt(step) {
  try { step(); } catch (error) { console.error(`and while recovering: ${error.message}`); }
}

/**
 * Copies what was written in ~/.iyen since the move to ~/.dori. `state` holds the records ~/.dori and ~/.iyen share;
 * the ones copied are added to it, so that a second try also knows them.
 */
function copyBack(state) {
  moveSessions(join(NEW, 'pi-lead/sessions'), NEW, OLD);
  const shared = new Set(state);
  let changed = 0;
  for (const { rel, type } of walk(NEW)) {
    if (rel === '.home' || rel === 'state/home-move' || rel.startsWith('state/home-move/')) continue;
    const from = join(NEW, rel), to = join(OLD, rel);
    if (type === 'link' && !existsSync(to)) { mkdirSync(dirname(to), { recursive: true }); symlinkSync(restore(readlinkSync(from)), to); }
    // Session files had their first line renamed above with their time kept, so only used ones are newer.
    if (type !== 'file' || existsSync(to) && statSync(from).mtimeMs <= statSync(to).mtimeMs) continue;
    // Whole or not at all: a half written file would look newer than its source on a second try.
    const next = `${to}.iyen-back`;
    copy(from, next);
    if (!VERBATIM.test(rel)) edit(next, restore);
    renameSync(next, to);
    if (rel.startsWith('state/') && !shared.has(rel)) { shared.add(rel); state.push(rel); }
    changed++;
  }
  // A record that was taken away after the move (a queue item, a lock) must not come back to life.
  let removed = 0;
  for (const rel of state) {
    if (existsSync(join(NEW, rel)) || !existsSync(join(OLD, rel)) || lstatSync(join(OLD, rel)).isDirectory()) continue;
    const aside = join(OLD, 'state/home-move-removed', relative('state', rel));
    mkdirSync(dirname(aside), { recursive: true });
    renameSync(join(OLD, rel), aside);
    removed++;
  }
  return { changed, removed };
}

function back() {
  const file = join(NEW, 'state/home-move/move.json');
  const record = json(file);
  const home = join(NEW, '.home');
  if (!record || !existsSync(home)) throw new Error('nothing to move back: no finished move in ~/.iyen');
  const running = services().filter((s) => loaded(s.label));
  const problems = preconditions(NEW, running);
  if (problems.length) throw new Error(problems.join('\n'));
  const moved = record.saved.map(({ file }) => ({ file, text: readFileSync(file) }));
  const since = readFileSync(home);
  let done;
  try {
    stop(running);
    const late = preconditions(NEW, running);
    if (late.length) throw new Error(late.join('\n'));
    stopRunners(NEW);
    done = copyBack(record.state);
    repairWorktrees(OLD, NEW);
    for (const { file, backup } of record.saved) copy(backup, file);
    unlinkSync(home);
    done.kept = `${NEW}.reverted-${Date.now()}`;
    renameSync(NEW, done.kept);
  } catch (error) {
    // ~/.iyen is whole and ~/.dori may not be, so stay on ~/.iyen.
    for (const { file, text } of moved) attempt(() => writeFileSync(file, text));
    attempt(() => writeFileSync(home, since));
    attempt(() => moveSessions(join(NEW, 'pi-lead/sessions'), OLD, NEW));
    attempt(() => repairWorktrees(NEW, OLD));
    attempt(() => writeFileSync(file, JSON.stringify(record, null, 1)));
    attempt(() => start(running));
    const up = running.filter((s) => loaded(s.label)).map((s) => s.label);
    throw new Error(`back failed, still on ~/.iyen: ${error.message}\nservices running: ${up.join(', ') || 'none'} (of ${running.length}). Fix the cause and run \`back\` again.`);
  }
  start(running);
  console.log(`back on ~/.dori: ${done.changed} changed files copied back, ${done.removed} removed records set aside in state/home-move-removed.`);
  console.log(`~/.iyen is kept as ${done.kept}. now: run \`iyen lead start\``);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command, ...flags] = process.argv.slice(2);
  const allowLanes = flags.includes('--with-open-lanes');
  try {
    if (command === 'plan') plan(allowLanes);
    else if (command === 'move') move(allowLanes);
    else if (command === 'back') back();
    else throw new Error('usage: home-move.mjs plan | move [--with-open-lanes] | back');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
