// One test per join point of the personal-data aspect, plus the no-op behavior without a private dir.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';

const EXAMPLE = fileURLToPath(new URL('../../private.example', import.meta.url));
process.env.IYEN_PRIVATE_DIR = EXAMPLE;
const {joinPoint, POINTCUTS} = await import('./index.mjs');
const {idOf, idsOf, load} = await import('./personal.mjs');
const echo = (...args) => args;

test('every pointcut names its core function and has advice', () => {
  for (const [name, pointcut] of Object.entries(POINTCUTS)) {
    assert.match(pointcut.at, /\S+ \S+\(/, name);
    assert.equal(typeof pointcut.advice, 'function', name);
  }
  assert.throws(() => joinPoint('no.such.point', echo), /unknown join point/);
});

test('slack.api: role names in params become IDs, message authors come back with user_role', async () => {
  const core = async (token, method, params) => ({ok: true, params, messages: [{user: 'U0TESTBOTPO', text: 'x'}, {user: 'U0OTHER'}]});
  const result = await joinPoint('slack.api', core)('xoxp-token', 'chat.postMessage', {channel: '@board-channel', text: '@not-a-role'});
  assert.deepEqual(result.params, {channel: 'C0TESTBOARD', text: '@not-a-role'});
  assert.equal(result.messages[0].user_role, '@bot-po');
  assert.equal(result.messages[1].user_role, undefined);
});

test('slack.send: the delivery channel role becomes the DM ID; IDs pass through', () => {
  const send = joinPoint('slack.send', echo);
  assert.deepEqual(send('@owner-dm', 'hi', '1.2'), ['D0TESTOWNER', 'hi', '1.2']);
  assert.deepEqual(send('C0RAW', 'hi'), ['C0RAW', 'hi']);
});

test('telegram.send: chatId role becomes the Telegram ID', async () => {
  assert.deepEqual(await joinPoint('telegram.send', echo)('hi', {chatId: '@owner', token: 'T'}), ['hi', {chatId: '100000000000000002', token: 'T'}]);
});

test('discord.inbound: known IDs are annotated with <field>_role and left in place', () => {
  const [event] = joinPoint('discord.inbound', echo)({channel_id: '100000000000000001', parent_id: '9'});
  assert.deepEqual(event, {channel_id: '100000000000000001', parent_id: '9', channel_id_role: '@guest-room-channel'});
});

test('guardrail.principal and guardrail.channel: inbound Slack IDs become role names', () => {
  assert.deepEqual(joinPoint('guardrail.principal', echo)('slack:U0TESTOWNE2'), ['slack:@owner']);
  assert.deepEqual(joinPoint('guardrail.principal', echo)('slack:U0STRANGER'), ['slack:U0STRANGER']);
  assert.deepEqual(joinPoint('guardrail.channel', echo)({id: 'x'}, 'C0TESTBOARD'), [{id: 'x'}, '@board-channel']);
});

test('handoff.link: the tailnet host role becomes the host name', () => {
  assert.equal(joinPoint('handoff.link', host => `https://${host}`)('@mac-mini'), 'https://test-host.tailnet.example');
});

test('cron.discover: the private jobs dir is searched after the public roots', () => {
  const [roots, job] = joinPoint('cron.discover', echo)(['/public/jobs'], 'x');
  assert.deepEqual(roots, ['/public/jobs', join(EXAMPLE, 'jobs')]);
  assert.equal(job, 'x');
});

test('prompt.render: {{@role:platform}} tokens expand, unknown ones stay visible', () => {
  assert.equal(joinPoint('prompt.render', t => t)('{{@skillar-channel:slack}} {{@nobody:slack}}'), 'C0TESTSKILL {{@nobody:slack}}');
});

test('prompt.lead: private-include blocks take the private prompt and are rendered', () => {
  const text = 'top\n<!-- private-include: prompts/lead/local.md -->\npublic\n<!-- /private-include -->\nend\n';
  const out = joinPoint('prompt.lead', t => t)(text);
  assert.match(out, /^top\n## 이곳의 규칙\n/);
  assert.match(out, /C0TESTBOARD이다\.\nend\n$/);
});

test('brief.render: lane briefs expand role tokens', () => {
  assert.equal(joinPoint('brief.render', t => t)('Report to {{@owner-dm:slack}}'), 'Report to D0TESTOWNER');
});

test('redact: every personal value becomes its role before the core masking runs', () => {
  const [text, terms] = joinPoint('redact', echo)('owner U0TESTOWNER in C0TESTBOARD wrote', ['t']);
  assert.equal(text, 'owner @owner in @board-channel wrote');
  assert.deepEqual(terms, ['t']);
});

test('cron.file: a private file of the same job stands in for the public one, and a job.env adds to it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-aspect-'));
  process.env.IYEN_PRIVATE_DIR = join(dir, 'private');
  t.after(() => { process.env.IYEN_PRIVATE_DIR = EXAMPLE; });
  const put = (path, text) => { mkdirSync(join(dir, path, '..'), {recursive: true}); writeFileSync(join(dir, path), text); return join(dir, path); };
  const read = joinPoint('cron.file', file => readFileSync(file, 'utf8'));
  const prompt = put('public/job/prompt.md', 'public'), env = put('public/job/job.env', 'A=1\nB=1');
  assert.deepEqual([read(prompt), read(env)], ['public', 'A=1\nB=1']);
  const own = put('private/jobs/job/prompt.md', 'private');
  put('private/jobs/job/job.env', 'B=2\n');
  assert.deepEqual([read(prompt), read(env), read(own)], ['private', 'A=1\nB=1\nB=2\n', 'private']);
});

test('an empty ID gives no one a role, and the setting is named', t => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-aspect-'));
  mkdirSync(join(dir, 'identity'));
  writeFileSync(join(dir, 'identity', 'people.json'), JSON.stringify({roles: {owner: {slack: ''}, iyen: {slack: ['', ' ', null]}, board: {slack: ['', 'C1']}}}));
  process.env.IYEN_PRIVATE_DIR = dir;
  const said = [];
  t.mock.method(process.stderr, 'write', text => said.push(text) > 0);
  t.after(() => { process.env.IYEN_PRIVATE_DIR = EXAMPLE; });
  assert.deepEqual(joinPoint('guardrail.principal', echo)('slack:'), ['slack:']);
  assert.deepEqual(idsOf('iyen', 'slack'), []);
  assert.equal(idOf('board', 'slack'), 'C1');
  assert.deepEqual(joinPoint('redact', echo)('text', []), ['text', []]);
  assert.match(said.join(''), /setting missing: identity\/people\.json roles\.owner\.slack\n.*roles\.iyen\.slack/);
});

test('a missing private dir sends nothing by role and names the setting', async () => {
  const missing = join(mkdtempSync(join(tmpdir(), 'personal-aspect-')), 'none');
  const empty = load(missing);
  assert.deepEqual(empty.roles, {});
  process.env.IYEN_PRIVATE_DIR = missing;
  try {
    let calls = 0;
    const core = () => { calls++; return {}; };
    assert.throws(() => joinPoint('slack.send', core)('@owner-dm', 'hi'), /setting missing: identity\/people\.json roles\.owner-dm\.slack/);
    await assert.rejects(joinPoint('slack.api', core)('t', 'chat.postMessage', {channel: '@board-channel', text: 'x'}), /roles\.board-channel\.slack/);
    await assert.rejects(joinPoint('telegram.send', core)('hi', {chatId: '@owner'}), /roles\.owner\.telegram/);
    assert.equal(calls, 0);
    const said = [], write = process.stderr.write;
    process.stderr.write = text => said.push(text) > 0;
    try { await joinPoint('slack.api', core)('t', 'chat.postMessage', {channel: 'C0RAW', text: '@words of a message'}); } finally { process.stderr.write = write; }
    assert.deepEqual(said, []);
    assert.deepEqual(joinPoint('slack.send', echo)('C0RAW', 'hi'), ['C0RAW', 'hi']);
    assert.deepEqual(joinPoint('guardrail.principal', echo)('slack:U0TESTOWNER'), ['slack:U0TESTOWNER']);
    assert.equal(joinPoint('prompt.render', t => t)('{{@owner-dm:slack}}'), '{{@owner-dm:slack}}');
    assert.deepEqual(joinPoint('cron.discover', echo)(['/p'], 'x'), [['/p'], 'x']);
    const lead = 'a\n<!-- private-include: prompts/lead/1password.md -->\nfallback\n<!-- /private-include -->\n';
    assert.equal(joinPoint('prompt.lead', t => t)(lead), 'a\nfallback\n');
  } finally {
    process.env.IYEN_PRIVATE_DIR = EXAMPLE;
  }
});

test('a private dir with jobs but a people.json that is not JSON fails loudly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-aspect-'));
  mkdirSync(join(dir, 'identity'));
  writeFileSync(join(dir, 'identity', 'people.json'), '{not json');
  assert.throws(() => load(dir), SyntaxError);
});
