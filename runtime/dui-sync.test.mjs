// Runs both DUI sync scripts as launchd does, on a machine that has only this repository.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const LABEL = '11111111-1111-4111-8111-111111111111';
const at = new Date().toISOString();
const issue = (n, state, labels, comments = []) => ({
  identifier: `IYEN-${n}`, title: `작업 ${n}`, url: `https://linear.app/iyen-team/issue/IYEN-${n}`, updatedAt: at, description: null,
  state, assignee: {name: 'dev', displayName: 'dev'}, delegate: null,
  labels: {nodes: labels.map(id => ({id}))}, comments: {pageInfo: {hasNextPage: false}, nodes: comments},
});
const question = {id: 'c1', url: 'https://linear.app/iyen-team/issue/IYEN-1#comment-c1', createdAt: '2026-12-16T00:00:00.000Z',
  body: '[decision-question:v1]\n- 질문: 배포를 승인할까요?\n- 선택지 1: 승인\n- 선택지 2: 보류\n- 추천: 1\n- 이유: 영향이 없습니다.'};
const waiting = issue(1, {name: 'In Review', type: 'started'}, [LABEL], [question]);
const moving = issue(2, {name: 'In Progress', type: 'started'}, []);
const page = nodes => ({pageInfo: {hasNextPage: false}, nodes});

async function sync(t, script, linear, {explain = {}, worklog = [], terms = {없는표현: '일반'}, isPrivate = false, laneKey = 'demo', blocker = '승인이 필요해요', laneTitle = '동기화 점검', brief = '보드 동기화 점검', remote = {}, hub} = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dui-sync-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = async (name, value) => {
    await writeFile(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
    return join(dir, name);
  };
  await cp(import.meta.dirname, join(dir, 'runtime'), {recursive: true});
  await mkdir(join(dir, 'lanes/demo'), {recursive: true});
  await mkdir(join(dir, 'bin'));
  await file('bin/herdr-core', '#!/bin/sh\necho \'{"terminals":[{"address":"t1","state":"live"},{"address":"t2","state":"finished"},{"address":"hub/t6","state":"live"}]}\'\n');
  await chmod(join(dir, 'bin/herdr-core'), 0o755);
  const lane = {title: laneTitle, thread: 'slack:C000TEST/1700000000.000100', openedAt: at, status: 'working'};
  await file('lanes/demo.json', {...lane, key: laneKey, pane: 't1', brief: await file('brief.md', `# ${brief}\n`)});
  await file('lanes/gone.json', {...lane, key: 'gone', pane: 't2', brief: ''});
  await file('lanes/demo/reports.jsonl', JSON.stringify({type: 'report', kind: 'blocker', text: blocker, at}) + '\n');
  // A hub that is not given does not answer.
  const hc = await file('bin/hub-hc', `#!/bin/sh\necho "$*" >> '${join(dir, 'hub-calls')}'\n${hub ? `cat '${await file('hub.json', hub)}'` : 'exit 5'}\n`);
  await chmod(hc, 0o755);
  await file('hub-calls', '');
  for (const [key, {pane, id = pane, kind, ...more}] of Object.entries(remote)) {
    await file(`lanes/${key}.json`, {...lane, key, pane, hcTerminal: pane, sessionRef: {runtime: 'hc', id: pane, hub: {hc, id}}, brief: '', ...more});
    await mkdir(join(dir, 'lanes', key));
    if (kind) await file(`lanes/${key}/reports.jsonl`, JSON.stringify({type: 'report', key, kind, text: '확인 부탁해요', at}) + '\n');
  }
  const env = {
    PATH: [join(dir, 'bin'), process.env.PATH].join(delimiter), HOME: dir, IYEN_PRIVATE_DIR: join(import.meta.dirname, '../private.example'),
    TEST_PRIVATE: isPrivate ? '1' : '',
    TEST_LINEAR_DATA: await file('linear.json', linear), TEST_CALLS: await file('calls', ''),
    LINEAR_READ_KEY_FILE: await file('linear.key', 'test-key'),
    DORI_SLACK_CONFIG: await file('slack.json', {userSecret: 'user', tokenFiles: {user: await file('slack.token', 'test-token')}}),
    DUI_CONFIG: await file('dui.json', {ingestUrl: 'https://dui.invalid/api/ingest/now', linear: {teamKey: 'IYEN', waitLabelId: LABEL},
      paths: {lanes: join(dir, 'lanes'), explain: await file('explain.json', explain), ingestToken: join(dir, 'unused'),
        worklog: await file('worklog.jsonl', worklog.map(line => JSON.stringify(line)).join('\n')), redactTerms: typeof terms === 'function' ? await terms(dir) : await file('terms.json', terms)},
      asksOwnerPattern: '승인해 주세요'}),
  };
  const run = join(dir, 'runtime');
  const {stdout, stderr} = await exec('bun', ['--preload', join(run, 'fixtures/dui-sync-network.mjs'), join(run, script), '--dry-run', '--dump', join(dir, 'body.json')],
    {env, cwd: dir, timeout: 20_000});
  const lines = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n');
  return {stderr, summary: JSON.parse(stdout), body: JSON.parse(await readFile(join(dir, 'body.json'), 'utf8')), calls: [...new Set(lines)].sort(),
    hubCalls: (await readFile(join(dir, 'hub-calls'), 'utf8')).split('\n').filter(Boolean)};
}

test('decision sync builds the owner and QA lists from the labelled issue', async t => {
  const {summary, body, calls} = await sync(t, 'dui-decisions-sync.mjs', {issues: page([waiting])});
  assert.deepEqual([summary.mode, summary.owner, summary.missingQuestion], ['dry-run', 1, 0]);
  const [row] = body.owner;
  assert.deepEqual([row.value, row.question, row.rec, row.options, row.registeredOn, row.url],
    ['IYEN-1', '배포를 승인할까요?', '1. 승인', ['1. 승인', '2. 보류'], '2026-12-16', {state: 'open', url: question.url}]);
  assert.deepEqual(Object.keys(body.qa[0]).sort(), ['rec', 'statusCategory', 'title', 'url', 'value']);
  assert.deepEqual(calls, ['api.linear.app/graphql']);
});

test('now sync shows the live lane and the open tickets, and leaves out the finished terminal', async t => {
  const {summary, body, calls} = await sync(t, 'dui-now-sync.mjs', {waiting: page([waiting]), moving: page([waiting, moving]), decided: page([])});
  assert.deepEqual([summary.mode, summary.lanes, summary.tickets, summary.openDecisions], ['dry-run', 1, 2, 1]);
  const byId = Object.fromEntries(body.items.map(item => [item.id, item]));
  assert.deepEqual(Object.keys(byId).sort(), ['IYEN-1', 'IYEN-2', 'demo']);
  assert.deepEqual([byId.demo.state, byId.demo.explain.what, byId.demo.explain.blocker], ['blocked', '보드 동기화 점검', '승인이 필요해요']);
  assert.equal(byId.demo.url, 'https://slack.com/archives/C000TEST/p1700000000000100');
  assert.deepEqual([byId['IYEN-1'].state, byId['IYEN-1'].explain.decisions[0].id, byId['IYEN-2'].state], ['waiting', 'IYEN-1:q-c1', 'progress']);
  assert.deepEqual(calls, ['api.linear.app/graphql', 'slack.com/api/conversations.info']);
});

// One terminal has three addresses: in the lane record, on the hub, and in this machine's own list (where it may be missing).
const REMOTE = {
  'on-worker': {pane: 'worker/t5'},
  'on-hub': {pane: 'hub-box/t6', id: 't6'},
  'on-lead': {pane: 'lead-box/t1'},
};
const inventory = (over = {}) => ({machines: [{name: 'worker', state: 'connected'}, {name: 'lead-box', state: 'connected'}],
  terminals: ['worker/t5', 't6', 'lead-box/t1'].map(address => ({address, state: 'live'})), ...over});
const quiet = {waiting: page([]), moving: page([]), decided: page([])};
const lanesOf = body => Object.fromEntries(body.items.filter(item => item.kind === 'lane').map(item => [item.id, item]));
const unchecked = item => item.explain.steps.some(step => step.state === 'now' && step.label.startsWith('확인 못 함'));

for (const [key, lane] of Object.entries(REMOTE))
  test(`a lane opened through the hub is on the board: ${key}`, async t => {
    const {body} = await sync(t, 'dui-now-sync.mjs', quiet, {remote: {[key]: lane}, hub: inventory()});
    const shown = lanesOf(body);
    assert.deepEqual(Object.keys(shown).sort(), ['demo', key].sort());
    assert.deepEqual([shown[key].state, unchecked(shown[key])], ['progress', false]);
  });

test('a cancelled lane is not shown as done', async t => {
  const now = new Date().toISOString();
  const closed = {pane: 'hub/t6', closedAt: now};
  const {body} = await sync(t, 'dui-now-sync.mjs', quiet, {hub: inventory(),
    remote: {finished: closed, dropped: {...closed, cancelled: {at: now, reason: '중복'}}}});
  assert.equal(lanesOf(body).finished.state, 'done');
  assert.equal(lanesOf(body).dropped, undefined);
});

test('a hub is asked once for all its lanes, and a lane it no longer lists is left out', async t => {
  const {body, hubCalls} = await sync(t, 'dui-now-sync.mjs', quiet, {hub: inventory(),
    // The last two carry the number of a terminal that is live elsewhere.
    remote: {...REMOTE, ended: {pane: 'worker/t9'}, 'ended-on-lead': {pane: 'lead-box/t2'}, 'same-number-as-lead': {pane: 'worker/t1'}, 'same-number-as-hub': {pane: 'worker/t6'}}});
  assert.deepEqual(Object.keys(lanesOf(body)).sort(), ['demo', ...Object.keys(REMOTE)].sort());
  assert.deepEqual(hubCalls, ['ls --json']);
});

test('a blocker or a question from a lane on another machine sets its state', async t => {
  const {body} = await sync(t, 'dui-now-sync.mjs', quiet, {hub: inventory(),
    remote: {'on-worker': {...REMOTE['on-worker'], kind: 'blocker'}, 'on-hub': {...REMOTE['on-hub'], kind: 'question'}}});
  const shown = lanesOf(body);
  assert.deepEqual([shown['on-worker'].state, shown['on-worker'].explain.blocker], ['blocked', '확인 부탁해요']);
  assert.deepEqual([shown['on-hub'].state, shown['on-hub'].explain.blocker], ['waiting', null]);
});

test('when the hub does not answer, its lanes stay as unchecked, without the ones already found dead', async t => {
  const {body, hubCalls} = await sync(t, 'dui-now-sync.mjs', quiet, {
    remote: {...REMOTE, 'on-worker': {...REMOTE['on-worker'], kind: 'blocker'}, dead: {pane: 'worker/t9', hcTerminal: undefined}}});
  const shown = lanesOf(body);
  assert.deepEqual(Object.keys(shown).sort(), ['demo', ...Object.keys(REMOTE)].sort());
  assert.deepEqual(Object.keys(REMOTE).map(key => unchecked(shown[key])), [true, true, true]);
  assert.deepEqual([shown['on-worker'].state, shown['on-hub'].state, unchecked(shown.demo)], ['blocked', 'progress', false]);
  assert.equal(hubCalls.length, 1);
});

test('one lane record without its hub address does not stop the board', async t => {
  const {body} = await sync(t, 'dui-now-sync.mjs', quiet, {hub: inventory(),
    remote: {...REMOTE, broken: {pane: 'worker/t5', sessionRef: {runtime: 'hc', id: 'worker/t5', hub: {}}}}});
  const shown = lanesOf(body);
  assert.deepEqual(Object.keys(shown).sort(), ['broken', 'demo', ...Object.keys(REMOTE)].sort());
  assert.equal(unchecked(shown.broken), true);
});

test('when only one machine is cut off from the hub, only its lanes are unchecked', async t => {
  const {body} = await sync(t, 'dui-now-sync.mjs', quiet, {remote: {...REMOTE, dead: {pane: 'worker/t9', hcTerminal: undefined}},
    hub: inventory({machines: [{name: 'worker', state: 'unreachable'}, {name: 'lead-box', state: 'connected'}],
      terminals: ['t6', 'lead-box/t1'].map(address => ({address, state: 'live'}))})});
  const shown = lanesOf(body);
  assert.deepEqual(Object.keys(shown).sort(), ['demo', ...Object.keys(REMOTE)].sort());
  assert.deepEqual(Object.keys(REMOTE).map(key => unchecked(shown[key])), [true, false, false]);
});

test('no person, internal phrase or role ID is readable anywhere on a full board', async t => {
  const terms = {홍길동: '@dev', 'Jane Placeholder': '@plan', '에이컴퍼니 인수': '고객사 업무', demo: '내부 도구'};
  const id = 'U0TESTPO';
  const raw = `홍길동님과 Jane Placeholder가 에이컴퍼니 인수를 ${id}에게 물음`;
  const comment = {...question, body: question.body.replace('배포를 승인할까요?', raw).replace('승인\n', `${raw}\n`).replace('영향이 없습니다.', raw)};
  const ticket = (n, more) => ({...issue(n, {name: 'In Progress', type: 'started'}, []), title: `작업 ${n} ${raw}`, description: `문제:\n\n${raw}`,
    assignee: {name: '홍길동', displayName: '홍길동'}, ...more});
  const decided = {id: 'd1', question: raw, status: 'decided', rec: '1', chosen: '1', options: [{key: '1', label: raw, pros: [raw], cons: [raw]}],
    link: {label: raw, url: question.url}, evidence: [{kind: 'quote', source: raw, text: raw}]};
  const {summary, body} = await sync(t, 'dui-now-sync.mjs', {
    waiting: page([ticket(1, {labels: {nodes: [{id: LABEL}]}, comments: page([comment])})]),
    moving: page(Array.from({length: 120}, (_, n) => ticket(n + 2))), decided: page([]),
  }, {
    terms, isPrivate: true, blocker: raw, laneTitle: raw, brief: raw,
    explain: {'IYEN-2': {what: raw, why: {who: '홍길동', when: at, quote: raw}, blocker: raw, decisions: [decided]}},
    worklog: [{op: 'add', id: 'r1', title: raw, source: 'slack:C000TEST/1700000000.000100', at}, {op: 'next', id: 'r1', text: raw}],
  });
  assert.equal(body.items.length, 100);
  assert.deepEqual([...new Set(body.items.map(item => item.kind))].sort(), ['lane', 'request', 'ticket']);
  assert.deepEqual([summary.redactTerms, summary.privateWithheld, summary.privateShown], [4, 0, 2]);
  const board = JSON.stringify(body);
  for (const text of [...Object.keys(terms), id]) assert.equal(board.includes(text), false, text);
  for (const item of body.items) if (item.id !== 'IYEN-1') assert.match(item.title, /@dev님과 @plan가 고객사 업무를 @po에게/);
  assert.match(JSON.stringify(body.items.find(item => item.id === 'IYEN-1').explain.decisions), /@po에게/);
});

test('a value that crosses the cut is masked too, and masks do not push a field over its limit', async t => {
  const values = {'홍길동': '홍길', '010-1234-5678': '010-1', 'kim.cs@customer.co.kr': 'kim.cs', U0TESTPO: 'U0TE'};
  for (const [value, part] of Object.entries(values)) for (const room of [part.length, part.length + 1]) {
    const next = '가'.repeat(59 - room) + ' ' + value + ' 뒤';
    const {body} = await sync(t, 'dui-now-sync.mjs', {waiting: page([]), moving: page([]), decided: page([])}, {
      terms: {홍길동: '@dev'}, blocker: next, worklog: [{op: 'add', id: 'r1', title: '요청', source: 'slack:C000TEST/1700000000.000100', at}, {op: 'next', id: 'r1', text: next}]});
    assert.equal(JSON.stringify(body).includes(part), false, value);
  }
  const long = {...question, body: question.body.replace('배포를 승인할까요?', '홍길동 '.repeat(150))};
  const {body} = await sync(t, 'dui-now-sync.mjs', {waiting: page([{...waiting, comments: page([long])}]), moving: page([]), decided: page([])}, {terms: {홍길동: '@design'}});
  const {question: shown} = body.items.find(item => item.id === 'IYEN-1').explain.decisions[0];
  assert.ok(shown.length > 490 && shown.length <= 500, String(shown.length));
});

const unusable = {
  missing: async dir => join(dir, 'no-such-file.json'),
  empty: async dir => { await writeFile(join(dir, 'terms.json'), ''); return join(dir, 'terms.json'); },
  invalid: async dir => { await writeFile(join(dir, 'terms.json'), '{"홍길동": '); return join(dir, 'terms.json'); },
  unreadable: async dir => { await mkdir(join(dir, 'terms.json')); return join(dir, 'terms.json'); },
};
const secret = '비공개 대화에서 홍길동이 부탁한 일';
const worklog = [{op: 'add', id: 'r1', title: secret, source: 'slack:D000TEST/1700000000.000100', at}, {op: 'next', id: 'r1', text: secret},
  {op: 'add', id: 'r2', title: secret, source: 'telegram:1', at}];
const linear = {waiting: page([waiting]), moving: page([moving]), decided: page([])};
for (const [reason, terms] of Object.entries(unusable))
  test(`with a list that is ${reason}, nothing from a private thread goes on the board`, async t => {
    const {summary, body, stderr} = await sync(t, 'dui-now-sync.mjs', linear, {terms, isPrivate: true, blocker: secret, laneTitle: secret, brief: secret, worklog});
    assert.deepEqual(body.items.map(item => item.id).sort(), ['IYEN-1', 'IYEN-2']);
    assert.deepEqual([summary.redactTerms, summary.privateWithheld, summary.privateShown], [null, 3, 0]);
    assert.equal(JSON.stringify(body).includes('부탁한'), false);
    assert.match(stderr, new RegExp(`redact_terms_${reason}`));
    assert.equal(stderr.includes('홍길동'), false);
  });

test('with a good list the private thread is shown with roles instead of names', async t => {
  const {summary, body} = await sync(t, 'dui-now-sync.mjs', linear, {terms: {홍길동: '@dev'}, isPrivate: true, blocker: secret, laneTitle: secret, brief: secret, worklog});
  assert.deepEqual([summary.privateWithheld, body.items.length], [0, 5]);
  assert.equal(body.items.find(item => item.id === 'demo').title, '비공개 대화에서 @dev이 부탁한 일');
  assert.equal(JSON.stringify(body).includes('홍길동'), false);
});

test('the decision list shows roles instead of names, also in links', async t => {
  const raw = '홍길동에게 물음';
  const asked = {...question, url: 'https://linear.app/iyen-team/issue/IYEN-1/홍길동-일#comment-c1', body: question.body.replace('배포를 승인할까요?', raw).replace('승인\n', `${raw}\n`).replace('영향이 없습니다.', raw)};
  const {body} = await sync(t, 'dui-decisions-sync.mjs', {issues: page([{...issue(1, waiting.state, [LABEL], [asked]), title: raw}])}, {terms: {홍길동: '@dev'}});
  assert.equal(JSON.stringify(body).includes('홍길동'), false);
  const [row] = body.owner;
  assert.deepEqual([row.title, row.question, row.rec, row.url.url],
    ['@dev에게 물음', '@dev에게 물음', '1. @dev에게 물음', 'https://linear.app/iyen-team/issue/IYEN-1#comment-c1']);
});

test('without a list the hand-written explanation of a ticket is left out, since it may quote a private thread', async t => {
  const explain = {'IYEN-2': {what: secret, why: {who: '회장님', when: at, quote: secret}, blocker: secret}};
  const {body} = await sync(t, 'dui-now-sync.mjs', linear, {terms: unusable.missing, explain});
  assert.equal(body.items.find(item => item.id === 'IYEN-2').explain.why, null);
  assert.equal(JSON.stringify(body).includes('부탁한'), false);
});

test('a short phrase that only matches image data or an id does not stop the board', async t => {
  const picture = join(await realpath(await mkdtemp(join(tmpdir(), 'dui-picture-'))), 'a.png');
  t.after(() => rm(join(picture, '..'), {recursive: true, force: true}));
  await writeFile(picture, Buffer.from('abcabcabc', 'base64'));
  const decided = {id: 'IYEN-2:abc', question: '색을 바꿀까요?', status: 'decided', rec: '1', chosen: '1', options: [{key: '1', label: '네', pros: [], cons: [], imagePath: picture, caption: '화면'}],
    link: {label: '질문', url: question.url}, evidence: []};
  const {body} = await sync(t, 'dui-now-sync.mjs', linear, {terms: {abc: '내부 도구', 'q-c1': '일반'}, explain: {'IYEN-2': {decisions: [decided]}}});
  const [past] = body.items.find(item => item.id === 'IYEN-2').explain.decisions;
  assert.match(past.options[0].image.src, /abc/);
  assert.match(past.id, /^decision-[0-9a-f]{12}$/);
  assert.equal(body.items.find(item => item.id === 'IYEN-1').explain.decisions[0].id, 'IYEN-1:q-c1');
});
