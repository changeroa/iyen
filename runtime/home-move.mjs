// Moves the lead's state from ~/.dori to ~/.iyen, and back (IYEN-383). ~/.dori is copied, never removed.
//   node runtime/home-move.mjs plan   what would be copied, rewritten and restarted; changes nothing
//   node runtime/home-move.mjs move   stop the services, copy, compare, point everything at ~/.iyen, start them
//   node runtime/home-move.mjs back   stop them, copy what changed since the move back to ~/.dori, start them on it
// Run it from the checkout, with the lead stopped (`iyen lead stop`).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync,
  statfsSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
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
// Left where they are. git records worktrees by absolute path, so paths into them keep pointing at ~/.dori.
const SKIP = new Set(['worktrees', 'archive', 'backups', 'scratch', 'disabled']);
// Never rewritten: conversations, repositories, key files.
const VERBATIM = /^(pi-lead\/sessions|memory|secrets|src|tools|pi-1\.11\.0|state\/home-move|state\/runtime-drift-repo)(\/|$)|(^|\/)(node_modules|\.git)(\/|$)/;
const OUTSIDE = () => [join(HOME, '.omo/agent/mcp.json'), join(HOME, '.config/iyen/lane-pi.env')].filter(existsSync);
const MESSENGER = /\.(slack|slack-dat|telegram|discord|kakao)$/;

const inCode = (rel) => CODE.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
const replaced = (rel) => inCode(rel) && !LIVE(rel) && existsSync(join(CHECKOUT, rel));
const skipped = (rel) => SKIP.has(rel) || /\.bak($|[-.])/.test(rel.split('/').at(-1));
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every mention of a path under ~/.dori, pointed at the state folder or, for code, at the checkout. */
export function rewrite(text) {
  const from = new RegExp(`(${escape(HOME)}|\\$HOME|\\$\\{HOME\\}|~|__HOME__)/\\.dori(?![\\w-])((?:/[\\w.@-]+)*)`, 'g');
  return text.replace(from, (all, prefix, tail) => {
    const rel = tail.slice(1);
    const bare = rel.replace(/\.+$/, ''); // a sentence's full stop
    if (bare && (skipped(bare) || bare.startsWith('worktrees/'))) return all;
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

const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  const stat = statSync(from);
  // cp keeps the contents out of this process: some state files are large.
  execFileSync('cp', ['-p', from, to]);
  chmodSync(to, stat.mode & 0o7777);
}

function textOf(file) {
  if (statSync(file).size > 8 * 1024 * 1024) return null;
  const bytes = readFileSync(file);
  if (bytes.includes(0)) return null;
  const text = bytes.toString('utf8');
  return Buffer.from(text).equals(bytes) ? text : null;
}

/** Writes new contents and keeps the time, so `back` can tell what changed after the move from what the move changed. */
function edit(file, change) {
  const text = textOf(file);
  if (text === null) return false;
  const next = change(text);
  if (next === text) return false;
  const { atime, mtime, mode } = statSync(file);
  writeFileSync(file, next);
  chmodSync(file, mode & 0o7777);
  utimesSync(file, atime, mtime);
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
    const { atime, mtime, mode } = statSync(file);
    writeFileSync(file, Buffer.concat([Buffer.from(next), bytes.subarray(head ? Buffer.byteLength(head) : 0)]), { mode: mode & 0o7777 });
    utimesSync(file, atime, mtime);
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
const stop = (list) => { for (const s of stopOrder(list)) launchctl('bootout', `${DOMAIN}/${s.label}`); };
function start(list) {
  const failed = [];
  for (const s of stopOrder(list).reverse()) {
    // bootout returns before the old process is gone, and bootstrap fails until it is.
    for (let attempt = 1; ; attempt++) {
      try { if (!loaded(s.label)) launchctl('bootstrap', DOMAIN, s.file); break; }
      catch (error) {
        if (attempt === 10) { failed.push(`${s.label}: ${String(error.stderr ?? error.message).trim()}`); break; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      }
    }
  }
  if (failed.length) throw new Error(`services did not start:\n${failed.join('\n')}`);
}

function json(file) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } }
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function preconditions(state) {
  const problems = [];
  const lease = json(join(state, 'state/unified-inbox/lead-lease.json'));
  if (lease?.pid && alive(lease.pid)) problems.push(`the lead is running (pid ${lease.pid}); run \`iyen lead stop\` first`);
  return problems;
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

function moveProblems(bytes) {
  const problems = preconditions(OLD);
  if (!existsSync(OLD)) problems.push(`${OLD} is missing`);
  if (existsSync(NEW)) problems.push(`${NEW} is already there; move it aside first`);
  if (CHECKOUT === OLD) problems.push('run this from the checkout, not from the copy in ~/.dori');
  const fs = statfsSync(HOME);
  if (fs.bavail * fs.bsize < bytes * 1.1) problems.push(`not enough disk space for ${bytes} bytes`);
  return problems;
}

function plan(allowLanes) {
  const { files, bytes } = survey();
  const own = files.filter((f) => f.type !== 'dir' && inCode(f.rel) && !LIVE(f.rel)).map((f) => f.rel);
  console.log(`copy ${files.filter((f) => f.type === 'file').length} files, ${bytes} bytes, ${OLD} -> ${NEW}`);
  console.log(`code the checkout does not hold (copied): ${own.join(', ') || 'none'}`);
  console.log(`services: ${services().map((s) => `${s.label}${loaded(s.label) ? '' : ' (off)'}`).join(', ') || 'none'}`);
  console.log(`other files to edit: ${OUTSIDE().join(', ') || 'none'}`);
  const lanes = openLanes();
  console.log(`open lanes: ${lanes.join(', ') || 'none'}${lanes.length && !allowLanes ? ' (close them, or pass --with-open-lanes)' : ''}`);
  const problems = moveProblems(bytes);
  console.log(problems.length ? `not ready:\n${problems.join('\n')}` : 'ready');
}

function move(allowLanes) {
  const { files, bytes } = survey();
  const problems = moveProblems(bytes);
  const lanes = openLanes();
  // A lane that is already running has the old paths in its brief.
  if (lanes.length && !allowLanes) problems.push(`lanes are open: ${lanes.join(', ')}; close them, or pass --with-open-lanes`);
  if (problems.length) throw new Error(problems.join('\n'));
  const running = services().filter((s) => loaded(s.label));
  const records = join(NEW, 'state/home-move');
  const saved = [];
  try {
    stop(running);
    for (const { rel, type } of files) {
      const from = join(OLD, rel), to = join(NEW, rel);
      if (type === 'dir') mkdirSync(to, { recursive: true, mode: statSync(from).mode & 0o7777 });
      else if (type === 'link') { mkdirSync(dirname(to), { recursive: true }); symlinkSync(rewrite(readlinkSync(from)), to); }
      else copy(from, to);
    }
    const copied = files.filter((f) => f.type === 'file').map((f) => f.rel);
    const wrong = copied.filter((rel) => sha(join(OLD, rel)) !== sha(join(NEW, rel))
      || (statSync(join(OLD, rel)).mode & 0o7777) !== (statSync(join(NEW, rel)).mode & 0o7777));
    if (wrong.length) throw new Error(`copies differ: ${wrong.join(', ')}`);
    console.log(`copied and compared ${copied.length} files`);
    const edited = copied.filter((rel) => !VERBATIM.test(rel) && edit(join(NEW, rel), rewrite));
    moveSessions(join(NEW, 'pi-lead/sessions'), OLD, NEW);
    console.log(`rewrote paths in ${edited.length} copied files`);
    mkdirSync(records, { recursive: true, mode: 0o700 });
    for (const [i, file] of [...services().map((s) => s.file), ...OUTSIDE()].entries()) {
      const backup = join(records, `${i}.orig`);
      copy(file, backup);
      saved.push({ file, backup });
      edit(file, rewrite);
    }
    writeFileSync(join(records, 'move.json'), JSON.stringify({
      at: Date.now(), saved, services: running, state: files.filter((f) => f.type === 'file' && f.rel.startsWith('state/')).map((f) => f.rel),
    }, null, 1), { mode: 0o600 });
    // Written last: from here every program that asks runtime/home.mjs uses ~/.iyen.
    writeFileSync(join(NEW, '.home'), `${new Date().toISOString()}\n`);
    start(running);
  } catch (error) {
    console.error(`move failed, putting ~/.dori back in use: ${error.message}`);
    try { stop(running.filter((s) => loaded(s.label))); } catch {}
    for (const { file, backup } of saved) copy(backup, file);
    if (existsSync(NEW)) renameSync(NEW, `${NEW}.failed-${Date.now()}`);
    start(running);
    throw error;
  }
  console.log(`moved. services started: ${running.map((s) => s.label).join(', ') || 'none'}`);
  console.log('now: run `iyen lead start` from the checkout and send a test message to each messenger');
}

function back() {
  const records = join(NEW, 'state/home-move/move.json');
  const record = json(records);
  if (!record || !existsSync(join(NEW, '.home'))) throw new Error('nothing to move back: no finished move in ~/.iyen');
  const problems = preconditions(NEW);
  if (problems.length) throw new Error(problems.join('\n'));
  const running = services().filter((s) => loaded(s.label));
  stop(running);
  moveSessions(join(NEW, 'pi-lead/sessions'), NEW, OLD);
  let changed = 0;
  for (const { rel, type } of walk(NEW)) {
    if (type !== 'file' || rel === '.home' || rel.startsWith('state/home-move/')) continue;
    const from = join(NEW, rel), to = join(OLD, rel);
    // Session files had their first line renamed above with their time kept, so only used ones are newer.
    if (existsSync(to) && statSync(from).mtimeMs <= statSync(to).mtimeMs) continue;
    copy(from, to);
    if (!VERBATIM.test(rel)) edit(to, restore);
    changed++;
  }
  // A record that was taken away after the move (a queue item, a lock) must not come back to life.
  let removed = 0;
  for (const rel of record.state) {
    if (existsSync(join(NEW, rel)) || !existsSync(join(OLD, rel)) || lstatSync(join(OLD, rel)).isDirectory()) continue;
    const aside = join(OLD, 'state/home-move-removed', relative('state', rel));
    mkdirSync(dirname(aside), { recursive: true });
    renameSync(join(OLD, rel), aside);
    removed++;
  }
  for (const { file, backup } of record.saved) copy(backup, file);
  unlinkSync(join(NEW, '.home'));
  const kept = `${NEW}.reverted-${Date.now()}`;
  renameSync(NEW, kept);
  start(running);
  console.log(`back on ~/.dori: ${changed} changed files copied back, ${removed} removed records set aside in state/home-move-removed.`);
  console.log(`~/.iyen is kept as ${kept}. now: run \`iyen lead start\``);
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
