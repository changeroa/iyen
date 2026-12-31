import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
const exec = promisify(execFile), wrapper = new URL('../bin/hc-oracle', import.meta.url).pathname;
async function fixture(t, {sshDir = true, master = true, commandCode = 0} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'hc-oracle-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const bin = join(home, 'bin'), log = join(home, 'calls');
  await mkdir(bin); if (sshDir) await mkdir(join(home, '.ssh'));
  await writeFile(join(bin, 'ssh'), `#!${process.execPath}
    const fs = require('node:fs');
    const a = process.argv.slice(2);
    fs.appendFileSync(process.env.CALLS, JSON.stringify(a)+'\\n');
    if(a.includes('-O')) process.exit(1);
    if(a.includes('-fNT')) process.exit(Number(process.env.MASTER_CODE));
    if(process.env.DECODE === '1') require('node:child_process').execFileSync('/bin/bash', ['-c', a.at(-1)], {stdio:'inherit'});
    process.exit(Number(process.env.COMMAND_CODE));
  `);
  await chmod(join(bin, 'ssh'), 0o755);
  return {home, env: {HOME: home, PATH: `${bin}:${process.env.PATH}`, CALLS: log,
    MASTER_CODE: master ? '0' : '255', COMMAND_CODE: String(commandCode)},
    calls: async () => (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)};
}
test('multiplex connection reuses a master, preserves defaults and shell argument boundaries', async (t) => {
  const f = await fixture(t);
  const result = join(f.home, 'args.json'), remote = join(f.home, 'bin', 'remote tool');
  await writeFile(remote, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(result)}, JSON.stringify(process.argv.slice(2)));\n`);
  await chmod(remote, 0o755);
  const args = ['exec', '--on', 'jomarchy', '--', 'echo', "quote' and space", '$(touch SHOULD_NOT_EXIST)', ''];
  await exec('/bin/bash', [wrapper, ...args], {env: {...f.env, HC_ORACLE_COMMAND: remote, DECODE: '1'}});
  assert.deepEqual(JSON.parse(await readFile(result, 'utf8')), args);
  const calls = await f.calls();
  assert.equal(calls.length, 3);
  assert.ok(calls[1].includes('ControlMaster=auto'));
  assert.ok(calls[1].includes('ControlPersist=15m'));
  assert.ok(calls[2].includes('ControlMaster=no'));
  assert.ok(calls[2].some(a => a === `ControlPath=${f.home}/.ssh/cm-hc-%C`));
  assert.equal(calls[2].at(-2), 'oracle-1');
  assert.ok(calls.every(a => a.includes('ConnectTimeout=10')));
});
test('missing socket directory or failed master setup uses a fresh connection once', async (t) => {
  for (const options of [{sshDir: false}, {master: false}]) {
    const f = await fixture(t, options);
    await exec('/bin/bash', [wrapper, 'ls'], {env: {...f.env, HC_ORACLE_HOST: 'other-host'}});
    const calls = await f.calls(), work = calls.filter(a => a.includes('-T'));
    assert.equal(work.length, 1);
    assert.equal(work[0].at(-2), 'other-host');
    assert.equal(work[0].at(-1), "'herdr-core' 'ls'");
    assert.ok(work[0].includes('ControlPath=none'));
    assert.ok(work[0].includes('ControlMaster=no'));
  }
});
test('a failed actual command is not replayed and preserves its exit code', async (t) => {
  const f = await fixture(t, {commandCode: 255});
  await assert.rejects(exec('/bin/bash', [wrapper, 'send', 't1', 'once'], {env: f.env}), {code: 255});
  assert.equal((await f.calls()).filter(a => a.includes('-T')).length, 1);
});
