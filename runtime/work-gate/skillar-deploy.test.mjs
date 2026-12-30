import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const script = join(import.meta.dirname, '../../bin/skillar-deploy.sh'), sha = 'a'.repeat(40);
// gh를 흉내 냅니다. run 목록은 workflow를 띄운 뒤에 새 번호가 생깁니다.
const gh = `#!/bin/bash
echo "$*" >> "$WORLD/calls"
case "$1 $2" in
  "api repos/IYENTeam/skillar/commits/main") cat "$WORLD/head" ;;
  "run list") echo 100; [ -e "$WORLD/sent" ] && cat "$WORLD/new" ;;
  "workflow run") touch "$WORLD/sent" ;;
  "run watch") exit "$(cat "$WORLD/result")" ;;
esac
exit 0
`;
function deploy(t, {head = sha, created = '101', result = 0} = {}) {
  const world = mkdtempSync(join(tmpdir(), 'skillar-deploy-'));
  t.after(() => rmSync(world, {recursive: true, force: true}));
  writeFileSync(join(world, 'gh'), gh); chmodSync(join(world, 'gh'), 0o755);
  writeFileSync(join(world, 'head'), head); writeFileSync(join(world, 'new'), created); writeFileSync(join(world, 'result'), String(result));
  let code = 0;
  try {
    execFileSync(script, ['mcp', sha], {env: {...process.env, PATH: `${world}:${process.env.PATH}`, WORLD: world,
      WORK_GATE_CONFIG: join(world, 'none'), SKILLAR_DEPLOY_POLLS: '2', SKILLAR_DEPLOY_POLL_SECONDS: '0'}, stdio: 'pipe'});
  } catch (error) { code = error.status; }
  return {code, calls: existsSync(join(world, 'calls')) ? readFileSync(join(world, 'calls'), 'utf8') : ''};
}

test('main의 커밋이면 배포를 띄우고 그 run의 결과를 종료 코드로 냅니다', t => {
  const ok = deploy(t);
  assert.equal(ok.code, 0);
  assert.match(ok.calls, /workflow run deploy\.yml .*-f target=mcp/);
  assert.match(ok.calls, /run watch 101 .*--exit-status/);
  assert.notEqual(deploy(t, {result: 1}).code, 0);
});

test('main이 다른 커밋이면 띄우지 않습니다', t => {
  const other = deploy(t, {head: 'b'.repeat(40)});
  assert.equal(other.code, 1);
  assert.doesNotMatch(other.calls, /workflow run/);
});

test('띄운 run을 하나로 찾지 못하면 성공으로 끝내지 않습니다', t => {
  for (const created of ['', '101\n102']) {
    const lost = deploy(t, {created});
    assert.equal(lost.code, 1);
    assert.doesNotMatch(lost.calls, /run watch/);
  }
});
