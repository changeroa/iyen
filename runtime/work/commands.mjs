// What workd does for a `work` command that needs the database: claims, places, checks and reading. Facts go through the ledger.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {connect} from './db.mjs';
import {who} from './events.mjs';
import {Refused} from './refused.mjs';
import {wakeSnapshot} from './wake-query.mjs';

const STATES = {AS010: 'NOT_FOUND', AS011: 'NOT_OPEN', AS012: 'WAITING', AS013: 'CLAIMED_BY', AS020: 'HELD', AS021: 'BUSY', AS030: 'REFUSED', AS040: 'OFFLINE', AS041: 'REFUSED'};
export const refusal = error => {
  if (error instanceof Refused) return {error: error.code, ...(error.detail ? {detail: error.detail} : {}), ...error.more};
  const known = STATES[error.code] ?? (/^(22|23|42)/.test(error.code ?? '') ? 'REFUSED' : 'OFFLINE');
  return {error: known, detail: error.message};
};
/** The name the interface gives a result the database refused, or undefined when it did not. */
export function errorOf(sent) {
  if (!sent || /^(applied|duplicate$|parked|duplicate:parked)/.test(sent)) return undefined;
  const why = sent.replace(/^duplicate:/, '').replace(/^(conflict|invalid|refused):?/, '');
  if (sent.startsWith('key_clash')) return 'KEY_CLASH';
  if (/holder.*fkey|fkey.*holder/.test(why)) return 'HOLDER_UNKNOWN';
  const name = /^(already_open|stale_rev|why_required|evidence_required|next_required|stale_epoch|not_acceptor|stale_submission|waits_for_itself|already_asked|only_lead_asks|already_settled|stale_revision|already_confirmed|used_by|due_required)\b/.exec(why)?.[1];
  return name ? name.toUpperCase() : /^(closed|done|cancelled)\b/.test(why) ? 'CLOSED' : 'REFUSED';
}

const OPEN = 'ob_id, kind, title, due_at, state, waits_for, source_ref, rev, epoch::float8 AS epoch, who';
const TABLES = {ob: ['obligation', 'ob_id'], dec: ['decision', 'decision_id'], run: ['run', 'run_id'], msg: ['message', 'msg_key'], eff: ['effect', 'effect_id'], sch: ['schedule', 'schedule_id'], hold: ['hold', 'hold_id'], pr: ['change', 'change_id']};
const within = (rows, name, due) => rows.filter(r => (!name || r.who === name) && (!due || Date.parse(r.due_at) <= due)).map(({who: _, ...row}) => row);

export function createCommands({cfg, dir, db, spool, write}) {
  const {actor, node} = who(cfg);
  const ask = async (text, values) => {
    if (!db.connected()) throw new Refused('OFFLINE', 'DB에 닿지 않아요');
    return db.query(text, values);
  };
  /** The run a caller works in: the one it names, else the open run of its terminal, else a name for this terminal. */
  async function runOf({run, terminal}) {
    if (run) return run;
    const addresses = [cfg.machine, node].filter(Boolean).map(name => `${name}/${terminal ?? 'cli'}`);
    const rows = terminal && db.connected() ? await db.query('SELECT run_id FROM work.run WHERE address = ANY($1) AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', [addresses]) : [];
    return rows[0]?.run_id ?? `run:${addresses[0]}`;
  }
  return {
    'wake-snapshot': () => wakeSnapshot(db, spool.pending()),
    run: async request => ({run: await runOf(request)}),
    /** The caller's run, when it works on `ob` and this change of holder will be taken: the run hands the work over. */
    async handover({ob, to, rev, ...caller}) {
      const run = await runOf(caller), past = spool.history(run);
      let on = past.some(e => e.kind === 'run.started' && e.body.ob_id === ob) && !past.some(e => e.kind === 'run.ended');
      if (db.connected()) {
        const [now] = await db.query('SELECT rev, state, holder FROM work.obligation WHERE ob_id = $1', [ob]);
        if (now && (now.rev !== rev || now.state !== 'open' || now.holder === to)) return {};
        const [there] = await db.query('SELECT ob_id, ended_at FROM work.run WHERE run_id = $1', [run]);
        if (there) on = there.ob_id === ob && there.ended_at === null;
      }
      return on ? {run} : {};
    },
    async mine({who: name = actor, due}) {
      const limit = due && Date.now() + due;
      if (db.connected()) return within(await db.query(`SELECT ${OPEN} FROM work.v_open ORDER BY due_at`), name, limit);
      const copy = spool.get('open_copy');
      if (!copy) throw new Refused('OFFLINE', '받아 둔 사본이 없어요');
      return {items: within(copy.rows, name, limit), stale_since: copy.at};
    },
    async show({key}) {
      const [table, column] = TABLES[key.split(':')[0]] ?? [], history = spool.history(key).map(({seq, kind, at, actor: by, body, sent}) => ({seq, kind, at, actor: by, body, sent}));
      const [row] = table && db.connected() ? await db.query(`SELECT to_jsonb(t) AS row FROM work.${table} t WHERE ${column} = $1`, [key]) : [];
      if (!row && !history.length) throw new Refused(db.connected() ? 'NOT_FOUND' : 'OFFLINE', key);
      return {...row?.row, key, history, ...(db.connected() ? {} : {stale: true})};
    },
    async claim({ob, ttl = '15 min', ...caller}) {
      const run = await runOf(caller), [row] = await ask('SELECT work.claim($1, $2, $3::interval)::float8 AS epoch, clock_timestamp() + $3::interval AS until', [ob, run, ttl]);
      const until = row.until.toISOString();
      write([{key: `ob.claimed:${ob}:${row.epoch}.${Date.parse(until)}`, kind: 'ob.claimed', subject: ob, actor: caller.actor ?? actor, at: new Date().toISOString(), body: {run, epoch: row.epoch, until}}]);
      return {epoch: row.epoch, until};
    },
    async lease({place, ttl = '10 min', ob = null, ...caller}) {
      const [row] = await ask('SELECT work.lease_take($1, $2, $3, $4, $5::interval)::float8 AS token, clock_timestamp() + $5::interval AS until', [place, await runOf(caller), caller.actor ?? actor, ob, ttl]);
      return {token: row.token, until: row.until.toISOString()};
    },
    async check({place, token, change = null, sha = null, effect = null}) {
      const [{blockers}] = await ask('SELECT work.final_check($1, $2, $3, $4, p_effect => $5) AS blockers', [place, token, change, sha, effect]);
      return {ok: blockers.length === 0, blockers};
    },
    async deployed({place}) {
      const unresolved = await ask("SELECT effect_id FROM work.effect WHERE kind = 'deploy' AND result = 'confirmed' AND settled_no IS NULL AND target = $1", [place]);
      if (unresolved.length) throw new Refused('REFUSED', '005 settlement reconciliation required');
      const [row] = await ask("SELECT effect_id FROM work.effect WHERE kind = 'deploy' AND target = $1 AND result = 'confirmed' ORDER BY settled_no DESC NULLS LAST, settled_at DESC LIMIT 1", [place]);
      return {sha: /:([0-9a-f]{40})(?::\d+)?$/.exec(row?.effect_id ?? '')?.[1] ?? null};
    },
    /** What the GitHub sync starts from: the repositories with a policy, and the pull requests the database holds as open. */
    async changes() {
      const repos = await ask('SELECT repo, ci_required FROM work.repo_policy ORDER BY repo', []);
      const open = await ask('SELECT change_id, repo, head_sha, head_at, ci, ci_sha, author FROM work.change WHERE merged_at IS NULL AND closed_at IS NULL', []);
      const no_ci = await ask("SELECT DISTINCT v.change_id, v.head_sha, v.gate FROM work.verdict v WHERE v.gate LIKE 'no-ci:%' AND work.review_pass(v.change_id, v.head_sha, v.gate)", []);
      return {repos, no_ci, open: open.map(row => ({...row, head_at: row.head_at.toISOString()}))};
    },
    free: async ({place, token}) => ({ok: (await ask('SELECT work.lease_release($1, $2) AS ok', [place, token]))[0].ok}),
    async gate({change, sha}) {
      const [{blockers}] = await ask('SELECT work.merge_blockers($1, $2) AS blockers', [change, sha]);
      return {ok: blockers.length === 0, blockers};
    },
    result({key}) {
      const found = spool.result(key);
      if (!found) throw new Refused('NOT_FOUND', key);
      const error = errorOf(found.sent);
      return {key, seq: found.seq, queued: found.sent === null, result: found.sent, ...(error ? {error} : {})};
    },
    history: ({key}) => spool.history(key),
    holds: ({decision}) => spool.db.prepare("SELECT subject FROM ev WHERE kind = 'hold.set' AND json_extract(x, '$.body.decision_id') = ?").all(decision).map(row => row.subject)
      .filter(hold => !spool.history(hold).some(e => e.kind === 'hold.released')),
    async alerts() {
      let local = [];
      try { local = readFileSync(join(dir, 'workd-alerts.jsonl'), 'utf8').trim().split('\n').slice(-50).map(line => JSON.parse(line)); } catch {}
      if (!db.connected()) return {error: 'OFFLINE', local};
      return {alerts: await db.query('SELECT alert_id::float8 AS alert_id, rule, subject, notify, message, raised_at, delivered_at FROM work.alert WHERE cleared_at IS NULL ORDER BY raised_at'), local};
    },
    /** Only the lead's own account may close a record that does not fit, so it is opened for this one call. */
    async resolve({key, why}) {
      if (!cfg.leadDb) throw new Refused('REFUSED', 'config.json에 leadDb(work_lead 계정)가 없어요');
      const lead = await connect({...cfg.db, ...cfg.leadDb});
      try { return {ok: (await lead.query('SELECT work.resolve_record($1, $2) AS ok', [key, why]))[0].ok}; } finally { await lead.end(); }
    },
  };
}
export const LOOK = {
  ob: ['SELECT ob_id, state, due_at, rev, epoch::float8 AS epoch FROM work.obligation WHERE ob_id = $1', rows => rows[0] ?? {}],
  done: ["SELECT ob_id, state, parent_id FROM work.obligation WHERE ob_id = $1 OR parent_id = $1 ORDER BY ob_id", (rows, key) => ({state: rows.find(r => r.ob_id === key)?.state, opened: rows.filter(r => r.parent_id === key).map(r => r.ob_id)})],
  woke: ["SELECT ob_id FROM work.obligation WHERE decision_id = $1 AND wait_decision IS NULL AND state = 'open' ORDER BY ob_id", rows => ({woke: rows.map(r => r.ob_id)})],
};
