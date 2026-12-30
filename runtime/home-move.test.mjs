// A rehearsal of the move and the way back on a made-up home, with a stand-in for launchctl.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./home-move.mjs', import.meta.url));

async function world(t) {
  const home = await mkdtemp(join(tmpdir(), 'iyen-move-'));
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
bootout) grep -vx "\${2##*/}" "$s" > "$s.n"; mv "$s.n" "$s" ;;
bootstrap) l=$(basename "$3" .plist); if [ -f "$HOME/refuse" ] && grep -q '\\.iyen' "$3"; then exit 5; fi; echo "$l" >> "$s" ;;
esac
`, 0o755);
  await put('loaded', 'com.iyen.dori.lead-dispatcher\n');
  const run = (...args) => exec(process.execPath, [script, ...args], { env: { ...process.env, HOME: home, IYEN_CHECKOUT: checkout, IYEN_LAUNCHCTL: join(home, 'launchctl') } });
  const read = (path) => readFile(join(home, path), 'utf8');
  return { home, checkout, plist, put, run, read };
}

test('move copies, points at ~/.iyen and the checkout, and leaves ~/.dori as it was', async (t) => {
  const { home, checkout, plist, run, read } = await world(t);
  await run('move');
  assert.equal(await read('.iyen/config.json'), `{"stateDir":"~/.iyen/state","inbox":"${checkout}/bin/inbox","tree":"${home}/.dori/worktrees/a"}`);
  assert.equal((await stat(join(home, '.iyen/slack-user.token'))).mode & 0o777, 0o600);
  assert.equal(await read('.iyen/runtime/LEAD.md'), `read ${home}/.iyen/runtime/LEAD.md\n`);
  assert.equal(await read('.iyen/bin/only-here'), 'x');
  await assert.rejects(read('.iyen/runtime/lead-dispatcher.mjs'));
  await assert.rejects(read('.iyen/worktrees/a/file'));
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
