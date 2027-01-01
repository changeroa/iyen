// One list of role bots: everything that names them takes a role added to roles.mjs (IYEN-461).
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync, chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {missingRoles} from './bot-overdue-event.mjs';
import {database, machine, PG} from './work/fixtures.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const FAKE = 'zed';
const ids = {bd: 'U0TESTBOTBD', [FAKE]: 'U0TESTBOTZED'};

/** The code with one more role, and private data that knows its bot. */
function copy(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roles-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const name of ['runtime', 'bin', 'private.example']) cpSync(join(repo, name), join(dir, name), {recursive: true, filter: path => !path.includes('node_modules')});
  appendFileSync(join(dir, 'runtime/roles.mjs'), `ROLE_NAMES.${FAKE} = 'ZED';\nROLES.push('${FAKE}');\n`);
  const file = join(dir, 'private.example/identity/people.json'), people = JSON.parse(readFileSync(file, 'utf8'));
  people.roles[`bot-${FAKE}`] = {slack: ids[FAKE]};
  writeFileSync(file, JSON.stringify(people));
  return dir;
}
function env(t, values) {
  const old = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [name, value] of Object.entries(old)) value === undefined ? delete process.env[name] : process.env[name] = value; });
}

test('a role added to the list is handed posts, watched for its turns, given work and matched with old alerts', async t => {
  const dir = copy(t), m = machine(t, {db: {host: 'x'}});
  env(t, {IYEN_PRIVATE_DIR: join(dir, 'private.example'), WORK_DIR: m.dir});
  const load = path => import(pathToFileURL(join(dir, 'runtime', path)));
  const {noteSend} = await load('work/hooks.mjs'), turns = await load('bridge-turn-state.mjs');
  const {ledgerConfig} = await load('work-ledger/config.mjs'), {compare} = await load('work-watch/compare.mjs');
  const now = 1798847000000, thread = 'C1/1798846000.000001';

  for (const [n, role] of ['bd', FAKE].entries()) {
    const post = noteSend({service: 'slack', fields: {channel: 'C1'}, digest: 'd' + n, item: {id: 'i' + n}, text: `<@${ids[role]}> 부탁해요`}, 'a' + n);
    assert.deepEqual(post.roles, [role]);
    await post.sent({channel: 'C1', ts: `179884700${n}.000001`});
    const handed = readdirSync(join(m.dir, 'fallback')).flatMap(name => JSON.parse(readFileSync(join(m.dir, 'fallback', name))).events).filter(e => e.kind === 'ob.open');
    assert.ok(handed.some(e => e.body.holder === role), role);

    const [channel, ts] = thread.split('/');
    const state = (active, updatedAt = now) => `${role}\t${JSON.stringify({version: 1, role, updatedAt, pending: [], active})}`;
    const others = ['po', 'pm', 'plan', 'design', 'dev', 'bd', FAKE].filter(r => r !== role).map(r => `${r}\t${JSON.stringify({version: 1, role: r, updatedAt: now, active: null, pending: []})}`);
    const running = {channel, thread: ts, mention: 'm', receivedAt: now - 2000, startedAt: now - 1000};
    const status = (...rows) => turns.threadStatus([...others, ...rows].join('\n'), thread, now);
    assert.equal(status(state(running)), 'busy');
    assert.equal(status(), 'unknown');
    assert.equal(status(state(null, now - 60_000)), 'unknown');
    assert.equal(status(state(null)), 'idle');
    assert.match(turns.turnStateCommand, new RegExp(`\\b${role}\\b`));

    assert.ok(ledgerConfig(join(m.dir, 'no-ledger.json')).actors.includes(role));

    const at = new Date(now);
    const {both} = compare([{at: at.toISOString(), source: 'bot-overdue', key: 'k', text: `NORESULT ${role} 결과 없음`}],
      [{id: 1, rule: 'not_started', subject: role, message: '', raised_at: at, cleared_at: null, delivered_at: at}]);
    assert.equal(both.length, 1, role);
  }
});

test('the stall sweep takes a role bot as a next owner, and reports its post that names none', async t => {
  const dir = copy(t), state = join(dir, 'state');
  writeFileSync(join(dir, 'token'), 'x');
  writeFileSync(join(dir, 'slack.json'), JSON.stringify({userSecret: 'T', tokenFiles: {T: join(dir, 'token')}, stateDir: state}));
  env(t, {IYEN_PRIVATE_DIR: join(dir, 'private.example'), DORI_SLACK_CONFIG: join(dir, 'slack.json'), WORK_WATCH_CONFIG: join(dir, 'watch.json')});
  const {sweep} = await import(pathToFileURL(join(dir, 'runtime/stall-sweep.mjs')));
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const now = Date.parse('2027-01-01T03:00:00Z'), ts = String(now / 1000 - 60);
  const loadIssues = async () => [{identifier: 'IYEN-1', url: 'u', state: {name: 'In Progress'}, labels: {nodes: []}, description: '', attachments: {nodes: [{url: 'https://iyen.slack.com/archives/C1/p1798000000000001'}]}}];
  for (const role of ['bd', FAKE]) for (const [message, reason] of [
    [{user: 'U0HUMAN', text: `<@${ids[role]}> 부탁해요`, ts}, null],
    [{user: ids.bd, text: `<@${ids[role]}> 이어 주세요`, ts}, null],
    [{user: ids[role], text: '끝냈어요', ts}, 'bot ended its turn without a next owner'],
  ]) {
    globalThis.fetch = async () => Response.json({ok: true, messages: [message]});
    const {flags} = await sweep({dryRun: true, now, loadIssues, loadSignals: async () => ''});
    // The run signal is empty here, so a thread only just posted in waits; an hour later it is reported.
    const later = await sweep({dryRun: true, now: now + 3600_000, loadIssues, loadSignals: async () => ''});
    assert.deepEqual(flags, []);
    if (reason) assert.match(later.flags[0].reason, new RegExp(reason));
    else assert.doesNotMatch(later.flags[0]?.reason ?? '', /without a next owner/);
  }
});

const BUN = (() => { try { return execFileSync('which', ['bun'], {encoding: 'utf8'}).trim(); } catch { return null; } })();

/** bin/bot-overdue.mjs as it runs, with a stand-in for oracle-1 and for Slack. */
function overdue(t, dir, {running = [], registry, messages = [], watchOn = false}) {
  const home = mkdtempSync(join(tmpdir(), 'bo-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  mkdirSync(join(home, 'state'));
  writeFileSync(join(home, 'token'), 'x');
  writeFileSync(join(home, 'slack.json'), JSON.stringify({userSecret: 'T', tokenFiles: {T: join(home, 'token')}, stateDir: join(home, 'state')}));
  writeFileSync(join(home, 'running'), running.map(r => JSON.stringify(r)).join('\n'));
  if (registry !== undefined) writeFileSync(join(home, 'roles.json'), registry);
  writeFileSync(join(home, 'ssh'), `#!/bin/sh\nfor last; do :; done\ncase "$last" in\n *running-*) cat '${home}/running';;\n *roles.json*) cat '${home}/roles.json';;\nesac\n`);
  chmodSync(join(home, 'ssh'), 0o755);
  writeFileSync(join(home, 'slack.mjs'), `globalThis.fetch = async () => Response.json({ok: true, messages: ${JSON.stringify(messages)}});\n`);
  if (watchOn) {
    writeFileSync(join(home, 'watch.json'), '{"mode":"on"}');
    writeFileSync(join(home, 'watch-state.json'), JSON.stringify({lastOkAt: new Date().toISOString()}));
  }
  const inbox = join(home, 'inbox');
  const run = () => execFileSync(BUN, ['--preload', join(home, 'slack.mjs'), join(dir, 'bin/bot-overdue.mjs'), '--enqueue'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: {
    PATH: `${home}:${process.env.PATH}`, HOME: home, IYEN_HOME: home, DORI_INBOX_DIR: inbox, WORK_DIR: join(home, '.work'), WORK_WATCH_CONFIG: join(home, 'watch.json'),
    DORI_SLACK_CONFIG: join(home, 'slack.json'), IYEN_PRIVATE_DIR: join(dir, 'private.example'),
  }});
  const delivered = () => existsSync(inbox) ? readdirSync(inbox).filter(n => n.startsWith('overdue-')).map(n => JSON.parse(readFileSync(join(inbox, n), 'utf8')).text) : [];
  return {run, delivered};
}

test('bot-overdue waits out a role bot\'s estimate and reports it once it has passed', {skip: !BUN && 'no bun'}, t => {
  const dir = copy(t), now = Math.floor(Date.now() / 1000);
  for (const role of ['bd', FAKE]) for (const [minutes, expected] of [[60, false], [1, true]]) {
    const startedAt = (now - 900) * 1000;
    const o = overdue(t, dir, {running: [{role, channel: 'C1', thread: '1798000000.000001', startedAt}], messages: [{user: ids[role], ts: String(now - 890), text: `착수: 확인 / 예상 ${minutes}분`}]});
    const out = o.run();
    assert.equal(new RegExp(`OVERDUE ${role}|NORESULT ${role}`).test(out), expected, `${role} ${minutes}: ${out}`);
    assert.doesNotMatch(out, /NOETA/);
  }
});

const registry = roles => JSON.stringify({roles: Object.fromEntries(roles.map(role => [role, {}]))});

test('a role of roles.json that the list lacks reaches the inbox, also while the new watch is on', {skip: !BUN && 'no bun'}, t => {
  const known = overdue(t, repo, {registry: registry(['po', 'dev', 'bd'])});
  assert.doesNotMatch(known.run(), /ROLE_MISSING/);
  assert.deepEqual(known.delivered(), []);
  const lacking = overdue(t, repo, {registry: registry(['po', 'qa']), watchOn: true});
  assert.match(lacking.run(), /ROLE_MISSING qa/);
  assert.match(lacking.delivered().join(), /ROLE_MISSING qa/);
  assert.doesNotMatch(lacking.run(), /ROLE_MISSING/);
  assert.equal(lacking.delivered().length, 1);
  const unreadable = overdue(t, repo, {});
  assert.doesNotMatch(unreadable.run(), /ROLE_MISSING/);
  assert.deepEqual(unreadable.delivered(), []);
});

test('an unreadable or unexpected roles.json is not judged', () => {
  for (const [ok, stdout] of [[false, ''], [true, ''], [true, '{'], [true, '{}'], [true, '{"roles":[]}'], [false, registry(['qa'])]])
    assert.equal(missingRoles({ok, stdout}), null, stdout);
});

test('with its actor in the database, BD\'s unstarted post and silent turn are caught like another role\'s', {skip: !PG && 'WORK_DB_PG is not set'}, t => {
  const pg = database();
  t.after(() => pg.stop());
  pg.sql("INSERT INTO work.actor VALUES ('bd', 'role_bot', 'bot-test', 'iyen')");
  // Half an hour on, the machines themselves must not count as silent.
  pg.sql("UPDATE work.node SET max_silence = '1 day'");
  const at = new Date().toISOString();
  const events = (role, first) => [
    {seq: first, key: `o-${role}`, kind: 'ob.open', subject: `ob:${role}`, actor: 'iyen', at, body: {kind: 'reply', title: '답하기', holder: role, due_in: '1 hour', start_within: '10 min'}},
    {seq: first + 1, key: `r-${role}`, kind: 'run.started', subject: `run:${role}`, actor: role, at, body: {kind: 'turn', max_silence: '5 min'}},
  ];
  const send = (node, list) => pg.sql(`SELECT result || coalesce(':' || detail, '') FROM work.sync('${node}', $J$${JSON.stringify(list)}$J$::jsonb)`).split('\n');
  const asked = (role, seq) => send('mac-test', [events(role, seq)[0]]);
  const turn = (role, seq) => send('bot-test', [{...events(role, seq)[1], seq}]);
  assert.deepEqual(turn('bd', 1), ['refused:actor_not_allowed']);
  pg.sql("INSERT INTO work.node_actor VALUES ('bot-test', 'bd')");
  assert.deepEqual([asked('dev', 1), asked('bd', 2)], [['applied'], ['applied']]);
  assert.deepEqual([turn('dev', 2), send('bot-test', [{...events('bd', 3)[1], key: 'r2-bd'}])], [['applied'], ['applied']]);
  const alarms = pg.rows("SELECT rule, subject FROM work.problems(clock_timestamp() + interval '30 min') WHERE rule IN ('not_started', 'run_silent') ORDER BY rule, subject");
  assert.deepEqual(alarms.map(a => `${a.rule} ${a.subject}`), ['not_started bd', 'not_started dev', 'run_silent run:bd', 'run_silent run:dev']);
});
