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

const handover = JSON.parse(readFileSync(new URL('./fixtures/bot-overdue-handover-posts.json', import.meta.url), 'utf8')).posts;
function assertHandover(text, expected, label = text) {
 const messages = [post(0, '착수: 초안 작성 / 예상 10분'), post(5, text)];
 assert.equal(isResult({text}), expected, label);
 assert.equal(eta(...messages).done, expected, label);
 assert.equal(pastDue(messages, 60), !expected, label);
}
// 본문 조건(80자)을 넘는 초안 본문.
const BODY = '\n\n1. 착수 글 뒤에 올린 글이 요청받은 본문을 담으면 알림이 울리지 않아야 합니다.\n2. 질문이나 중간 보고만 담으면 예상 시간 뒤에 알림이 한 번 울려야 합니다.';
const PULL = '<https://github.com/example/repo/pull/7|PR #7>';

test('the original and sibling draft and review request posts are results (IYEN-186)', () => {
 assert.equal(handover.length, 6);
 for (const {text, label} of handover) assertHandover(text, true, label);
});

test('a draft in the post body is a result, whatever it quotes or leaves unconfirmed (IYEN-186)', () => {
 for (const text of [
  `<@U0> 요청하신 공지 문구 초안입니다.\n\n이번 주 화요일 10시에 베타를 엽니다. 처음에는 초대받은 분만 접속할 수 있고, 접속이 안 되면 이 스레드에 화면과 시각을 남겨 주세요. 확인한 순서대로 답하고, 수정 사항은 같은 글에 덧붙입니다.`,
  `<@U0> IYEN-9 수용 기준 초안입니다.${BODY}\n3. \`CI는 대기 중이에요\`, "끝나면 알릴게요" 같은 글은 결과가 아닙니다.`,
  `<@U0> IYEN-9 수용 기준 초안입니다.${BODY}\n\n운영 로그는 확인하지 못했습니다. 2번의 횟수만 확인해 주세요.`,
  `<@U0> 막힘 보고 기준을 담은 IYEN-9 수용 기준 초안입니다.${BODY}\n3. 자료가 없어 초안을 쓰지 못했다고 적은 글은 결과가 아닙니다.`,
  `<@U0>\n*IYEN-9 수용 기준 초안*${BODY}`,
 ]) assertHandover(text, true);
});

test('questions, partial drafts, blockers and plans are not results even when long (IYEN-186)', () => {
 for (const text of [
  '<@U0> 지금 감시는 착수 뒤의 글만 보고 결과를 판정하는데, 초안의 범위에 따라 시험할 사례가 달라집니다. 어느 쪽인지 정해 주셔야 초안을 쓸 수 있어요.\n1. 새 초안만 다룹니다.\n2. 수정안도 함께 다룹니다.',
  `<@U0> 범위 초안은 아래와 같고 수용 기준은 작성 중이에요.${BODY}`,
  `<@U0> 범위 초안입니다. 수용 기준은 아직 정리하고 있어요.${BODY}`,
  '<@U0> 저장소 읽기 권한이 없어 초안을 쓰지 못했습니다. 권한 조회와 다른 계정으로의 복제를 시도했지만 모두 403이 났고, 로컬에 남은 사본도 없었습니다. 권한을 받으면 이어서 작성할 수 있습니다.',
  `<@U0> 작업 계획입니다.\n1. 실제 글을 모아 유형을 나눕니다.\n2. 유형마다 기준을 정하고 반례를 찾습니다.\n3. 시험을 더합니다.\n초안은 끝나면 올릴게요.`,
  `<@U0> PR #7은 아직 초안입니다.${BODY}`,
  `IYEN-9 수용 기준 초안입니다.${BODY}`,
  '<@U0> IYEN-9 수용 기준 초안을 이 스레드에 남겨 주세요. 질문과 중간 보고가 결과로 인정되면 실제 멈춤이 가려지므로 이를 가르는 기준을 넣어 주세요. 낮은 우선순위입니다.',
  '<@U0> 본문이 수용 기준 초안과 일치합니다. 잠금 해제와 시간 초과의 출력, 종료 코드, 실제 잠금으로 두 경로를 확인하는 조건이 모두 반영됐습니다.',
 ]) assertHandover(text, false);
});

test('a draft posted before the start notice or by another bot does not finish the promise (IYEN-186)', () => {
 const draft = handover[0].text;
 const started = post(5, '착수: 초안 작성 / 예상 10분');
 for (const messages of [[post(0, draft), started], [started, post(7, draft, 'UPLAN')]]) {
  assert.equal(eta(...messages).done, false);
  assert.equal(pastDue(messages, 60), true);
 }
});

test('a review request with remaining work, a fix request or a future PR is not a result (IYEN-186)', () => {
 for (const text of [
  `<@U0> 이전 ${PULL}을 검사해 주세요. 지적받은 수정은 아직 작업 중입니다.`,
  `<@U0> ${PULL} 검수를 부탁드립니다. 착수한 구현은 고치고 있어요.`,
  `<@U0> ${PULL}을 리뷰해 주세요. 두 번째 수정은 이어서 올리겠습니다.`,
  `<@U0> ${PULL}에서 빠진 시험을 보완해 주세요. 그 뒤에 다시 검사해 주세요.`,
  '<@U0> PR을 올리면 검사를 부탁드릴게요. 테크 스펙을 먼저 쓰고 구현한 뒤에 링크를 남기겠습니다.',
 ]) assertHandover(text, false);
});

test('a draft that leaves part of the request for later is not a result (IYEN-186)', () => {
 for (const rest of ['이어서 쓰겠습니다', '곧 올릴게요', '아직입니다', '아직 작성 전입니다', '내일 올립니다', '정리하는 중입니다', '남았습니다', '마저 적겠습니다', '올릴 예정입니다']) {
  assertHandover(`<@U0> 범위 초안입니다. 수용 기준은 ${rest}.${BODY}`, false);
 }
});

test('a review request that says work is left or asks someone else to change the PR is not a result (IYEN-186)', () => {
 for (const rest of [
  '착수한 수정은 진행 중입니다.',
  '나머지 한 건은 이어서 고치겠습니다.',
  '두 번째 수정은 아직입니다.',
  '남은 시험은 곧 추가할게요.',
  '구현은 마저 하고 있습니다.',
  '반영은 내일 합니다.',
 ]) assertHandover(`<@U0> 이전 ${PULL}을 검사해 주세요. ${rest}`, false);
 for (const text of [
  `<@U0> ${PULL}에 시험이 빠졌으니 추가해 주세요. 추가되면 다시 검사해 주시겠습니다.`,
  `<@U0> ${PULL}의 조건을 바꿔 주세요. 그 뒤에 다시 검수를 부탁드립니다.`,
  `<@U0> ${PULL}에 시험을 넣어 주시기 바랍니다. 넣은 뒤 다시 리뷰해 주세요.`,
 ]) assertHandover(text, false);
 assertHandover(`<@U0> ${PULL}을 검사해 주세요. 지적을 주시면 바로 수정하겠습니다.`, true);
 assertHandover(`<@U0> ${PULL}을 검사해 주세요. 격리 시험은 통과했고, CI는 진행 중입니다.`, true);
});
