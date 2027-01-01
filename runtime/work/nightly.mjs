// The nightly comparison of the files with the database, and the look for text that must not be there.
// It reads only and prints: posting the result is up to whoever runs it.
//   work reconcile [--since 24h | ISO] [--until ISO] [--json]
//   work audit [--json]
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {readJson} from '../inbox.mjs';
import {call, workConfig, workDir} from './client.mjs';
import {connect} from './db.mjs';
import {laneRun, messageKey, who} from './events.mjs';
import {Refused} from './refused.mjs';
import {inboxItems} from './scan.mjs';
import {Spool} from './spool.mjs';
import {duration, when} from './when.mjs';
import {sources} from './workd.mjs';

const SETTLE_MS = 2 * 60_000;   // what came in just now may still be on its way
/** One line per turn of a role bridge. A half-written last line is skipped; `ran: false` marks a turn that never started. */
const readTurns = path => readFileSync(path, 'utf8').split('\n').flatMap(line => {
  try { const turn = JSON.parse(line); return turn?.role && Number.isFinite(turn.startedAt) && turn.ran !== false ? [turn] : []; } catch { return []; }
});
const ago = text => { const ms = duration(text); return ms ? Date.now() - ms : Date.parse(when(text) ?? NaN); };

const COLUMN = {'message.received': 'received_at', 'message.handed': 'handed_at', 'message.closed': 'closed_at'};
/** Each comparison: what the files have (key → what must be true of its row) and what the database says. */
export async function reconcile({cfg, query, spool, places = sources(cfg), from, until}) {
  const {actor, node} = who(cfg), inside = at => at >= from && at < until, out = {};
  // A row that is there only because workd read the file later still counts as missing.
  const filled = new Map();
  for (const {kind, subject} of spool.scanned()) if (COLUMN[kind]) filled.set(subject, [...(filled.get(subject) ?? []), COLUMN[kind]]);
  const compare = async (name, files, rows, extraRows) => {
    const have = new Map((files.size ? await query(rows, [[...files.keys()]]) : []).map(row => [row.key, row]));
    const missing = [];
    for (const [key, wants] of files) {
      const row = have.get(key), late = (filled.get(key) ?? []).filter(column => wants.includes(column));
      const lacks = row ? wants.filter(column => row[column] === null || late.includes(column)) : ['row'];
      if (lacks.length) missing.push({key, lacks, ...(late.length ? {filled: late} : {})});
    }
    const extra = extraRows ? (await query(...extraRows)).map(row => row.key).filter(key => !files.has(key)) : [];
    out[name] = {files: files.size, matched: files.size - missing.length, missing, extra};
  };

  const messages = new Map(), older = new Set();
  let inboxes = 0;
  for (const dir of places.inboxes) {
    if (existsSync(dir)) inboxes++;
    for await (const {item, finish} of inboxItems(dir)) {
      const key = messageKey(item, actor);
      if (!key) continue;
      if (!inside(Date.parse(item.receivedAt ?? item.at))) { older.add(key); continue; }
      // The same message read twice is one message; what either copy says counts.
      messages.set(key, [...new Set([...(messages.get(key) ?? ['received_at']), ...(item.submittedAt || item.acceptedAt ? ['handed_at'] : []), ...(finish && Date.parse(finish.at) < until ? ['handed_at', 'closed_at'] : [])])]);
    }
  }
  if (inboxes) {
    await compare('inbox', messages, 'SELECT msg_key AS key, received_at, handed_at, closed_at FROM work.message WHERE msg_key = ANY($1)',
      ['SELECT msg_key AS key FROM work.message WHERE recipient = $1 AND received_at >= $2 AND received_at < $3', [actor, new Date(from), new Date(until)]]);
    out.inbox.extra = out.inbox.extra.filter(key => !older.has(key));
  }
  const lanes = new Map();
  let ledgers = 0;
  for (const dir of places.lanes) {
    if (!existsSync(dir)) continue;
    ledgers++;
    for (const name of readdirSync(dir).filter(file => file.endsWith('.json'))) {
      const lane = readJson(join(dir, name)), run = lane && laneRun(lane, cfg);
      if (run && inside(Date.parse(lane.openedAt))) lanes.set(run.run, ['started_at', ...(lane.closedAt && Date.parse(lane.closedAt) < until ? ['ended_at'] : [])]);
    }
  }
  const runs = kind => ['SELECT run_id AS key FROM work.run WHERE node_id = $1 AND kind = $2 AND started_at >= $3 AND started_at < $4', [node, kind, new Date(from), new Date(until)]];
  const RUNS = 'SELECT run_id AS key, started_at, ended_at FROM work.run WHERE run_id = ANY($1)';
  if (ledgers) await compare('lanes', lanes, RUNS, runs('lane'));
  if (existsSync(places.turns)) {
    // A turn is found by its role and start: the bridge writes one run for each message the turn answers.
    const turns = new Map(readTurns(places.turns).filter(turn => inside(turn.startedAt))
      .map(turn => [`${node}/${turn.role} ${new Date(turn.startedAt).toISOString()}`, ['started_at', ...(turn.endedAt < until ? ['ended_at'] : [])]]));
    // The lead's own work is a `turn` run too, and no role bridge writes it down.
    const found = await query('SELECT address, started_at, ended_at FROM work.run WHERE node_id = $1 AND kind = $2 AND started_at >= $3 AND started_at < $4 AND address <> $5', [node, 'turn', new Date(from), new Date(until), `${node}/lead`]);
    const have = new Map(), open = new Set();
    for (const row of found) {
      const key = `${row.address} ${new Date(row.started_at).toISOString()}`;
      have.set(key, row);
      if (row.ended_at === null) open.add(key);
    }
    const missing = [];
    for (const [key, wants] of turns) {
      if (!have.has(key)) missing.push({key, lacks: ['row']});
      else if (wants.includes('ended_at') && open.has(key)) missing.push({key, lacks: ['ended_at']});
    }
    out.turns = {files: turns.size, matched: turns.size - missing.length, missing, extra: [...have.keys()].filter(key => !turns.has(key))};
  }
  return out;
}

const SECRET = /xox[a-z]-[\w-]{8,}|xapp-[\w-]{8,}|gh[opsu]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|\bsk-[\w-]{16,}|lin_(?:api|oauth)_\w{16,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]{10,}|\b\d{8,}:[\w-]{30,}|-----BEGIN|(?:password|passwd|secret|token)\s*[=:]\s*\S{6,}|:\/\/[^\s/:@]+:[^\s/@]+@/i;
// The key of a Telegram effect starts `eff:telegram:<chat>:<event id>`, which reads like a bot token (digits, colon, 30
// characters). Only the chat number of exactly that form is set aside; everything after it is still looked at.
const TELEGRAM_KEY = /\beff:telegram:-?\d+:(?=(?:telegram-(?:edit-)?-?\d+-\d+|pendant-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):[0-9a-f]{16}(?![\w-]))/g;
const TITLES = new Set(['title', 'answer', 'last_detail']);
const TABLES = ['message', 'obligation', 'run', 'decision', 'schedule', 'hold', 'change', 'verdict', 'ticket', 'effect', 'alert', 'resource'];
function* strings(value, path = '') {
  if (typeof value === 'string') yield [path, value];
  else if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) yield* strings(inner, Array.isArray(value) ? path : key);
}
/** Every text value of the ledger and of the tables. `texts` are message texts whose first words must not appear. */
export function suspicious(where, value, texts) {
  const found = [];
  for (const [field, text] of strings(value)) {
    const max = TITLES.has(field) ? 200 : field === 'message' ? 1000 : 300, why = [];
    if (Array.from(text).length > max) why.push('too_long');
    if (/[\r\n]/.test(text)) why.push('line_break');
    if (SECRET.test(text.replace(TELEGRAM_KEY, 'eff:telegram::'))) why.push('looks_secret');
    if (texts.some(words => text.includes(words))) why.push('message_text');
    if (why.length) found.push({where, field, why});   // never the value itself
  }
  return found;
}
export async function audit({cfg, query, spool, places = sources(cfg)}) {
  const texts = [];
  for (const dir of places.inboxes) for await (const {item} of inboxItems(dir)) {
    const words = (item.transcript ?? item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (words.length >= 12) texts.push(words);
  }
  const found = [], checked = {ledger: 0};
  for (const event of spool.all()) { checked.ledger++; found.push(...suspicious(`ledger:${event.seq}`, {...event.body, subject: event.subject, key: event.key}, texts)); }
  for (const table of query ? TABLES : []) {
    const rows = await query(`SELECT to_jsonb(t) AS row FROM work.${table} t`);
    checked[table] = rows.length;
    for (const {row} of rows) found.push(...suspicious(`${table}:${Object.values(row)[0]}`, row, texts));
  }
  return {checked, found};
}

const NAMES = {inbox: '수신함↔message', lanes: '레인 장부↔run', turns: 'turns.jsonl↔run'};
export async function run(name, args) {
  const {values} = parseArgs({args, options: {since: {type: 'string', default: '24h'}, until: {type: 'string'}, json: {type: 'boolean'}}});
  const cfg = workConfig(), dir = workDir();
  const from = ago(values.since), until = Math.min(values.until ? ago(values.until) : Infinity, Date.now() - SETTLE_MS);
  if (Number.isNaN(from) || Number.isNaN(until)) throw new Refused('REFUSED', '--since는 24h나 ISO 시각이에요');
  let db;
  try { db = await connect(cfg.db); } catch (error) { throw new Refused('OFFLINE', error.message); }
  const spool = new Spool(join(dir, 'spool.db'));
  try {
    if (name === 'audit') {
      const {checked, found} = await audit({cfg, query: db.query, spool});
      console.log(values.json ? JSON.stringify({checked, found}) : [`본문·비밀값 확인: ${Object.entries(checked).map(([k, n]) => `${k} ${n}`).join(', ')}. 걸린 칸 ${found.length}개`, ...found.slice(0, 20).map(f => `- ${f.where} ${f.field}: ${f.why.join(', ')}`)].join('\n'));
      if (found.length) process.exitCode = 1;
      return;
    }
    const result = await reconcile({cfg, query: db.query, spool, from, until}), pending = spool.pending();
    const records = await db.query("SELECT rule, subject FROM work.alert WHERE cleared_at IS NULL AND (rule LIKE 'record\\_%' OR rule = 'key_clash')");
    const missing = Object.values(result).reduce((n, r) => n + r.missing.length, 0);
    const alive = await call({op: 'ping'}).catch(() => null);
    if (values.json) console.log(JSON.stringify({node: who(cfg).node, from: new Date(from), until: new Date(until), pending, workd: alive, records, missing, ...result}));
    else console.log([`밤 대조 ${who(cfg).node} (${new Date(from).toISOString()} ~ ${new Date(until).toISOString()})`,
      ...Object.entries(NAMES).map(([key, label]) => result[key] ? `- ${label}: 파일 ${result[key].files}건, 맞음 ${result[key].matched}건, 빠짐 ${result[key].missing.length}건, DB에만 ${result[key].extra.length}건` : `- ${label}: 이 기기에 파일 없음`),
      ...Object.values(result).flatMap(r => r.missing.slice(0, 20).map(m => `  빠짐 ${m.key} (${m.lacks.join(', ')}${m.filled ? '; 다시 훑어 채움' : ''})`)),
      `- 아직 안 보낸 기록 ${pending}건, 어긋난 기록 알림 ${records.length}건${alive ? '' : ', workd가 답하지 않음'}`,
      ...records.slice(0, 20).map(r => `  ${r.rule} ${r.subject}`)].join('\n'));
    if (missing) process.exitCode = 1;
  } finally { spool.close(); await db.end(); }
}
