// Hourly Dori self-check. Prints an owner alert or NO_REPLY.
// Alerts only when the problem set changes or a known problem is still open after 24 h.
import {iyenHome} from '../../runtime/home.mjs';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const STATE = iyenHome()+'/cron/state/heartbeat-iyen.json';
const env = {...process.env, DORI_CONFIG: iyenHome()+'/config.json'};
const sh = (cmd, args) => { try { return execFileSync(cmd, args, {encoding: 'utf8', timeout: 60000, env, stdio: ['ignore', 'pipe', 'pipe']}); } catch (e) { return 'ERROR ' + (e.stdout ?? '') + e.message; } };
const problems = [];
// 1. host guard (load, memory, disk, pane count) and stopped agent panes
for (const l of sh('/Users/iyen/.bun/bin/dori', ['guard']).split('\n')) if (/ALERT|ERROR/.test(l)) problems.push('호스트: ' + l.replace('HOST_GUARD ', ''));
for (const l of sh('/Users/iyen/.bun/bin/dori', ['dead-panes']).split('\n')) if (/DEAD_PANE|ERROR|WARN/.test(l)) problems.push('pane: ' + l);
// 2. Dori LaunchAgents must be running
const uid = String(process.getuid());
for (const label of ['com.iyen.dori.slack', 'com.iyen.dori.discord', 'com.iyen.dori.watch']) {
  const out = sh('/bin/launchctl', ['print', `gui/${uid}/${label}`]);
  if (!/\bpid = \d+/.test(out)) problems.push(`서비스 ${label} 실행 중 아님`);
}
// 3. adapter health heartbeats
for (const [name, f] of [['slack', iyenHome()+'/state/slack-health.json'], ['discord', iyenHome()+'/state/discord/discord-health.json']]) {
  try {
    const h = JSON.parse(readFileSync(f, 'utf8'));
    const at = Date.parse(h.heartbeatAt ?? h.updatedAt ?? 0);
    if (h.connected === false) problems.push(`${name} 어댑터 연결 끊김 (${h.error ?? '오류 없음'})`);
    if (!(Date.now() - at < 15 * 60e3)) problems.push(`${name} 어댑터 heartbeat 15분 넘게 멈춤 (${h.heartbeatAt ?? h.updatedAt})`);
    if (h.blockedEvent) problems.push(`${name} 어댑터에 막힌 이벤트 있음`);
  } catch (e) { problems.push(`${name} 상태 파일 읽기 실패: ${e.message}`); }
}
// 4. other scheduled jobs: last recorded failure
for (const f of sh('/bin/ls', [iyenHome()+'/cron/state']).split('\n').filter(n => n.endsWith('.last.json'))) {
  try { const j = JSON.parse(readFileSync(iyenHome()+'/cron/state/' + f, 'utf8')); if (j.status === 'fail' && j.job !== 'heartbeat-iyen') problems.push(`정기 작업 ${j.job} 최근 실패: ${j.detail}`); } catch {}
}
if (process.env.HEARTBEAT_TEST) { console.log('[이연이 heartbeat] 수동 실행 시험이에요(실제 문제 아님). 점검 결과: ' + (problems.length ? problems.join(' / ') : '문제 없음')); process.exit(0); }
const prev = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {};
const key = JSON.stringify([...problems].sort());
const now = Date.now();
const due = problems.length && (key !== prev.key || now - (prev.at ?? 0) >= 864e5);
writeFileSync(STATE, JSON.stringify({key, at: due ? now : (key === prev.key ? prev.at ?? 0 : 0), checkedAt: new Date().toISOString(), problems}) + '\n');
if (due) console.log('[이연이 heartbeat] 점검에서 문제를 찾았어요.\n' + problems.map(p => '• ' + p).join('\n'));
else if (!problems.length && prev.key && prev.key !== '[]') console.log('[이연이 heartbeat] 이전에 알린 문제가 모두 해소됐어요.');
else console.log('NO_REPLY');
