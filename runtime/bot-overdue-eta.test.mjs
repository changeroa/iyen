import test from 'node:test';
import assert from 'node:assert/strict';
import {isPastDue, latestEtas, reportOverdue, withoutSessionLine, handsBack} from './bot-overdue-eta.mjs';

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

test('a post by the same bot stops the alert, before or after a delay', () => {
 const result = minute => post(minute, '<@U0> 확인 중입니다.');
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

const stays = (...messages) => {
 assert.equal(eta(start, ...messages).done, false, messages.at(-1)?.text);
 assert.equal(pastDue([start, ...messages], 60), true, messages.at(-1)?.text);
 assert.equal(sweep({}, [start, ...messages], 60).length, 1, messages.at(-1)?.text);
};
const answers = (...messages) => {
 assert.equal(eta(start, ...messages).done, true, messages.at(-1).text);
 assert.equal(pastDue([start, ...messages], 60), false, messages.at(-1).text);
 assert.deepEqual(sweep({}, [start, ...messages], 60), [], messages.at(-1).text);
};

const PULL = 'https://github.com/example/repo/pull/1';

test('a post with a mention, a link, a file or a 결정: line is an answer, whatever it says (IYEN-186)', () => {
 for (const text of [
  '<@U0> 아직 끝나지 않았습니다. 곧 올릴게요.',
  `<${PULL}|PR #1> 확인 중입니다.`,
  `${PULL}`,
  '결정: 보류합니다.',
  '확인했습니다.\n*결정:* 그대로 둡니다. / 할 일: 없음 / 종료',
  '착수한 구현은 <@U0> 확인해 주세요.',
  '확인했습니다.\n지연: CI 대기 <@U0>',
 ]) answers(post(5, text));
 answers({...post(5, ''), files: [{id: 'F1'}]});
});

// 원 사례의 앞부분 형태만 남긴 가림본이다(저장소가 공개).
test('the original cases that raised false alerts are answers (IYEN-186)', () => {
 const PR = '<https://github.com/example/repo/pull/1|PR #1>';
 for (const text of [
  `<@U0> ${PR}(\`0000000\`)은 아직 불통과예요. 아래 목록을 마지막 수정 목록으로 할게요.\n\n*○○ 4건*\n1. ○○는 그대로 두세요.`,
  `<@U0> ${PR}(\`0000000\`)은 ○○ 대조를 *통과*했어요. 이 커밋의 리뷰와 CI가 통과하면 병합해 주세요.`,
  '<@U0> IYEN-1의 범위와 수용 기준 초안입니다. ○○로 정했습니다.\n\n**문제**\n○○',
  `<@U0> IYEN-1 후속 수정 ${PR}(head \`0000000\`)을 검사해 주세요. ○○을 없애고 다시 시도합니다.`,
  `<@U0> ${PR}(커밋 \`0000000\`)은 수용 기준 1~7을 모두 통과했으니 병합을 부탁드립니다.\n\n1. 통과: ○○`,
 ]) answers(post(5, text));
});

test('no post, notices only, other authors or earlier posts keep the alerts (IYEN-186)', () => {
 stays();
 for (const text of [
  '끝냈습니다.',
  '확인 중입니다. 결정: 아직 없습니다.',
  '끝냈습니다.\n[role-session dev-1798093018.422089-1]',
  '착수: 다음 수정 <@U0>',
  `지연: CI 대기 ${PULL}`,
  '결정 대기 중입니다.',
  '<@U0> 착수: 다음 수정',
  '<@U0> <@U1> 지연 : CI 대기',
  '착수: 다음 수정 <@U0>\n[role-session dev-1798093018.422089-1]',
 ]) stays(post(5, text));
 stays(post(5, '<@U0> 끝냈습니다.', 'UPLAN'), post(6, '<@U0> 확인했습니다.', 'UHUMAN'));
 stays({...post(5, '착수: 시안'), files: [{id: 'F1'}]});
 const messages = [post(0, '<@U0> 끝냈습니다.'), post(1, '착수: 알림 수정 / 예상 10분')];
 assert.equal(eta(...messages).done, false);
 assert.equal(pastDue(messages, 60), true);
});

test('a delay after a mention renews the deadline, and a later ordinary post answers it (IYEN-186)', () => {
 const late = post(8, '<@U0> <@U1> 지연: CI 대기 / 예상 20분');
 assert.deepEqual(eta(start, late), {ts: T0 + 8 * 60, min: 20, delayed: true, done: false});
 assert.equal(pastDue([start, late], 28), false);
 assert.equal(pastDue([start, late], 29), true);
 assert.equal(eta(start, late, post(12, '<@U0> 확인했습니다.')).done, true);
});

test('a trailing role-session line is not part of the post', () => {
 const footer = '\n[role-session plan-1798093018.422089-1]';
 for (const text of ['<https://github.com/a/b/pull/1>', '수정했습니다.', '착수: 알림 수정 / 예상 10분']) {
  assert.equal(withoutSessionLine(text + footer), text);
  assert.equal(withoutSessionLine(text + '\n' + footer + '\n').trim(), text);
 }
 assert.deepEqual(eta({...start, text: start.text + footer}), eta(start));
 for (const text of ['[role-session a-1]\n이어서 씁니다.', '표시는 [role-session a-1]']) assert.equal(withoutSessionLine(text), text);
});

test('a long reply that calls a bot again counts as a result', () => {
 assert.equal(handsBack({text: `<@UDEV> 결정은 1번이에요. ${'그 근거와 다음에 할 일을 적어 드려요. '.repeat(4)}`}, ['UDEV']), true);
});

test('a short acknowledgement or a long reply without a bot mention does not', () => {
 assert.equal(handsBack({text: '<@UDEV> 확인할게요'}, ['UDEV']), false);
 assert.equal(handsBack({text: '확인하고 있어요. '.repeat(20)}, ['UDEV']), false);
});
