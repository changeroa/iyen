// The `work` command as this gate uses it. Every answer that is not a clear yes comes back as {error, text}.
import {spawnSync} from 'node:child_process';

export function workCommand(bin, timeout) {
  return (...args) => {
    const run = spawnSync(bin, args, {encoding: 'utf8', timeout, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe']});
    if (run.error) return {error: 'OFFLINE', text: run.error.code === 'ENOENT' ? `${bin} 명령이 없음` : `work ${args[0]} 이(가) 답하지 않음`};
    let answer;
    try { answer = JSON.parse(run.stdout); } catch { /* handled below */ }
    if (answer && typeof answer === 'object') {
      if (answer.error) return {...answer, error: String(answer.error), text: String(answer.text ?? answer.detail ?? answer.message ?? answer.why ?? answer.reason ?? answer.until ?? '')};
      if (run.status === 0) return answer;
    }
    const said = /^([A-Z][A-Z_]+)(?::\s*(.*))?$/m.exec(`${run.stderr}\n${run.stdout}`);
    return said ? {error: said[1], text: said[2] ?? ''} : {error: 'WORK_FAILED', text: `work ${args[0]} 종료 ${run.status ?? run.signal}`};
  };
}

const MEANING = [
  [/^missing:/, '이 커밋에 통과 판정이 없음'], [/^head_moved:/, '판정이나 검사를 받은 커밋이 병합할 커밋과 다름'],
  [/^ci:.*다른 커밋/, 'CI가 다른 커밋의 것'], [/^ci:failure/, 'CI 실패'], [/^ci:/, 'CI가 아직 성공이 아님'], [/^(HELD|held:)/, '보류 중'],
  [/^BUSY/, '자리를 쓰는 중'], [/^lease_lost/, '자리를 잃음'], [/^deploy_unknown:/, '이 대상에 결과를 모르는 배포가 있음'], [/^OFFLINE/, 'DB에 닿지 않음'], [/^RESULT_UNKNOWN/, '결과를 확인하기 전에는 다시 실행하지 않음'],
  [/^ALREADY_DONE: eff:deploy:/, '이 대상에 이미 배포된 커밋'], [/^(already_merged|ALREADY_DONE)/, '이미 병합됨'], [/^closed/, '닫힌 PR'], [/^unknown_change/, 'DB가 모르는 PR'], [/^no_policy:/, '통과 기준이 정해지지 않은 저장소'],
  [/^sha_not_merged_in_this_repo/, '이 저장소에 병합된 커밋이 아님'], [/^unknown_deploy_target/, 'DB에 없는 배포 대상'],
];
export const explain = reason => {
  const found = MEANING.find(([pattern]) => pattern.test(reason));
  return found ? `${found[1]} (${reason})` : reason;
};
