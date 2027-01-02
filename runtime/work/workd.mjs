// workd: this machine's ledger of what its programs did, sent on to the work database. Programs only wait for the ledger.
// It sends no message to anyone: what it has to say goes to files in ~/.work.
import {appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {inboxDir, root, settings} from '../inbox.mjs';
import {serviceLock} from '../service-lock.mjs';
import {disabled, isMain, socketPath, workDir} from './client.mjs';
import {createCommands, errorOf, LOOK, refusal} from './commands.mjs';
import {connect as connectDb} from './db.mjs';
import {who} from './events.mjs';
import {createLanes} from './lanes.mjs';
import {scanInbox} from './scan.mjs';
import {Spool} from './spool.mjs';
import {scanWindows} from './windows.mjs';

/** The machines whose terminals are watched (IYEN-410). config.json `windows` overrides it. */
const WATCHED = ['oracle-1', 'mac-mini', 'jomarchy'];
const BATCH = 200, MINUTE = 60_000, OFFLINE_ALERT_MS = 5 * MINUTE, MAX_REQUEST = 1024 * 1024, LOOK_BACK_MS = 21 * 24 * 60 * MINUTE;
/** The files of other programs that are read again: the inboxes and the lane records. */
export function sources(cfg) {
  const home = path => path.replace(/^~(?=\/)/, homedir()), {dutyInbox} = settings();
  return {
    inboxes: (cfg.inboxes ?? [inboxDir(), ...(dutyInbox ? [dutyInbox] : [])]).map(home),
    lanes: (cfg.lanes ?? [join(process.env.DORI_STATE_DIR ?? join(root, 'state'), 'lanes')]).map(home),
    turns: home(cfg.turns ?? '~/roles/metrics/turns.jsonl'),
  };
}
export async function createWorkd({dir = workDir(), cfg = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), connect = connectDb, laneState, backoff = 1000, catchUpMs = 5 * MINUTE, intakeMs = 10_000, minuteMs = MINUTE, windowsMs = MINUTE / 2, scan = scanWindows} = {}) {
  const {node, actor} = who(cfg);
  if (!/^[a-z0-9-]{2,40}$/.test(node)) throw new Error('config_node_required');
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const release = await serviceLock(join(dir, 'workd.lock'));
  const spool = new Spool(join(dir, 'spool.db'));
  const note = (file, record) => appendFileSync(join(dir, file === 'refusals' ? 'refusals.jsonl' : 'workd-alerts.jsonl'), JSON.stringify({at: new Date().toISOString(), node, ...record}) + '\n', {mode: 0o600});
  if (spool.get('since') === undefined) spool.set('since', new Date().toISOString());
  // Never as far back as the ledger is pruned, or old records would come in again.
  const since = () => new Date(Math.max(Date.parse(cfg.since ?? spool.get('since')), Date.now() - LOOK_BACK_MS)).toISOString();

  let conn = null, connecting = null, stopped = false, flushing = null, failures = 0, offlineSince = Date.now(), offlineTold = false, halted = null, tailTold = false, cap = BATCH;
  const waiting = new Map(), timers = new Set(), sockets = new Set();
  const later = (fn, ms) => { const timer = setTimeout(() => { timers.delete(timer); if (!stopped) fn(); }, ms); timers.add(timer); return timer; };
  const db = {connected: () => conn !== null, query: (text, values) => conn.query(text, values)};

  function write(events, how) {
    if (!events.length) return [];
    const out = spool.write(events, {since: Date.parse(since()), ...how});
    out.forEach((row, i) => { if (row.clash) note('refusals', {code: 'KEY_CLASH', key: row.key, kind: events[i].kind}); });
    if (out.some(row => !row.known)) wake();
    return out;
  }
  let flushTimer = null;
  function wake(ms = 0) {
    if (stopped || flushTimer?.due <= Date.now() + ms) return;
    if (flushTimer) { clearTimeout(flushTimer.timer); timers.delete(flushTimer.timer); }
    // While the database is away its own retry clock runs; a new event does not make it try sooner.
    const wait = conn || !failures ? ms : Math.max(ms, retryAt - Date.now());
    flushTimer = {due: Date.now() + wait, timer: later(() => { flushTimer = null; void flush(); }, wait)};
  }
  let retryAt = 0;

  async function online() {
    if (conn) return;
    connecting ??= (async () => {
      if (!cfg.db) throw new Error('db_not_configured');
      let mine;
      mine = await connect(cfg.db, () => { if (conn === mine) lost(); });
      try {
        const [row] = await mine.query('SELECT last_seq::float8 AS last_seq FROM work.node WHERE node_id = $1', [node]);
        if (!row) throw Object.assign(new Error('unknown_node: ' + node), {code: 'AS002'});
        if (row.last_seq > spool.last()) halt(`DB는 ${row.last_seq}번까지 받았는데 장부는 ${spool.last()}번까지예요`);
        else { const again = spool.resend(row.last_seq); if (again) note('alerts', {code: 'RESEND', after: row.last_seq, events: again}); }
      } catch (error) { mine.end(); throw error; }
      conn = mine; failures = 0; offlineTold = false; offlineSince = null; tailTold = false;
    })().finally(() => { connecting = null; });
    return connecting;
  }
  function lost() { const old = conn; conn = null; offlineSince ??= Date.now(); old?.end(); }
  // Without its old ledger this machine would reuse numbers, so it stops sending until it gets a new node name.
  function halt(why) { if (!halted) { halted = why; note('alerts', {code: 'SEQ_REUSED', detail: `${why}. 새 기기 이름으로 등록해 주세요`}); } }

  const flush = () => flushing ??= send().catch(error => {
    if (conn && !/^(22|40|54|57014)/.test(error.code ?? '')) lost();
    failures++;
    // The same batch goes out again: every event has its key. One the server cannot take in time is halved.
    if (/^(22|54|57014)/.test(error.code ?? '')) cap = Math.max(1, cap >> 1);
    if (failures === 1 || failures % 60 === 0) console.error('flush_failed ' + (error.code ?? '') + ' ' + error.message);
    const wait = Math.min(60_000, backoff * 2 ** Math.min(failures - 1, 6)) * (0.5 + Math.random() / 2);
    retryAt = Date.now() + wait;
    if (offlineSince && !offlineTold && Date.now() - offlineSince > OFFLINE_ALERT_MS) { offlineTold = true; note('alerts', {code: 'DB_OFFLINE', since: new Date(offlineSince).toISOString(), pending: spool.pending()}); }
    wake(wait);
  }).finally(() => { flushing = null; if (conn && !failures && !halted && spool.pending()) wake(); });
  async function send() {
    if (disabled(dir)) return wake(minuteMs);
    await online();
    if (halted) return wake(minuteMs);
    let batch;
    do {
      batch = spool.batch(cap);
      const rows = await conn.query('SELECT seq::float8 AS seq, result, detail FROM work.sync($1, $2::jsonb)', [node, JSON.stringify(batch)]);
      const answers = new Map(rows.map(({seq, result, detail}) => [seq, detail ? `${result}:${detail}` : result]));
      if ([...answers.values()].some(v => v.includes('seq_reused'))) return halt('같은 번호에 다른 기록이 이미 있어요');
      if (batch.some(e => !answers.has(e.seq))) throw new Error('sync_incomplete');
      spool.mark(answers);
      for (const e of batch) {
        const sent = answers.get(e.seq), code = errorOf(sent);
        if (code) note('alerts', {code, key: e.key, kind: e.kind, result: sent});
        waiting.get(e.key)?.forEach(done => done(sent));
      }
      failures = 0; cap = Math.min(BATCH, cap * 2);
    } while (spool.pending());
    if (!tailTold) { await conn.query('SELECT work.declare_tail($1, $2)', [node, spool.last()]); tailTold = true; }
    wake(minuteMs);
  }
  const answered = (key, ms) => new Promise(resolve => {
    const finish = value => { clearTimeout(timer); const rest = (waiting.get(key) ?? []).filter(f => f !== finish); rest.length ? waiting.set(key, rest) : waiting.delete(key); resolve(value); };
    const timer = setTimeout(() => finish(spool.result(key)?.sent ?? null), ms);
    waiting.set(key, [...(waiting.get(key) ?? []), finish]);
    const sent = spool.result(key)?.sent;
    if (sent) finish(sent);
  });

  const commands = createCommands({cfg, dir, db, spool, write});
  const places = sources(cfg), seen = new Map(), lanes = createLanes({cfg, dirs: places.lanes, workdir: dir, spool, write, note, db, ...(laneState ? {state: laneState} : {})});
  async function catchUp() {
    let added = 0;
    for (const inbox of places.inboxes) added += await scanInbox({dir: inbox, cfg, spool, write, since: Date.parse(since()), seen});
    return added;
  }
  function intake() {
    let names;
    try { names = readdirSync(join(dir, 'fallback')).filter(name => name.endsWith('.json')).sort(); } catch { return 0; }
    for (const name of names) {
      const path = join(dir, 'fallback', name);
      try { write(JSON.parse(readFileSync(path, 'utf8')).events ?? []); rmSync(path); }
      catch (error) {
        if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError)) throw error;   // a full disk is not the file's fault
        renameSync(path, path + '.bad'); note('alerts', {code: 'BAD_FALLBACK', file: name, detail: error.message});
      }
    }
    return names.length;
  }
  /** Deadlines of the last copy still count while the database is away. Each is written once. */
  function dueLocally() {
    const copy = spool.get('open_copy'), told = spool.get('due_told') ?? [];
    if (!copy || db.connected()) return;
    const due = [...copy.rows.filter(r => !r.waits_for && r.who === actor).map(r => ({id: r.ob_id, at: r.due_at, title: r.title})), ...copy.schedules.map(r => ({id: r.schedule_id, at: r.late_at, title: r.title}))]
      .filter(r => Date.parse(r.at) < Date.now() && !told.includes(`${r.id} ${r.at}`));
    for (const r of due) note('alerts', {code: 'DUE_OFFLINE', subject: r.id, due_at: r.at, title: r.title});
    if (due.length) spool.set('due_told', [...told, ...due.map(r => `${r.id} ${r.at}`)].slice(-1000));
  }
  async function minute() {
    const alive = await lanes(since());
    if (!db.connected()) return dueLocally();
    if (alive.length) await db.query('SELECT work.beat($1, $2::jsonb)', [node, JSON.stringify(alive)]);
    const rows = await db.query('SELECT ob_id, kind, title, due_at, state, waits_for, source_ref, rev, epoch::float8 AS epoch, who FROM work.v_open ORDER BY due_at');
    const schedules = await db.query("SELECT schedule_id, title, next_due_at + grace AS late_at FROM work.schedule WHERE node_id = $1 AND disabled_at IS NULL AND next_due_at < now() + interval '24 hours'", [node]);
    spool.set('open_copy', {at: new Date().toISOString(), rows, schedules});
  }
  // What the terminals are doing is a picture of now, not a fact of the ledger: what cannot be sent is dropped.
  async function windows() {
    if (!db.connected()) return;
    const started = Date.now(), seen = await scan({hc: cfg.hc});
    if (!db.connected()) return;
    await db.query('SELECT work.observe($1, $2::jsonb)', [node, JSON.stringify({...seen, age_ms: Date.now() - started})]);
  }
  const every = (name, fn, ms) => {
    const run = async () => {
      try { if (!disabled(dir)) await fn(); } catch (error) { console.error(name + '_failed ' + error.message); }
      later(run, ms);
    };
    return run();
  };

  async function handle(request) {
    if (request.op === 'ping') return {ok: true, node, pending: spool.pending(), last: spool.last(), connected: db.connected(), halted, disabled: disabled(dir)};
    if (disabled(dir)) return request.op === 'write' ? {queued: false, disabled: true} : {error: 'OFFLINE', detail: 'disabled'};
    if (request.op === 'write') {
      let results;
      try { results = write(request.events ?? []); } catch (error) { if (error instanceof TypeError) return {queued: false, refused: error.message}; throw error; }
      if (!request.wait) return {queued: true, results};
      const until = Date.now() + request.wait;
      for (const row of results) {
        const sent = await answered(row.key, Math.max(0, until - Date.now()));
        if (sent) { row.result = sent; const error = errorOf(sent); if (error) row.error = error; }
      }
      let look;
      if (request.look && db.connected() && results.every(row => row.result)) {
        const [text, shape] = LOOK[request.look.name];
        look = shape(await db.query(text, [request.look.key]), request.look.key);
      }
      return {queued: true, results, ...(look ? {look} : {})};
    }
    if (!Object.hasOwn(commands, request.op)) return {error: 'REFUSED', detail: 'unknown_op'};
    return await commands[request.op](request);
  }
  const server = createServer(socket => {
    let text = '';
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', async chunk => {
      text += chunk;
      if (text.length > MAX_REQUEST) return socket.destroy();
      if (!text.endsWith('\n')) return;
      let answer;
      const line = text; text = '';
      // A ledger that cannot be written answers with an error, and the caller keeps the record in a file.
      try { answer = await handle(JSON.parse(line)); } catch (error) { answer = refusal(error); }
      socket.end(JSON.stringify(answer) + '\n');
    });
  });

  return {
    spool, handle, flush, intake, catchUp, minute, windows, write,
    get connected() { return db.connected(); },
    get halted() { return halted; },
    async start() {
      intake();                                          // what was kept while workd was away comes first
      rmSync(socketPath(dir), {force: true});
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath(dir), resolve); });
      chmodSync(socketPath(dir), 0o600);
      wake();
      void every('intake', intake, intakeMs);
      void every('catch_up', catchUp, catchUpMs);
      void every('minute', minute, minuteMs);
      if (cfg.windows ?? WATCHED.includes(node)) void every('windows', windows, windowsMs);
      void every('prune', () => spool.prune(), 24 * 60 * MINUTE);
      console.log(`WORKD ${node} last=${spool.last()} pending=${spool.pending()}`);
    },
    async stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      server.close();
      for (const socket of sockets) socket.destroy();
      const old = conn; conn = null; await old?.end();
      await flushing?.catch(() => {});
      spool.close();
      rmSync(socketPath(dir), {force: true});
      await release();
    },
  };
}
if (isMain(import.meta.url)) {
  const workd = await createWorkd().catch(error => { console.error('workd_not_started ' + error.message); process.exit(1); });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void workd.stop().finally(() => process.exit(0)));
  await workd.start();
}
