import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {loadTerms, MASK, redact, redactDeep} from './dui-redact.mjs';

test('secrets, contacts and identity numbers are masked', () => {
  const cases = [
    ['토큰 xoxb-1234567890-abcdefghij 로 보냄', `토큰 ${MASK} 로 보냄`],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123 사용', `${MASK} 사용`],
    ['키 sk-proj_ABCDEFGHIJKLMNOP12 교체', `키 ${MASK} 교체`],
    ['AKIAABCDEFGHIJKLMNOP 노출', `${MASK} 노출`],
    ['Authorization: Bearer abc.def-ghi_jkl0123', `Authorization: ${MASK}`],
    ['secret 0123456789abcdef0123456789abcdef', `secret ${MASK}`],
    ['담당 kim.cs@customer.co.kr 확인', `담당 ${MASK} 확인`],
    ['연락처 010-1234-5678, +82 10 9876 5432', `연락처 ${MASK}, ${MASK}`],
    ['회사 02-123-4567', `회사 ${MASK}`],
    ['주민 980513-1234567', `주민 ${MASK}`],
    ['카드 1234-5678-9012-3456', `카드 ${MASK}`],
    ['계좌 110-123-456789', `계좌 ${MASK}`],
    ['서버 10.0.12.7 접속', `서버 ${MASK} 접속`],
    ['https://x.dev/cb?code=abc123&state=ok&token=zzz', `https://x.dev/cb?code=${MASK}&state=ok&token=${MASK}`],
  ];
  for (const [input, expected] of cases) assert.equal(redact(input), expected, input);
});

test('ordinary board text is left as it is', () => {
  for (const text of ['IYEN-80 평가 사례 60건을 12/3 요청 13일 → 0일', '2026-12-17 배포, PR #217 merged 7cde40d', 'run 49730816644 green',
    'Linear 이슈 https://linear.app/iyen-team/issue/IYEN-48/sleep']) assert.equal(redact(text), text);
});

test('customer-internal terms from the local list are masked and a missing list means none', async () => {
  const dir = await mkdtemp(`${tmpdir()}/redact-`);
  await writeFile(`${dir}/terms.json`, JSON.stringify(['에이컴퍼니', 'Project Lotus']));
  const terms = await loadTerms(`${dir}/terms.json`);
  assert.equal(redact('에이컴퍼니 Project Lotus 일정', terms), `${MASK} ${MASK} 일정`);
  assert.deepEqual(await loadTerms(`${dir}/none.json`), []);
  await writeFile(`${dir}/bad.json`, JSON.stringify(['', 3]));
  await assert.rejects(loadTerms(`${dir}/bad.json`), /redact_terms_invalid/);
});

test('a whole board item is masked except the identifiers and links the board needs', () => {
  const item = {kind: 'lane', id: 'k1', url: 'https://slack.com/archives/C1/p1', title: '고객 a@b.co 요청', private: true,
    explain: {what: '전화 010-1111-2222', steps: [{label: '시작', state: 'done', at: '2026-12-17T00:00:00Z'}], decisions: []}};
  const out = redactDeep(item);
  assert.equal(out.title, `고객 ${MASK} 요청`);
  assert.equal(out.explain.what, `전화 ${MASK}`);
  assert.equal(out.url, item.url);
  assert.equal(out.explain.steps[0].at, item.explain.steps[0].at);
});
