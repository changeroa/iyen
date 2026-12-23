import test from 'node:test';
import assert from 'node:assert/strict';
import {isPastDue, latestEtas} from './bot-overdue-eta.mjs';

const T0 = 1797000000;
const post = (minute, text, user = 'UDEV') => ({user, ts: `${T0 + minute * 60}.000000`, text});
const eta = (...messages) => latestEtas(messages).UDEV;
const pastDue = (messages, minute) => isPastDue(eta(...messages), T0 + minute * 60);
const start = post(0, '착수: 알림 수정 / 예상 10분');
const delay = post(8, '지연: 예상 10분보다 CI가 오래 걸립니다 / 예상 20분');

test('a real start notice sets the deadline', () => {
 assert.deepEqual(eta(start), {ts: T0, min: 10, done: false});
 assert.deepEqual(eta(post(0, '<@UPLAN> 착수합니다. 예상 10분')), {ts: T0, min: 10, done: false});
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
 assert.deepEqual(eta(start, delay), {ts: T0 + 8 * 60, min: 20, done: false});
 assert.equal(pastDue([start, delay], 28), false);
 assert.equal(pastDue([start, delay], 29), true);
});

test('messages before the current turn are ignored', () => {
 assert.deepEqual(latestEtas([start], T0 + 60), {});
});
