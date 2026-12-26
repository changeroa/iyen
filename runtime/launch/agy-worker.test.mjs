import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bin/agy-worker', import.meta.url));

// A fake agy on PATH records the folder it runs in and its arguments.
function fakeAgy(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-worker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = join(dir, 'record.json');
  writeFileSync(join(dir, 'agy'), `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.RECORD, JSON.stringify({ cwd: process.env.PWD, args: process.argv.slice(2) }));
`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, RECORD: record };
  // Run as the file itself, so the executable bit and the shebang are tested too.
  return { dir, run: (...args) => spawnSync(script, args, { encoding: 'utf8', env }),
    ran: () => existsSync(record), read: () => JSON.parse(readFileSync(record, 'utf8')) };
}

for (const name of ['with "quotes"', 'with\\backslash', 'both \\" of "them\\', 'with a space']) {
  test(`agy-worker trusts exactly its folder: ${JSON.stringify(name)}`, t => {
    const agy = fakeAgy(t);
    const folder = join(agy.dir, name);
    mkdirSync(folder);
    const prompt = '. Read the brief at /tmp/a b.md in full; say "done" \\ $HOME';
    const result = agy.run(folder, prompt, 'second word');
    assert.equal(result.status, 0, result.stderr);
    const { cwd, args } = agy.read();
    assert.equal(cwd, folder);
    assert.deepEqual([args[0], args[1], ...args.slice(3)],
      ['--dangerously-skip-permissions', '--settings', '-i', prompt, 'second word']);
    assert.deepEqual(JSON.parse(args[2]), { trustedWorkspaces: [cwd] });
  });
}

test('agy-worker starts no agy without a folder it can enter', t => {
  const agy = fakeAgy(t);
  for (const args of [[], [''], [join(agy.dir, 'missing'), 'prompt'], [join(agy.dir, 'agy'), 'prompt']]) {
    assert.notEqual(agy.run(...args).status, 0, JSON.stringify(args));
    assert.ok(!agy.ran());
  }
});
