// A rehearsal of the move and the way back on a made-up home, with a stand-in for launchctl.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, statfs, truncate, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./home-move.mjs', import.meta.url));

async function world(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'iyen-move-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const checkout = join(home, 'work/iyen-live');
  const put = async (path, text, mode = 0o644) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), text);
    await chmod(join(home, path), mode);
  };
  await put('work/iyen-live/runtime/lead-dispatcher.mjs', '');
  await put('work/iyen-live/bin/inbox', '');
  await put('.dori/runtime/lead-dispatcher.mjs', 'old code');
  await put('.dori/runtime/LEAD.md', `read ${home}/.dori/runtime/LEAD.md\n`);
  await put('.dori/bin/inbox', 'old');
  await put('.dori/bin/only-here', 'x', 0o755);
  await put('.dori/config.json', `{"stateDir":"~/.dori/state","inbox":"${home}/.dori/bin/inbox","tree":"${home}/.dori/worktrees/a"}`, 0o600);
  await put('.dori/slack-user.token', 'secret', 0o600);
  await put('.dori/worktrees/a/file', 'x');
  await put('.dori/state/unified-inbox/one.json', `{"path":"${home}/.dori/state/unified-inbox/one.json","status":"pending"}`);
  await put('.dori/state/unified-inbox/two.json', '{"status":"pending"}');
  await put('.dori/pi-lead/sessions/s.jsonl', `{"type":"session","cwd":"${home}/.dori"}\n{"text":"${home}/.dori/x"}\n`);
  const plist = `<string>${home}/.dori/runtime/lead-dispatcher.mjs</string><string>${home}/.dori/state/d.log</string>`;
  await put('Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist', plist);
  // Keeps which labels are loaded; bootstrap of a label named in `refuse` fails.
  await put('launchctl', `#!/bin/bash
s="$HOME/loaded"
case $1 in
print) grep -qx "\${2##*/}" "$s" ;;
bootout) [ ! -f "$HOME/arriving" ] || mv "$HOME/arriving" "$HOME/.dori/state/unified-inbox/late.json"
  [ ! -f "$HOME/unreadable" ] || chmod 000 "$HOME/.iyen/state/unified-inbox/new.json"
  grep -vx "\${2##*/}" "$s" > "$s.n"; mv "$s.n" "$s" ;;
bootstrap) l=$(basename "$3" .plist); if [ -f "$HOME/refuse" ] && grep -q '\\.iyen' "$3"; then exit 5; fi; echo "$l" >> "$s" ;;
esac
`, 0o755);
  await put('loaded', 'com.iyen.dori.lead-dispatcher\n');
  const env = { ...process.env, HOME: home, IYEN_CHECKOUT: checkout, IYEN_LAUNCHCTL: join(home, 'launchctl') };
  const run = (...args) => exec(process.execPath, [script, ...args], { env });
  const read = (path) => readFile(join(home, path), 'utf8');
  return { home, checkout, plist, env, put, run, read };
}

test('move copies, points at ~/.iyen and the checkout, and leaves ~/.dori as it was', async (t) => {
  const { home, checkout, plist, run, read } = await world(t);
  await run('move');
  assert.equal(await read('.iyen/config.json'), `{"stateDir":"~/.iyen/state","inbox":"${checkout}/bin/inbox","tree":"${home}/.iyen/worktrees/a"}`);
  assert.equal((await stat(join(home, '.iyen/slack-user.token'))).mode & 0o777, 0o600);
  assert.equal(await read('.iyen/runtime/LEAD.md'), `read ${home}/.iyen/runtime/LEAD.md\n`);
  assert.equal(await read('.iyen/bin/only-here'), 'x');
  await assert.rejects(read('.iyen/runtime/lead-dispatcher.mjs'));
  assert.equal(await read('.iyen/worktrees/a/file'), 'x');
  assert.equal(await read('.iyen/pi-lead/sessions/s.jsonl'), `{"type":"session","cwd":"${home}/.iyen"}\n{"text":"${home}/.dori/x"}\n`);
  assert.equal(await read('Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist'),
    `<string>${checkout}/runtime/lead-dispatcher.mjs</string><string>${home}/.iyen/state/d.log</string>`);
  assert.equal(await read('loaded'), 'com.iyen.dori.lead-dispatcher\n');
  assert.ok(await read('.iyen/.home'));
  assert.equal(await read('.dori/config.json').then((s) => s.includes('~/.dori/state')), true);
  assert.notEqual(plist, await read('Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist'));
});

test('back brings what was written after the move to ~/.dori and restores the services', async (t) => {
  const { home, plist, put, run, read } = await world(t);
  await run('move');
  await new Promise((resolve) => setTimeout(resolve, 20));
  await put('.iyen/state/unified-inbox/one.json', `{"path":"${home}/.iyen/state/unified-inbox/one.json","status":"done"}`);
  await put('.iyen/state/unified-inbox/new.json', '{"status":"pending"}');
  await unlink(join(home, '.iyen/state/unified-inbox/two.json'));
  await run('back');
  assert.equal(await read('.dori/state/unified-inbox/one.json'), `{"path":"${home}/.dori/state/unified-inbox/one.json","status":"done"}`);
  assert.equal(await read('.dori/state/unified-inbox/new.json'), '{"status":"pending"}');
  await assert.rejects(read('.dori/state/unified-inbox/two.json'));
  assert.equal(await read('.dori/state/home-move-removed/unified-inbox/two.json'), '{"status":"pending"}');
  assert.equal(await read('Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist'), plist);
  assert.equal(await read('.dori/runtime/lead-dispatcher.mjs'), 'old code');
  assert.equal(await read('.dori/pi-lead/sessions/s.jsonl'), `{"type":"session","cwd":"${home}/.dori"}\n{"text":"${home}/.dori/x"}\n`);
  assert.equal(await read('loaded'), 'com.iyen.dori.lead-dispatcher\n');
  assert.ok((await readdir(home)).some((n) => n.startsWith('.iyen.reverted-')));
});

test('a service that does not start puts everything back on ~/.dori', async (t) => {
  const { home, plist, put, run, read } = await world(t);
  await put('refuse', '');
  await assert.rejects(run('move'), /did not start/);
  assert.equal(await read('Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist'), plist);
  assert.equal(await read('loaded'), 'com.iyen.dori.lead-dispatcher\n');
  await assert.rejects(stat(join(home, '.iyen')));
});

test('a running lead or an open lane stops the move before anything changes', async (t) => {
  const { home, put, run, read } = await world(t);
  await put('.dori/state/unified-inbox/lead-lease.json', JSON.stringify({ pid: process.pid }));
  await assert.rejects(run('move'), /lead is running/);
  await unlink(join(home, '.dori/state/unified-inbox/lead-lease.json'));
  await put('.dori/state/lanes/a.json', '{"key":"a","status":"working"}');
  await assert.rejects(run('move'), /lanes are open: a/);
  await assert.rejects(stat(join(home, '.iyen')));
  assert.equal(await read('loaded'), 'com.iyen.dori.lead-dispatcher\n');
});

test('a private job that would break after the move stops it, and one using IYEN_CODE does not', async (t) => {
  const { home, put, run } = await world(t);
  await put('work/iyen-live/cron/lib/gate.mjs', '');
  await put('.dori/cron/lib/gate.mjs', '');
  await put('.dori/cron/jobs/mine/gate', "import '../../lib/gate.mjs';\n");
  await put('.dori/cron/lib/own/run.mjs', "join(home, '.dori/state')\n");
  await assert.rejects(run('move'), /cron\/jobs\/mine\/gate: \.\.\/\.\.\/lib\/gate\.mjs[^]*cron\/lib\/own\/run\.mjs: a \.dori path/);
  await assert.rejects(stat(join(home, '.iyen')));
  await put('.dori/cron/jobs/mine/gate', 'await import(`${process.env.IYEN_CODE}/cron/lib/gate.mjs`);\n');
  await put('.dori/cron/lib/own/run.mjs', 'join(process.env.IYEN_DIR, "state")\n');
  await run('move');
});

test('a message taken while the services stop is moved too', async (t) => {
  const { put, run, read } = await world(t);
  await put('arriving', '{"status":"pending"}');
  await run('move');
  assert.equal(await read('.iyen/state/unified-inbox/late.json'), '{"status":"pending"}');
});

test('a back that fails midway stays on ~/.iyen with the services up, and can be run again', async (t) => {
  const { home, checkout, put, run, read } = await world(t);
  await run('move');
  await new Promise((resolve) => setTimeout(resolve, 20));
  await put('.iyen/state/unified-inbox/new.json', '{"status":"pending"}');
  await put('unreadable', '');
  await assert.rejects(run('back'), /back failed, still on ~\/\.iyen[\s\S]*lead-dispatcher \(of 1\)/);
  assert.equal(await read('loaded'), 'com.iyen.dori.lead-dispatcher\n');
  assert.ok((await read('Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist')).includes(checkout));
  assert.ok(await read('.iyen/.home'));
  await unlink(join(home, 'unreadable'));
  await chmod(join(home, '.iyen/state/unified-inbox/new.json'), 0o644);
  await run('back');
  assert.equal(await read('.dori/state/unified-inbox/new.json'), '{"status":"pending"}');
});

test('a background command that runs once stops the move; a standing one is stopped for the dispatcher to restart', async (t) => {
  const { home, put, run, read } = await world(t);
  const id = '11111111-2222-3333-4444-555555555555';
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', id], { detached: true, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const ended = new Promise((resolve) => child.once('exit', resolve));
  const job = { id, note: 'watch', state: 'running', pid: child.pid, persistent: false };
  await put(`.dori/state/unified-inbox/jobs/${id}.json`, JSON.stringify(job));
  await assert.rejects(run('move'), /background commands are running: 11111111/);
  await assert.rejects(stat(join(home, '.iyen')));
  await put(`.dori/state/unified-inbox/jobs/${id}.json`, JSON.stringify({ ...job, persistent: true }));
  await run('move');
  await ended;
  assert.equal(JSON.parse(await read(`.iyen/state/unified-inbox/jobs/${id}.json`)).state, 'running');
});

test('git worktrees follow the move and the way back', async (t) => {
  const { home, run } = await world(t);
  const git = async (dir, ...args) => (await exec('git', ['-C', join(home, dir), ...args])).stdout.trim();
  await mkdir(join(home, 'repo'), { recursive: true });
  await git('repo', 'init', '-q');
  await git('repo', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
  await git('repo', 'worktree', 'add', '-q', join(home, '.dori/worktrees/b'), '-b', 'b');
  const listed = async () => (await git('repo', 'worktree', 'list', '--porcelain')).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
  await run('move');
  assert.ok((await listed()).some((path) => path.endsWith('/.iyen/worktrees/b')));
  assert.equal(await git('.iyen/worktrees/b', 'branch', '--show-current'), 'b');
  await run('back');
  assert.ok((await listed()).some((path) => path.endsWith('/.dori/worktrees/b')));
  assert.equal(await git('.dori/worktrees/b', 'branch', '--show-current'), 'b');
});

test('a way back with nothing new copies nothing, so copies keep their times', async (t) => {
  const { home, run } = await world(t);
  const then = new Date('2026-01-02T03:04:05.678Z');
  await utimes(join(home, '.dori/state/unified-inbox/two.json'), then, then);
  await run('move');
  assert.equal(Math.floor((await stat(join(home, '.iyen/state/unified-inbox/two.json'))).mtimeMs / 1000), Math.floor(then / 1000));
  assert.match((await run('back')).stdout, / 0 changed files copied back/);
});

test('less space than the files is enough only when a trial copy took none', async (t) => {
  const { home, env, put } = await world(t);
  // A sparse file larger than the free space: copying it in full could not fit.
  const { bavail, bsize } = await statfs(home);
  await put('.dori/worktrees/a/huge', '');
  await truncate(join(home, '.dori/worktrees/a/huge'), bavail * bsize * 2);
  const plan = async (cp) => (await exec(process.execPath, [script, 'plan'], { env: { ...env, IYEN_CP: join(home, cp) } })).stdout;
  // Stand-ins for `cp -c`: one shares the contents, the other quietly copies them.
  await put('cloning', '#!/bin/sh\nln "$3" "$4"\n', 0o755);
  await put('copying', '#!/bin/sh\nshift\nexec cp "$@"\n', 0o755);
  assert.match(await plan('cloning'), /copies are clones[\s\S]*\nready/);
  assert.match(await plan('copying'), /full size[\s\S]*not enough disk space/);
});

test('installing a LaunchAgent again after the move gives what the move wrote, and before it names ~/.dori', async (t) => {
  const { home, checkout, env, put, run, read } = await world(t);
  await put('source.plist', '<string>__HOME__/.dori/runtime/lead-dispatcher.mjs</string><string>__HOME__/.dori/state/d.log</string>');
  const render = async () => (await exec(process.execPath, [fileURLToPath(new URL('./plist.mjs', import.meta.url)), join(home, 'source.plist')], { env })).stdout;
  assert.equal(await render(), `<string>${home}/.dori/runtime/lead-dispatcher.mjs</string><string>${home}/.dori/state/d.log</string>`);
  await run('move');
  assert.equal(await render(), await read('Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist'));
  assert.ok((await render()).includes(`${checkout}/runtime/`));
});
