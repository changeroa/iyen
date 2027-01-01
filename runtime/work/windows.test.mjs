// IYEN-410: what is read from hc, what work.observe makes of it, and what work.sessions shows at a fixed time.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {database, machine, NODE, PG, until} from './fixtures.mjs';
import {shape, table} from './sessions.mjs';
import {scanWindows, sockets} from './windows.mjs';
import {createWorkd} from './workd.mjs';

/** A fake hc: answers by the command, and an Error stands for a call that did not come back. */
function hc(answers) {
  const calls = [];
  return {calls, exec: (_, args, options, done) => {
    calls.push(args.join(' '));
    const found = answers[args[0] === 'get' ? `get ${args[1]}` : args[0]];
    if (found instanceof Error) return done(found, '', '');
    done(null, typeof found === 'string' ? found : JSON.stringify(found), '');
  }};
}
const up = async () => true;
const live = (more = {}) => ({state: 'live', created_ms: 1000, ...more});

test('the collector reads running windows of this machine and keeps one bad answer to its own window', async () => {
  const fake = hc({ls: {terminals: ['t1', 't2', 't3', 't4', 't5', 'mac-mini/t9'].map(address => ({address, state: 'live'})).concat({address: 't6', state: 'finished'})},
    'get t1': live({status: {state: 'working'}, labels: {'work.run': 'run:a, run:b,junk'}}), 'get t2': live({status: {state: 'done'}}),
    'get t3': 'not json', 'get t4': {error: {kind: 'not_found'}}, 'get t5': Object.assign(new Error('late'), {killed: true})});
  const seen = await scanWindows({exec: fake.exec, running: up});
  assert.equal(seen.error, null);
  assert.deepEqual(seen.windows, [
    {address: 't1', born_ms: 1000, status: 'working', run_ids: ['run:a', 'run:b']},
    {address: 't2', born_ms: 1000, status: 'done', run_ids: []},
    {address: 't3', bad: true, error: 'bad_response'}, {address: 't5', bad: true, error: 'timeout'}]);
  assert.ok(!fake.calls.some(c => c.includes('mac-mini') || c.includes('t6')));
});

test('the collector says why hc could not be asked, and runs no hc command when no core listens', async () => {
  const down = hc({});
  assert.equal((await scanWindows({exec: down.exec, running: async () => false})).error, 'hc_unavailable');
  assert.deepEqual(down.calls, []);
  assert.equal((await scanWindows({exec: hc({ls: Object.assign(new Error(), {killed: true})}).exec, running: up})).error, 'timeout');
  assert.equal((await scanWindows({exec: hc({ls: 'broken'}).exec, running: up})).error, 'bad_response');
  assert.deepEqual(sockets({XDG_RUNTIME_DIR: '/run/u'}, '/h'), ['/run/u/herdr-core/default.sock', '/h/.local/state/herdr-core/default/default.sock']);
});

const T = Date.parse('2026-02-01T00:00:00Z');
const iso = s => new Date(T + s * 1000).toISOString();
const q = value => `'${JSON.stringify(value).replaceAll("'", "''")}'`;
const win = (address, status = 'working', more = {}) => ({address, born_ms: T - 3_600_000, status, run_ids: [], ...more});

test('windows are joined to runs and work, judged by time, and reading changes nothing', {skip: !PG && 'WORK_DB_PG not set'}, async t => {
  const db = database();
  t.after(() => db.stop());
  db.sql(`INSERT INTO work.node (node_id) VALUES ('oracle-1'), ('mac-mini'), ('jomarchy');`);
  const ob = (id, more = {}) => {
    const r = {kind: 'deliver', title: id, holder: 'iyen', due: iso(86_400), ...more};
    db.sql(`INSERT INTO work.obligation (ob_id, kind, title, root_id, ticket, requested_by, holder, due_at, opened_at) VALUES ('ob:${id}', '${r.kind}', '${r.title}', 'ob:${id}', ${r.ticket ? `'${r.ticket}'` : 'NULL'}, 'iyen', '${r.holder}', '${r.due}', '${iso(-7200)}')`);
  };
  const run = (id, address, obId, {started = -3000, ended} = {}) => db.sql(`INSERT INTO work.run (run_id, kind, actor_id, node_id, address, ob_id, started_at, last_seen_at, ended_at, outcome)
    VALUES ('run:${id}', 'lane', 'iyen', 'mac-test', '${address}', ${obId ? `'ob:${obId}'` : 'NULL'}, '${iso(started)}', '${iso(started)}', ${ended === undefined ? 'NULL, NULL' : `'${iso(ended)}', 'ok'`})`);
  const observe = (node, s, windows, error = null) => db.sql(`SELECT work.observe('${node}', ${q({age_ms: 0, error, windows})}, '${iso(s)}')`);
  const sessions = (s = 0) => db.rows(`SELECT * FROM work.sessions('${iso(s)}')`);
  const of = (rows, id) => rows.filter(r => r.ob_id === `ob:${id}`);
  const one = (rows, id) => { assert.equal(of(rows, id).length, 1, id); return of(rows, id)[0]; };
  const view = (s = 0, all = false) => table(shape({judged_at: iso(s), rows: sessions(s)}, all), all);

  // The same window name on two machines, a lane closed before it was ever seen, a reused address, two candidates,
  // a role bot's window named by its label, work without a window and work on the machine that is not asked.
  ob('a'); run('a', 'oracle-1/t1', 'a');
  ob('b'); run('b', 'jomarchy/t1', 'b');
  ob('skills-2up-0101'); run('s', 'jomarchy/t7', 'skills-2up-0101');
  ob('agent-office-art'); run('art', 'jomarchy/t8', 'agent-office-art', {ended: -100});
  ob('reused'); run('reused', 'oracle-1/t2', 'reused', {started: -5000});
  ob('twice'); run('twice', 'oracle-1/dev', 'twice'); run('twice2', 'oracle-1/dev', 'twice');
  ob('two-windows'); run('tw', 'oracle-1/plan', 'two-windows');
  ob('plain');
  // The picture's first case: the drawing window rests until the image limit lifts, and the deadline has passed.
  ob('image-limit', {due: iso(-1860)}); run('img', 'jomarchy/t2', 'image-limit');
  db.sql(`UPDATE work.run SET quiet_until = '${iso(3600)}' WHERE run_id = 'run:img'`);
  ob('air'); run('air', 'jos-macbook-air/t3', 'air');
  for (let i = 0; i < 111; i++) ob(`reply-${i}`, {kind: 'reply', due: iso(i < 11 ? -60 : 3600)});
  ob('urgent', {due: iso(-30)});
  // Replies that a bot turn already worked on stay in the count, and are folded once that run has ended.
  for (let i = 0; i < 40; i++) run(`turn-${i}`, 'oracle-1/dev-x', `reply-${i}`, {ended: -100});
  run('now', 'oracle-1/dev-x', 'reply-50');
  const before = db.sql('SELECT md5(string_agg(o::text, \'|\' ORDER BY ob_id)) || (SELECT md5(string_agg(r::text, \'|\' ORDER BY run_id)) FROM work.run r) FROM work.obligation o');

  const bot = win('t5', 'done', {run_ids: ['run:twice', 'run:twice2']});
  observe('oracle-1', 0, [win('t1'), win('t2', 'working', {born_ms: T - 1000}), bot, win('t6', 'working', {run_ids: ['run:tw']}), win('t9', 'working', {run_ids: ['run:tw']}),
    win('t4', null), win('t10', 'working')]);
  observe('jomarchy', 0, [win('t1', 'done'), win('t2', 'done')]);
  let rows = sessions();
  assert.deepEqual([one(rows, 'a').window_state, one(rows, 'a').node_id], ['working', 'oracle-1']);
  assert.deepEqual([one(rows, 'b').window_state, one(rows, 'b').node_id, one(rows, 'b').priority], ['stopped', 'jomarchy', 3]);
  for (const id of ['skills-2up-0101', 'agent-office-art']) assert.deepEqual([one(rows, id).window_state, one(rows, id).priority], ['gone', 2], id);
  assert.deepEqual([one(rows, 'reused').window_link, one(rows, 'reused').window_state], ['unresolved', 'unknown']);
  assert.deepEqual(of(rows, 'twice').map(r => [r.run_id, r.window_state, r.shared]).sort(), [['run:twice', 'stopped', 2], ['run:twice2', 'stopped', 2]]);
  assert.deepEqual([one(rows, 'two-windows').window_link, one(rows, 'two-windows').window_state], ['ambiguous', null]);
  assert.deepEqual([one(rows, 'plain').window_link, one(rows, 'plain').window_state], [null, null]);
  assert.equal(one(rows, 'air').watched, false);
  const image = () => one(sessions(), 'image-limit');
  assert.deepEqual([image().window_state, image().waits, image().priority], ['stopped', ['quiet'], 1]);
  assert.match(view().split('\n').find(l => l.includes('image-limit')), /기한이 지났어요 .*멈춤.*예정된 대기/);
  // With the deadline moved past the limit it is a plain wait; without the wait it would be a stopped window to act on.
  db.sql(`UPDATE work.obligation SET due_at = '${iso(7200)}' WHERE ob_id = 'ob:image-limit'`);
  assert.equal(image().priority, 4);
  db.sql(`UPDATE work.run SET quiet_until = NULL WHERE run_id = 'run:img'`);
  assert.equal(image().priority, 3);
  db.sql(`UPDATE work.run SET quiet_until = '${iso(3600)}' WHERE run_id = 'run:img'; UPDATE work.obligation SET due_at = '${iso(-1860)}' WHERE ob_id = 'ob:image-limit'`);
  assert.equal(rows.filter(r => !r.ob_id && !r.run_id && r.address === 't10').length, 1);
  assert.ok(!rows.some(r => r.address === 't4'), 'a shell that reports nothing and belongs to nothing is not kept');
  assert.equal(rows[0].ob_id.startsWith('ob:reply') || ['ob:urgent', 'ob:image-limit'].includes(rows[0].ob_id), true);

  const shown = view();
  for (const text of ['jos-macbook-air · 안 봄', '창을 쓰지 않음', '어떤 창인지 확인해 주세요', '창이 닫혔는데 일이 안 끝났어요', '업무 없음', 'urgent',
    '열린 답글 iyen: 111건 · 기한 지남 11건']) assert.ok(shown.includes(text), text);
  assert.ok(!shown.includes('reply-5 '));
  assert.deepEqual(shown.split('\n').filter(l => /\| reply-\d/.test(l)).map(l => l.match(/reply-\d+/)[0]), ['reply-50']);
  assert.equal(view(0, true).split('\n').filter(l => l.includes('| reply-')).length, 111);

  // 180 seconds is still fresh, the next one is not; the old word is shown up to 300 seconds.
  const at = s => one(sessions(s), 'a');
  assert.deepEqual([179, 180, 181, 300, 301].map(s => [at(s).window_state, at(s).prev_state]),
    [['working', null], ['working', null], ['unknown', 'working'], ['unknown', 'working'], ['unknown', null]]);
  // A failed try makes it unknown at once, an older scan that arrives late changes nothing.
  observe('oracle-1', 30, [], 'timeout');
  assert.deepEqual([at(30).window_state, at(30).reason, at(30).prev_state], ['unknown', 'timeout', 'working']);
  observe('oracle-1', 10, [win('t1', 'done')]);
  assert.equal(at(30).reason, 'timeout');
  // One unreadable window keeps its last value; the others are renewed.
  observe('oracle-1', 60, [{address: 't1', bad: true}, bot]);
  assert.deepEqual([at(60).window_state, at(60).reason], ['unknown', 'bad_response']);
  assert.equal(of(sessions(60), 'twice')[0].window_state, 'stopped');
  assert.equal(db.sql('SELECT md5(string_agg(o::text, \'|\' ORDER BY ob_id)) || (SELECT md5(string_agg(r::text, \'|\' ORDER BY run_id)) FROM work.run r) FROM work.obligation o'), before);

  // A window closed with its work still open stays "gone" after 25 hours, by address and by label; once closed it is removed.
  const day = 90_000;
  observe('oracle-1', 90, []);
  observe('oracle-1', day, []);
  observe('jomarchy', day, []);
  rows = sessions(day);
  for (const id of ['a', 'b', 'skills-2up-0101']) assert.equal(one(rows, id).window_state, 'gone', id);
  assert.deepEqual(of(rows, 'twice').map(r => r.window_state), ['gone', 'gone']);
  db.sql(`UPDATE work.run SET ended_at = '${iso(day)}', outcome = 'ok' WHERE ended_at IS NULL;
    UPDATE work.obligation SET state = 'done', evidence = 'x', closed_at = '${iso(day)}'`);
  // jomarchy's window was first missed at `day`, so it is kept for a day from then.
  observe('oracle-1', 2 * day, []);
  observe('jomarchy', 2 * day, []);
  assert.equal(db.sql('SELECT count(*) FROM work.window'), '0');
});

test('a lane whose window was never read says why, from the first look on', {skip: !PG && 'WORK_DB_PG not set'}, async t => {
  const db = database();
  t.after(() => db.stop());
  db.sql(`INSERT INTO work.node (node_id) VALUES ('oracle-1');
    INSERT INTO work.run (run_id, kind, actor_id, node_id, address, started_at, last_seen_at) VALUES ('run:first', 'lane', 'iyen', 'mac-test', 'oracle-1/t1', '${iso(-3000)}', '${iso(-3000)}');`);
  const observe = (s, windows, error = null) => db.sql(`SELECT work.observe('oracle-1', ${q({age_ms: 0, error, windows})}, '${iso(s)}')`);
  const seen = s => db.rows(`SELECT window_state, reason FROM work.sessions('${iso(s)}') WHERE run_id = 'run:first'`)[0];
  observe(0, [], 'hc_unavailable');
  assert.deepEqual(seen(0), {window_state: 'unknown', reason: 'hc_unavailable'});
  observe(30, [{address: 't1', bad: true, error: 'timeout'}]);
  assert.deepEqual(seen(30), {window_state: 'unknown', reason: 'timeout'});
  observe(60, [win('t1')]);
  assert.deepEqual(seen(60), {window_state: 'working', reason: null});
  observe(90, [{address: 't1', bad: true, error: 'timeout'}]);
  assert.deepEqual(seen(90), {window_state: 'unknown', reason: 'timeout'});
});

test('a machine records only its own windows, and only a node account can', {skip: !PG && 'WORK_DB_PG not set'}, async t => {
  const db = database();
  t.after(() => db.stop());
  const call = node => `SET SESSION AUTHORIZATION mac; SELECT work.observe('${node}', '{"windows":[{"address":"t1","born_ms":1,"status":"working"}]}'); SELECT count(*) FROM work.sessions();`;
  assert.match(db.sql(call('mac-test')), /1$/);
  assert.throws(() => db.sql(call('bot-test')), /node_mismatch/);
  assert.throws(() => db.sql("SET SESSION AUTHORIZATION mac; UPDATE work.window SET state = 'gone'"), /permission denied/);
});

test('workd sends what it sees and `work sessions` reads it from the database; without one it is an error, not an empty table', {skip: !PG && 'WORK_DB_PG not set'}, async t => {
  const db = database();
  t.after(() => db.stop());
  const m = machine(t, {db: db.config(), windows: true}), old = process.env.WORK_DIR;
  process.env.WORK_DIR = m.dir;
  t.after(() => old === undefined ? delete process.env.WORK_DIR : process.env.WORK_DIR = old);
  const scan = async () => ({age_ms: 0, error: null, windows: [{address: 't1', born_ms: 1, status: 'working', run_ids: []}]});
  const workd = await createWorkd({dir: m.dir, cfg: m.cfg, backoff: 30, windowsMs: 50, scan});
  await workd.start();
  t.after(() => workd.stop());
  const cli = (...args) => new Promise(resolve => execFile(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), ...args], {env: {...process.env, WORK_DIR: m.dir}},
    (error, stdout) => resolve({stdout, code: error?.code ?? 0})));
  await until(() => db.sql('SELECT count(*) FROM work.window') === '1', 'observed');
  const text = await cli('sessions');
  assert.equal(text.code, 0);
  assert.match(text.stdout, new RegExp(`업무 없음 \\| ${NODE}/t1 \\| 도는 중`));
  assert.match(text.stdout, /jos-macbook-air · 안 봄/);
  assert.equal(JSON.parse((await cli('sessions', '--json')).stdout).rows[0].window_state, 'working');
  db.pg('stop');
  const down = await cli('sessions');
  assert.equal(down.code, 1);
  assert.equal(JSON.parse(down.stdout).error, 'OFFLINE');
});
