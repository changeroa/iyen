// Lanes as runs: start, still alive, end. The lane record is the source, and hc says whether the terminal still runs.
import {execFile} from 'node:child_process';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {laneDone, laneFields, laneOb, laneOpened, laneRun, runEnded, who} from './events.mjs';

const CLAIM_TTL = '4 hours', RENEW_MS = 3600_000;

/** `live`, an end, or undefined when hc or the machine cannot be asked: that proves nothing. */
export function terminalState(lane, hc = 'hc', exec = execFile) {
  const hub = lane.sessionRef.hub ?? {hc, id: lane.sessionRef.id};
  return new Promise(resolve => exec(hub.hc, ['get', hub.id, '--json'], {timeout: 10_000}, (error, stdout, stderr) => {
    let found;
    try { found = JSON.parse(stdout || stderr); } catch { return resolve(undefined); }
    if (found.error) return resolve(found.error.kind === 'not_found' ? {outcome: 'lost', detail: '창을 찾을 수 없음'} : undefined);
    if (found.state !== 'finished') return resolve(found.state ? {live: true, moved: Math.max(found.status_ms ?? 0, found.created_ms ?? 0)} : undefined);
    const {signal, exit_code: code} = found;
    resolve({at: found.finished_ms, outcome: signal ? 'killed' : code === 0 ? 'ok' : 'failed', detail: signal ? `신호 ${signal}` : `종료 코드 ${code}`});
  }));
}

export function createLanes({cfg, dirs, spool, write, note, db, state = lane => terminalState(lane, cfg.hc)}) {
  const {actor} = who(cfg), seen = new Map();
  const claims = () => spool.get('claims') ?? {};
  const setClaim = (run, value) => {
    const all = claims();
    if (value) all[run] = value; else delete all[run];
    spool.set('claims', all);
  };
  const obOf = run => spool.result(`run.started:${run}:1`)?.event.body.ob_id;
  const ended = run => spool.result(`run.ended:${run}:2`) ?? spool.result(`run.ended:${run}:1`);

  /** Finished work is not opened again: the same work later is the next one, `#2`. */
  function open(lane) {
    const {run} = laneRun(lane, cfg);
    if (obOf(run)) return;
    const base = laneOb(lane);
    let ob = base, history;
    for (let n = 2; (history = spool.history(ob)).some(e => ['ob.done', 'ob.cancelled'].includes(e.kind)); n++) ob = `${base}#${n}`;
    const events = laneOpened(lane, ob, cfg);
    write([...(history.some(e => e.kind === 'ob.open') ? [] : [events.open]), events.started]);
  }
  async function close(lane) {
    const {run} = laneRun(lane, cfg), claim = claims()[run], ob = obOf(run), before = ended(run);
    const events = [];
    if (!claim?.refused) {
      let epoch = claim?.epoch;
      // Five minutes after a run ends the database takes its claim away, and the old number would be refused.
      if (before && epoch) epoch = db.connected() ? Number((await db.query('SELECT epoch FROM work.obligation WHERE ob_id = $1 AND claimed_run = $2', [ob, run]))[0]?.epoch) || undefined : undefined;
      events.push(laneDone(lane, ob, epoch, cfg));
    }
    if (before?.event.body.outcome !== 'ok') events.push(runEnded(run, actor, lane.closedAt, 'ok', '레인 닫음'));
    write(events.filter(e => !spool.has(e.key)));
    if (!claim?.refused) setClaim(run);
  }
  const settled = (lane, run) => spool.has(`run.ended:${run}:2`) && (claims()[run]?.refused || spool.has(laneDone(lane, obOf(run), undefined, cfg).key));
  async function claim(run) {
    const held = claims()[run], ob = obOf(run);
    if (!db.connected() || spool.pending() || held?.refused || (held && Date.parse(held.until) - Date.now() > 4 * 3600_000 - RENEW_MS)) return;
    try {
      const [row] = await db.query('SELECT work.claim($1, $2, $3::interval) AS epoch', [ob, run, CLAIM_TTL]);
      const epoch = Number(row.epoch), until = new Date(Date.now() + 4 * 3600_000).toISOString();
      write([{key: `ob.claimed:${ob}:${epoch}.${Date.parse(until)}`, kind: 'ob.claimed', subject: ob, actor, at: new Date().toISOString(), body: {run, epoch, until}}]);
      setClaim(run, {epoch, until});
    } catch (error) {
      if (!['AS011', 'AS012', 'AS013'].includes(error.code)) return;
      note('refusals', {code: {AS011: 'NOT_OPEN', AS012: 'WAITING', AS013: 'CLAIMED_BY'}[error.code], subject: ob, run, detail: error.message});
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
        const lane = laneFields(JSON.parse(readFileSync(path, 'utf8')));
        seen.set(path, {mtimeMs, lane});
        return [lane];
      } catch { return []; }   // being replaced, or not a lane record
    });
  };
  return {
    open,
    async pass(since) {
      const alive = [];
      for (const lane of dirs.flatMap(records)) {
        const run = laneRun(lane, cfg)?.run;
        if (!run || (lane.closedAt ?? lane.openedAt) < since && (lane.closedAt || !obOf(run))) continue;
        open(lane);
        if (lane.closedAt) { if (!settled(lane, run)) await close(lane); continue; }
        if (ended(run) || lane.sessionRef?.runtime !== 'hc') continue;
        const now = await state(lane);
        if (now?.live) {
          alive.push({run, seen_at: new Date().toISOString(), ...(now.moved ? {progress_at: new Date(now.moved).toISOString()} : {})});
          await claim(run);
        } else if (now) write([runEnded(run, actor, now.at ?? Date.now(), now.outcome, now.detail)]);
      }
      return alive;
    },
  };
}
