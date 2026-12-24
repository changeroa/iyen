import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {isPastDue, isResult, latestEtas, reportOverdue, withoutSessionLine} from './bot-overdue-eta.mjs';

const T0 = 1797000000;
const post = (minute, text, user = 'UDEV') => ({user, ts: `${T0 + minute * 60}.000000`, text});
const eta = (...messages) => latestEtas(messages).UDEV;
const pastDue = (messages, minute) => isPastDue(eta(...messages), T0 + minute * 60);
const start = post(0, '착수: 알림 수정 / 예상 10분');
const delay = post(8, '지연: 예상 10분보다 CI가 오래 걸립니다 / 예상 20분');

test('a real start notice sets the deadline', () => {
 assert.deepEqual(eta(start), {ts: T0, min: 10, delayed: false, done: false});
 assert.deepEqual(eta(post(0, '<@UPLAN> 착수합니다. 예상 10분')), {ts: T0, min: 10, delayed: false, done: false});
 assert.equal(pastDue([start], 10), false);
 assert.equal(pastDue([start], 11), true);
 assert.equal(isPastDue(eta(start), T0 + 11 * 60, 120), false);
});

test('quoted or cited notices set no deadline', () => {
 for (const text of [
  '&gt; 착수: 알림 수정 / 예상 10분',
  '&gt; 지연: CI 대기 / 예상 20분',
  '개발의 "착수: 알림 수정 / 예상 10분" 글을 확인했습니다.',
  '16:57 지연 알림의 ‘예상 8분’을 적용해 다시 확인합니다.',
  '확인했습니다.\n지연: CI 대기 / 예상 20분',
 ]) assert.equal(eta(post(0, text)), undefined, text);
});

test('a result post stops the alert, before or after a delay', () => {
 const result = minute => post(minute, '수정했습니다.');
 assert.equal(pastDue([start, result(5)], 60), false);
 assert.equal(pastDue([start, delay, result(20)], 60), false);
 assert.equal(pastDue([start, post(5, '확인했습니다.', 'UPLAN')], 60), true);
});

test('a delay-only post renews the deadline from its own time and is not a result', () => {
 assert.deepEqual(eta(start, delay), {ts: T0 + 8 * 60, min: 20, delayed: true, done: false});
 assert.equal(pastDue([start, delay], 28), false);
 assert.equal(pastDue([start, delay], 29), true);
});

test('messages before the current turn are ignored', () => {
 assert.deepEqual(latestEtas([start], T0 + 60), {});
});

const run = {channel: 'C1', thread: '1.1', startedAt: T0 * 1000 - 3000};
const TURN_KEY = `Odev${run.startedAt}`; // 이전 버전이 남긴 기록
function sweep(seen, messages, minute) {
 const alerts = [];
 const say = (key, line) => { if (!seen[key]) { seen[key] = 1; alerts.push(line); } };
 reportOverdue({role: 'dev', run, eta: eta(...messages), now: T0 + minute * 60, seen, say});
 return alerts;
}

test('a deadline already alerted by the previous version is not alerted again', () => {
 assert.deepEqual(sweep({[TURN_KEY]: 1}, [start], 11), []);
 assert.deepEqual(sweep({}, [start], 11), ['OVERDUE dev C1/1.1 예상 10분, 실제 11분째']);
});

test('a renewed deadline alerts exactly once, even after the previous version alerted the first', () => {
 for (const seen of [{}, {[TURN_KEY]: 1}]) {
  assert.deepEqual(sweep(seen, [start, delay], 28), []);
  assert.equal(sweep(seen, [start, delay], 29).length, 1);
  assert.deepEqual(sweep(seen, [start, delay], 31), []);
 }
});

const LINEAR = '<https://linear.app/iyen-team/issue/IYEN-1/x>';
const PR = '<https://github.com/changeroa/iyen/pull/107>';

test('a progress-only post does not stop the alerts', () => {
 for (const text of [
  'CI 재실행 중입니다',
  'CI를 재실행했습니다. 결과를 기다리는 중입니다.',
  `${PR} CI는 8개 중 7개가 통과했고, 나머지는 실행 대기 중입니다. 실패한 unit은 재실행해 통과했습니다.`,
  `테스트 실행 중입니다. <https://github.com/changeroa/iyen/actions/runs/1>`,
  '확인했습니다. 이어서 수정하겠습니다.',
  '아직 끝나지 않았습니다.',
  'CI가 돌고 있습니다.',
  `테크 스펙 <https://github.com/changeroa/iyen/issues/92>을 연결했습니다. 먼저 API를 구현합니다.\nIYEN-1 In Progress ${LINEAR}`,
 ]) {
  assert.equal(isPastDue(eta(start, delay, post(12, text)), T0 + 31 * 60, 120), true, text);
  assert.equal(sweep({}, [start, delay, post(12, text)], 31).length, 1, text);
 }
});

test('a result post stops the alerts', () => {
 for (const message of [
  post(12, '수정했습니다.'),
  post(12, PR),
  post(12, `PR을 제출합니다.\nIYEN-1 In Progress ${LINEAR} · ${PR}`),
  post(12, `PR #107 재검수 **통과**입니다. 회귀 테스트를 확인했습니다. 근거: ${PR}`),
  post(12, '수정 커밋을 올렸습니다. macOS CI는 아직 진행 중입니다.'),
  {...post(12, '시안'), files: [{id: 'F1'}]},
 ]) {
  assert.equal(isResult(message), true, message.text);
  assert.equal(isPastDue(eta(start, delay, message), T0 + 31 * 60, 120), false, message.text);
  assert.deepEqual(sweep({}, [start, delay, message], 31), [], message.text);
 }
});

const SPEC = '<https://github.com/changeroa/iyen/issues/92|#92>';
const alertsAfter = message => ({
 overdue: sweep({}, [start, delay, message], 31).length,
 noresult: isPastDue(eta(start, delay, message), T0 + 31 * 60, 120),
});

test('a timely review conclusion with evidence is a result, unlike CI-only or deferred status', () => {
 const {reviewRegression: {start, result, polls}} = JSON.parse(readFileSync(new URL('./fixtures/bot-overdue-posts.json', import.meta.url), 'utf8'));
 assert.equal(isResult(start), false);
 assert.equal(isResult(result), true);
 for (const [messages, expected] of [
  [[start, result], [false, false, false]],
  [[start], [false, true, true]],
  [[start, {...result, text: `${PR} 재리뷰 기준은 확인 중입니다. CI만 통과했고 최종 판정은 내일로 미룹니다.`}], [false, true, true]],
 ]) assert.deepEqual(polls.map(now => isPastDue(latestEtas(messages).UPLAN, now, 120)), expected);
});

test('a reference link with a future plan does not stop the alerts', () => {
 for (const text of [
  `기존 테크 스펙: ${SPEC}\n이제 구현하겠습니다`,
  `기존 테크 스펙: ${SPEC} / 이제 구현하겠습니다`,
  `기존 PR: ${PR}\n이제 구현하겠습니다.`,
  `${PR}을 확인했습니다. 곧 수정 커밋을 올리겠습니다.`,
  `수정 커밋은 아직 못 올렸습니다. ${PR}`,
  `테크 스펙 ${SPEC}를 등록했습니다. 이제 구현하겠습니다.`,
 ]) assert.deepEqual(alertsAfter(post(12, text)), {overdue: 1, noresult: true}, text);
});

const CI = '<https://github.com/changeroa/iyen/actions/runs/1|CI>';

test('a status line with only reference links does not stop the alerts', () => {
 for (const state of ['In Progress', 'In Review']) for (const links of [CI, SPEC, `${SPEC} · ${CI}`]) {
  const text = `IYEN-129 ${state} ${LINEAR} · ${links}`;
  assert.deepEqual(alertsAfter(post(12, text)), {overdue: 1, noresult: true}, text);
 }
});

test('a status line with a submitted PR stops the alerts', () => {
 for (const state of ['In Progress', 'In Review']) for (const links of [PR, `${CI} · ${PR}`]) {
  const text = `IYEN-129 ${state} ${LINEAR} · ${links}`;
  assert.deepEqual(alertsAfter(post(12, text)), {overdue: 0, noresult: false}, text);
 }
});

test('a reference link is not an artifact by its label or by a completed sentence', () => {
 for (const text of [
  '<https://github.com/changeroa/iyen/actions/runs/1|PR #107 CI>가 통과했습니다.',
  '<https://github.com/changeroa/iyen/pull/107/checks>가 통과했습니다.',
  `테크 스펙 ${SPEC}를 등록했습니다.`,
  `${LINEAR}의 테크 스펙 ${SPEC}를 등록했습니다.`,
 ]) assert.deepEqual(alertsAfter(post(12, text)), {overdue: 1, noresult: true}, text);
});

test('a passed CI with a request keeps the alerts, a review conclusion with evidence stops them', () => {
 for (const [text, expected] of [
  [`PR #93의 ${CI}가 통과했습니다. 배포 부탁드립니다.`, {overdue: 1, noresult: true}],
  [`${PR}을 검토했습니다. 회귀 테스트와 재생 기록을 대조했습니다. 수용 기준을 충족합니다.`, {overdue: 0, noresult: false}],
 ]) assert.deepEqual(alertsAfter(post(12, text)), expected, text);
});

test('a review result counts only by its final conclusion, not by a passed CI or a deferred verdict', () => {
 for (const [text, expected] of [
  ['PR #107 검토 결과, CI만 통과했고 최종 판정은 내일로 미룹니다.', {overdue: 1, noresult: true}],
  [`${PR} 검토 결과, 회귀 테스트와 재생 기록을 대조했고 최종 판정은 통과입니다.`, {overdue: 0, noresult: false}],
  ['PR #107 검토 결과, 최종 판정은 내일로 미루고 CI만 통과했습니다.', {overdue: 1, noresult: true}],
  [`${PR} 검토 결과, 수용 기준을 충족하며 CI도 통과했습니다.`, {overdue: 0, noresult: false}],
  ['PR #107 검토 결과, 최종 판정은 보류입니다.', {overdue: 1, noresult: true}],
  [`${PR} 검토 결과, 회귀 테스트가 실패해 보완이 필요합니다.`, {overdue: 0, noresult: false}],
  ['PR #107 CI는 통과입니다.', {overdue: 1, noresult: true}],
  [`${PR} 검토 결과, 회귀 테스트를 근거로 통과입니다.`, {overdue: 0, noresult: false}],
 ]) assert.deepEqual(alertsAfter(post(12, text)), expected, text);
});

test('the classifier agrees with the hand labels on real posts, except the justified ones', t => {
 const {posts, synthetic, disagreements} = JSON.parse(readFileSync(new URL('./fixtures/bot-overdue-posts.json', import.meta.url), 'utf8'));
 const judged = posts.map(p => ({...p, judged: isResult({text: p.text, files: Array(p.files).fill({})})}));
 const count = (result, verdict) => judged.filter(p => p.result === result && p.judged === verdict).length;
 const hit = count(true, true), falseAlarm = count(false, true), missed = count(true, false);
 t.diagnostic(`posts ${posts.length}, precision ${hit}/${hit + falseAlarm}, recall ${hit}/${hit + missed}`);
 assert.deepEqual(judged.filter(p => p.result !== p.judged).map(p => String(p.id)), Object.keys(disagreements));
 const wrong = synthetic.filter(p => isResult(p) !== p.result);
 t.diagnostic(`synthetic ${synthetic.length - wrong.length}/${synthetic.length}`);
 assert.deepEqual(wrong, []);
});

test('a delivered artifact stops the alerts even when the post starts with progress', () => {
 for (const text of [
  `CI는 아직 실행 중입니다\n수정 PR을 제출했습니다: ${PR}`,
  `CI는 아직 실행 중입니다.\n수정 PR을 제출했습니다. ${PR}`,
  `기존 PR ${PR}에 수정 커밋을 올렸습니다. 이어서 CI를 확인하겠습니다.`,
  `${PR}에 집계 색인을 추가했습니다(5d64c2a). CI는 대기 중입니다. 이어서 화면을 연결하겠습니다.`,
  `${PR} 재리뷰는 *보완 요청*입니다. 수정 뒤 다시 확인하겠습니다.`,
  `선행 작업을 ${LINEAR}으로 등록했습니다. 병합 결정은 다시 받겠습니다.`,
  '<https://linear.app/iyen-team/issue/IYEN-1#comment-1|Linear에 판정을 남겼습니다>. 티켓은 In Progress를 유지합니다.',
  `${PR} 재검토 결과입니다.\n- **경로 보호 — 통과.** 상위 폴더도 보존됩니다.`,
 ]) assert.deepEqual(alertsAfter(post(12, text)), {overdue: 0, noresult: false}, text);
});

test('a trailing role-session line is not part of the post', () => {
 const footer = '\n[role-session plan-1798093018.422089-1]';
 for (const text of ['<https://github.com/a/b/pull/1>', '수정했습니다.', '확인 중입니다.', '착수: 알림 수정 / 예상 10분']) {
  assert.equal(withoutSessionLine(text + footer), text);
  assert.equal(withoutSessionLine(text + '\n' + footer + '\n').trim(), text);
  assert.equal(isResult({text: text + footer}), isResult({text}), text);
 }
 assert.deepEqual(eta({...start, text: start.text + footer}), eta(start));
 for (const text of ['[role-session a-1]\n이어서 씁니다.', '표시는 [role-session a-1]']) assert.equal(withoutSessionLine(text), text);
});

test('a verdict post with a PR number and no link stops the alert (IYEN-179)', () => {
 const {verdictPosts: {posts}} = JSON.parse(readFileSync(new URL('./fixtures/bot-overdue-posts.json', import.meta.url), 'utf8'));
 assert.equal(posts.length, 2);
 for (const real of posts) {
  const messages = [post(0, '착수: PR #281 대조 / 예상 10분'), post(5, real.text)];
  assert.equal(isResult(real), true, real.ts);
  assert.equal(eta(...messages).done, true, real.ts);
  assert.equal(pastDue(messages, 60), false, real.ts);
 }
});

test('a present verdict on a numbered PR or issue is a result, unlike promises, CI status and past verdicts', () => {
 for (const [text, expected] of [
  ['PR #281은 아직 불통과예요', true],
  ['#244는 수용 기준 불통과예요', true],
  ['IYEN-179는 검수 통과예요', true],
  ['PR #281은 아직 불통과예요. CI가 통과하면 병합해 주세요', true],
  ['PR #281은 대조를 통과했어요. CI가 통과하면 병합해 주세요.', true],
  ['PR #281의 CI가 통과하면 알릴게요', false],
  ['PR #281의 quick은 통과했고 desktop은 대기 중이에요', false],
  ['PR #281 대조를 시작해요. 통과·불통과는 끝나면 알릴게요', false],
  ['앞서 PR #281은 불통과였어요', false],
  ['PR #281의 1번 기준은 통과했어요. 나머지는 확인 중이에요', false],
  ['PR #281 코드 리뷰를 통과했고 시각 대조는 진행 중이에요', false],
  ['PR #281은 통과했어요.', true],
  ['PR #281은 통과했습니다.', true],
  ['#244 통과했어요', true],
  ['PR #281의 CI는 통과했어요', false],
  ['PR #281은 대조를 통과했어요. 남은 항목은 내일 볼게요', false],
  ['PR #281의 CI는 통과예요', false],
  ['IYEN-179 수용 기준 초안입니다. 알림이 울리면 불통과입니다.', false],
  ['IYEN-179에서 응답에 필드가 없어야 통과입니다', false],
  ['IYEN-179 판정은 아직이에요. 무한 대기는 불통과입니다.', false],
  ['이전에 지적한 충돌이 해소됐으며, IYEN-151의 수용 기준 3개를 모두 통과했습니다.', true],
 ]) assert.equal(isResult({text}), expected, text);
});

test('a verdict written only in the closing line is a result, unlike a planned or conditional decision (IYEN-179)', () => {
 const close = decision => `결정: ${decision} / 할 일: 없음 / 종료`;
 for (const [text, expected] of [
  [close('PR #119 기획 점검 불통과'), true],
  [close('PR #119 기획 점검 통과'), true],
  [close('IYEN-153 검수 통과, Done 전환 요청'), true],
  [close('IYEN-137 검수 통과 유지'), true],
  [close('PR #119 기획 검사 통과'), true],
  [close('PR #119 수용 기준 검사 통과'), true],
  [close('IYEN-179 검사 통과'), true],
  [close('PR #119 검수와 CI 통과'), true],
  [close('PR #119 harness·runtime CI 통과'), false],
  [close('PR #119 CI 검사 통과'), false],
  [close('IYEN-179 Done 조건은 사례 검증 통과'), false],
  ['*결정:* PR #119 리뷰·CI 통과 / 할 일: 없음 / 종료', true],
  [close('PR #119는 CI 통과 후 병합'), false],
  [close('PR #119 CI 통과'), false],
  [close('PR #119는 검수를 통과하면 병합'), false],
  [close('PR #119 통과 시 병합'), false],
  [close('IYEN-179 1번 기준 통과, 나머지는 확인 중'), false],
  [close('PR #119 일부 통과'), false],
  [close('#113 재리뷰 통과 시각을 기록'), false],
  ['결정: PR #119는 병합 / 할 일: 검수 통과, Done 처리 / 종료', false],
  [close('검수 통과'), false],
 ]) assert.equal(isResult({text}), expected, text);
});
