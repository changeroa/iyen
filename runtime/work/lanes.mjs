// Lanes as runs: start, still alive, end. The lane record that the launcher and `dori close` write is the source, so neither
// of them does anything for this. hc says whether the terminal still runs.
import {execFile} from 'node:child_process';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {laneCancelled, laneDone, laneOb, laneOpened, laneRun, runEnded, who} from './events.mjs';
import {own} from './own.mjs';

const CLAIM_MS = 4 * 3600_000, RENEW_MS = 3600_000;
const REFUSED = {AS011: 'NOT_OPEN', AS012: 'WAITING', AS013: 'CLAIMED_BY', AS020: 'HELD'};

/** `live`, an end, or undefined when hc or the machine cannot be asked: that proves nothing. */
export function terminalState(lane, hc = 'hc', exec = execFile) {
  const hub = lane.sessionRef.hub ?? {hc, id: lane.sessionRef.id};
  return new Promise(resolve => exec(hub.hc, ['get', hub.id, '--json'], {timeout: 10_000}, (error, stdout, stderr) => {
    let found;
    try { found = JSON.parse(stdout || stderr); } catch { return resolve(undefined); }
    if (found.error) return resolve(found.error.kind === 'not_found' ? {outcome: 'lost', detail: '창을 찾을 수 없음'} : undefined);
    if (!found.state) return resolve(undefined);
    // status_ms is when the status last changed. An agent at work keeps one status for hours, so only one at rest stands still.
    const rests = found.status && found.status.state !== 'working';
    if (found.state !== 'finished') return resolve({live: true, moved: rests ? Math.max(found.status_ms ?? 0, found.created_ms ?? 0) : Date.now()});
    const {signal, exit_code: code} = found;
    resolve({at: found.finished_ms, outcome: signal ? 'killed' : code === 0 ? 'ok' : 'failed', detail: signal ? `신호 ${signal}` : `종료 코드 ${code}`});
  }));
}

export function createLanes({cfg, dirs, workdir, spool, write, note, db, state = lane => terminalState(lane, cfg.hc)}) {
  const {actor} = who(cfg), seen = new Map(), settled = new Set(), failed = new Set();
  const claims = () => spool.get('claims') ?? {};
  const setClaim = (run, value) => {
    const all = claims();
    if (value) all[run] = value; else delete all[run];
    spool.set('claims', all);
  };
  const obOf = run => spool.result(`run.started:${run}:1`)?.event.body.ob_id;
  const ended = run => spool.has(`run.ended:${run}:2`) || spool.has(`run.ended:${run}:1`);

  /** Finished work is not opened again: the same work later is the next one, `#2`. */
  function open(lane, run) {
    if (obOf(run)) return;
    const base = laneOb(lane);
    let ob = base, history;
    for (let n = 2; (history = spool.history(ob)).some(e => ['ob.done', 'ob.cancelled'].includes(e.kind)); n++) ob = `${base}#${n}`;
    const events = laneOpened(lane, ob, cfg), fresh = !history.some(e => e.kind === 'ob.open');
    // The lead launched it, so its registration is not news to the lead (IYEN-400).
    if (fresh && lane.openedByLead) try { own(ob, 1, workdir); } catch (error) { console.error('work_own_mark_failed ' + error.message); }
    write([...(fresh ? [events.open] : []), events.started]);
  }
  /** Waits for the database: only it knows whether the work is still this lane's, or was given to someone else meanwhile. */
  async function close(lane, run) {
    // Only this lane's own unsent records hold it back: another lane's must not, or one lane closes per pass.
    const ob = obOf(run), unsent = subject => spool.history(subject).some(e => !e.sent);
    if (!db.connected() || unsent(ob) || unsent(run)) return;
    const [now] = await db.query(`SELECT r.outcome, o.state, o.holder, o.claimed_run, o.epoch::float8 AS epoch
      FROM work.run r LEFT JOIN work.obligation o ON o.ob_id = r.ob_id WHERE r.run_id = $1`, [run]);
    if (!now) return;
    const mine = now.state === 'open' && now.holder === actor && [null, run].includes(now.claimed_run);
    // A cancelled lane's work was not done. It stays open only when the successor lane carries the same work on.
    const next = lane.cancelled?.successor && [...seen.values()].find(v => v.lane.key === lane.cancelled.successor)?.lane;
    const end = !mine ? [] : !lane.cancelled ? [laneDone(lane, ob, now.claimed_run ? now.epoch : undefined, cfg)] :
      next && laneOb(next) === ob.split('#')[0] ? [] : [laneCancelled(lane, ob, cfg)];
    write([...end, ...(!now.outcome || now.outcome === 'lost' ?
      [runEnded(run, actor, lane.closedAt, 'ok', lane.cancelled ? '레인 취소' : '레인 닫음')] : [])].filter(e => !spool.has(e.key)));
    settled.add(run);
    setClaim(run);
  }
  async function claim(run) {
    const held = claims()[run], ob = obOf(run);
    if (!db.connected() || spool.pending() || held?.refused || (held && Date.parse(held.until) - Date.now() > CLAIM_MS - RENEW_MS)) return;
    try {
      // A claim asks nothing about the holder, so work that was given to someone else would be taken back.
      if (!(await db.query('SELECT 1 FROM work.run r JOIN work.obligation o USING (ob_id) WHERE r.run_id = $1 AND r.ended_at IS NULL AND o.holder = $2', [run, actor])).length) return;
      const [{epoch}] = await db.query("SELECT work.claim($1, $2, '4 hours')::float8 AS epoch", [ob, run]);
      const until = new Date(Date.now() + CLAIM_MS).toISOString();
      write([{key: `ob.claimed:${ob}:${epoch}.${Date.parse(until)}`, kind: 'ob.claimed', subject: ob, actor, at: new Date().toISOString(), body: {run, epoch, until}}]);
      setClaim(run, {until});
    } catch (error) {
      if (!REFUSED[error.code]) return console.error('claim_failed ' + error.message);
      note('refusals', {code: REFUSED[error.code], subject: ob, run, detail: error.message});
      setClaim(run, {refused: true});
    }
  }
  const records = dir => {
    let names;
    try { names = readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return names.filter(name => name.endsWith('.json')).flatMap(name => {
      const path = join(dir, name);
      try {
        const {mtimeMs} = statSync(path), old = seen.get(path);
        if (old?.mtimeMs === mtimeMs) return [old.lane];
        const {key, title, task, thread, done, openedAt, closedAt, cancelled, sessionRef, openedByLead} = JSON.parse(readFileSync(path, 'utf8'));
        const lane = {key, title, task, thread, done, openedAt, closedAt, cancelled, sessionRef, openedByLead};
        seen.set(path, {mtimeMs, lane});
        return [lane];
      } catch { return []; }   // being replaced, or not a lane record
    });
  };
  /** One lane. Returns it as alive, or nothing. */
  async function look(lane, since) {
    const run = laneRun(lane, cfg)?.run;
    if (!run || settled.has(run) || ((lane.closedAt ?? lane.openedAt) < since && (lane.closedAt || !obOf(run)))) return;
    open(lane, run);
    if (lane.closedAt) return close(lane, run);
    if (ended(run)) return;
    const now = await state(lane);
    if (now?.live) {
      const seenAlive = {run, seen_at: new Date().toISOString(), progress_at: new Date(now.moved ?? Date.now()).toISOString()};
      await claim(run);
      return seenAlive;
    }
    if (now) write([runEnded(run, actor, now.at ?? Date.now(), now.outcome, now.detail)]);
  }
  /** Looks at every lane once. Returns the runs that are alive. A record that cannot be handled does not stop the others. */
  return async function pass(since) {
    const alive = [];
    for (const lane of dirs.flatMap(records)) {
      try {
        const found = await look(lane, since);
        if (found) alive.push(found);
        failed.delete(lane.key);
      } catch (error) {
        if (failed.has(lane.key)) continue;   // told once, not every minute
        failed.add(lane.key);
        note('alerts', {code: 'LANE_FAILED', lane: lane.key, detail: error.message});
      }
    }
    return alive;
  };
}
