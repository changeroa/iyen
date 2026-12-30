import assert from 'node:assert/strict';
import test from 'node:test';
import {masker} from './mask.mjs';

test('secrets named in Korean are masked, plain talk about them stays', () => {
  const {text} = masker();
  for (const [given, expected] of [
    ['비밀번호: hunter2', '비밀번호: [가림]'],
    ['비밀 번호=hunter2', '비밀 번호=[가림]'],
    ['비번은 Hunter2pass!', '비번은 [가림]'],
    ['비번은 Hunter2pass!야', '비번은 [가림]야'],
    ['암호는 hunter2 로 바꿈', '암호는 [가림] 로 바꿈'],
    ['토큰：abcd1234', '토큰：[가림]'],
    ['열쇠는: hunter2', '열쇠는: [가림]'],
    ['password는 hunter2', 'password는 [가림]'],
    ['비밀번호는 바꿨음', '비밀번호는 바꿨음'],
    ['토큰은 새로 받기', '토큰은 새로 받기'],
  ]) assert.equal(text(given), expected, given);
});
