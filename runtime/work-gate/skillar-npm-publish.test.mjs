import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const script = join(import.meta.dirname, '../../bin/skillar-npm-publish.sh');
// npm·ssh를 흉내 냅니다. 레지스트리의 답은 "registry" 파일이고, 없으면 그 판이 없는 것입니다.
const npm = `#!/bin/bash
case "$1" in
  pack) echo '[{"integrity":"sha512-here"}]' ;;
  view) [ -e "$WORLD/down" ] && exit 1
        [ -e "$WORLD/registry" ] || { echo '{"error":{"code":"E404"}}'; exit 1; }
        if [ -e "$WORLD/array" ]; then printf '[\\n  "%s"\\n]\\n' "$(cat "$WORLD/registry")"; else printf '"%s"\\n' "$(cat "$WORLD/registry")"; fi ;;
  publish) [ -e "$WORLD/after" ] && cp "$WORLD/after" "$WORLD/registry" ;;
  *) echo x ;;
esac
`;
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'skillar-publish-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const [name, body] of [['npm', npm], ['ssh', '#!/bin/sh\necho token\n']]) { writeFileSync(join(dir, name), body); chmodSync(join(dir, name), 0o755); }
  const local = join(dir, 'src/local');
  mkdirSync(local, {recursive: true});
  writeFileSync(join(local, 'package.json'), '{"name":"skillar","version":"9.9.9"}');
  mkdirSync(join(dir, '.config/op-claw'), {recursive: true});
  writeFileSync(join(dir, '.config/op-claw/1password.env'), 'OP_SERVICE_ACCOUNT_TOKEN=fake\n');
  const env = {...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}`, WORLD: dir, SKILLAR_VERIFY_POLL_SECONDS: '0',
    WORK_GATE_CONFIG: join(dir, 'gate.json'), WORK_BIN: 'false'};
  return {dir, local, env};
}
const verify = ({local, env}) => {
  try { execFileSync(script, ['--verify'], {cwd: local, env, stdio: 'pipe'}); return 0; } catch (error) { return error.status; }
};

test('레지스트리의 판이 폴더를 싼 것과 같으면 0, 없거나 다르면 1, 읽지 못하면 2', t => {
  const w = world(t);
  assert.equal(verify(w), 1);
  writeFileSync(join(w.dir, 'registry'), 'sha512-other');
  assert.equal(verify(w), 1);
  writeFileSync(join(w.dir, 'registry'), 'sha512-here');
  assert.equal(verify(w), 0);
  writeFileSync(join(w.dir, 'down'), '');
  assert.equal(verify(w), 2);
});

test('npm 12처럼 배열로 답해도 같음과 다름을 가립니다', t => {
  const w = world(t);
  writeFileSync(join(w.dir, 'array'), '');
  writeFileSync(join(w.dir, 'registry'), 'sha512-other');
  assert.equal(verify(w), 1);
  writeFileSync(join(w.dir, 'registry'), 'sha512-here');
  assert.equal(verify(w), 0);
});

test('문지기를 거친 게시는 레지스트리를 본 결과를 적습니다', t => {
  for (const [after, outcome] of [['sha512-here', 'confirmed'], ['sha512-other', 'unknown']]) {
    const w = world(t);
    const git = (...args) => execFileSync('git', ['-C', w.local, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {stdio: 'pipe'});
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x');
    writeFileSync(join(w.dir, 'gate.json'), '{"mode":"shadow"}');
    writeFileSync(join(w.dir, 'after'), after);
    execFileSync(script, [join(w.dir, 'src')], {env: w.env, stdio: 'pipe'});
    assert.equal(JSON.parse(readFileSync(join(w.dir, 'gate.jsonl'), 'utf8').trim().split('\n').at(-1)).outcome, outcome);
  }
});
