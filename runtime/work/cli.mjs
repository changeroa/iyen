// work: the commands of the work record. One JSON answer on stdout; `error` holds the code, and the exit code is then 1.
// Facts are kept on this machine first, so they work offline. Claims, places and checks need the database: OFFLINE without it.
import {spawn} from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {constants} from 'node:os';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {call, disabled, isMain, post, recording, workConfig, workDir} from './client.mjs';
import {asOwn} from './own.mjs';
import {Refused} from './refused.mjs';
import {shape as shapeSessions, table as sessionTable} from './sessions.mjs';
import {cut, hash, runEnded, who} from './events.mjs';
import {duration, when} from './when.mjs';

const DB_MS = 2000;
const env = process.env;
const need = (values, ...names) => { for (const name of names) if (!values[name]?.trim?.()) throw new Refused('REFUSED', `--${name}이(가) 필요해요`); };
const pre = (prefix, id) => id.startsWith(prefix) ? id : prefix + id;
const deadline = (text, code = 'DUE_REQUIRED') => {
  const at = when(text);
  if (!at) throw new Refused(code, text ? `시각을 읽을 수 없어요: ${text}` : '--by가 필요해요 (예: 30m, 18:00, 2026-01-31 18:00)');
  return at;
};
const whole = (text, name) => { if (!/^\d+$/.test(text ?? '')) throw new Refused('REFUSED', `--${name}에 번호가 필요해요`); return Number(text); };
const title = text => { if (Array.from(text).length > 200) throw new Refused('REFUSED', '제목은 200자까지예요. 본문은 넣지 않아요'); return text; };
const json = (text, name) => { try { return JSON.parse(text); } catch { throw new Refused('REFUSED', `--${name}은(는) JSON이어야 해요`); } };
const object = (text, name) => { const value = json(text, name); if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Refused('REFUSED', `--${name}은(는) JSON 객체여야 해요`); return value; };
const iso = text => { const at = new Date(text); if (Number.isNaN(at.getTime())) throw new Refused('REFUSED', `시각을 읽을 수 없어요: ${text}`); return at.toISOString(); };
const interval = text => { const ms = duration(text); if (!ms) throw new Refused('REFUSED', `길이를 읽을 수 없어요: ${text} (예: 15m, 2h)`); return `${ms / 1000} seconds`; };
const caller = values => ({run: values.run ?? env.WORK_RUN, terminal: env.HC_TERMINAL_ID, actor: me()});
const settings = () => { try { return workConfig(); } catch { throw new Refused('OFFLINE', `${workDir()}/config.json이 없어요`); } };
const me = () => env.WORK_ACTOR ?? who(settings()).actor;
const strip = body => Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));

/** The one ticket number in a text. Two, or a range or list like `IYEN-1~4`, say nothing. */
function onlyTicket(text) {
  const found = text?.match(/(?<![a-z0-9])iyen-\d+(?:\s*[~～·,/]\s*\d{2,})?/gi) ?? [];
  const all = [...new Set(found.map(t => t.toUpperCase()))];
  return all.length === 1 && /^IYEN-\d+$/.test(all[0]) ? all[0] : undefined;
}
/** `담당: 일 @기한` */
function next(text) {
  const [, holder, what, by] = /^\s*([\w:-]+)\s*:\s*(.+?)\s*@\s*([^@]+)$/.exec(text) ?? [];
  if (!holder) throw new Refused('REFUSED', `--next는 '담당: 일 @기한'이에요: ${text}`);
  return {kind: 'handoff', title: title(what), holder, due_at: deadline(by)};
}
/** An event nobody else names: the same call again within ten minutes is the same event. */
const fact = (kind, subject, raw, {nth, actor = me()} = {}) => {
  const body = strip(raw);
  return {key: `${kind}:${subject}:${nth ?? `${hash([actor, body, who(settings()).node], 12)}.${Math.floor(Date.now() / 600_000)}`}`, kind, subject, actor, at: new Date().toISOString(), body};
};
async function record(events, look, shape = () => ({})) {
  if (disabled()) return {queued: false, disabled: true};
  if (!recording()) throw new Refused('OFFLINE', '이 기기에서는 기록이 꺼져 있어요');
  const answer = await post({events, wait: DB_MS, look}, {timeout: DB_MS + 1000});
  if (!answer) throw new Refused('REFUSED', '이 기기 디스크에 적지 못했어요');
  if (answer.refused) throw new Refused('REFUSED', answer.refused);
  const {key} = events.find(e => !['effect.intended', 'run.ended'].includes(e.kind)) ?? events[0];
  // The end of the caller's run goes along with a handover; the answer is about the handover.
  const results = answer.results?.filter(r => events.length === 1 || !r.key.startsWith('run.ended:')), row = results?.find(r => r.error) ?? results?.[0];
  const clash = results?.some(r => r.clash) ? {queued: false, error: 'KEY_CLASH', detail: '같은 키에 다른 내용이 이미 있어요'} : {};
  return {queued: true, key, ...(row?.result ? {result: row.result} : {}), ...(row?.error ? {error: row.error} : {}), ...clash, ...shape(answer.look ?? {})};
}
async function command(op, request = {}, timeout = 20_000) {
  if (disabled()) throw new Refused('OFFLINE', 'disabled');
  let answer;
  try { answer = await call({op, ...request}, {timeout}); } catch (error) { throw new Refused('OFFLINE', `workd가 답하지 않아요: ${error.message}`); }
  if (answer?.error && !answer.key) throw new Refused(answer.error, answer.detail, answer.local ? {local: answer.local} : {});
  return answer;
}
const history = async key => { try { return await command('history', {key}, 1000); } catch { return []; } };
const placeName = place => /^(merge|deploy|env|login|pr):/.test(place) ? place : pre('merge:', place);
/** eff:<kind>:<target>:<sha>. The intent goes along when this machine never wrote it, or the result would wait for it. */
function intent(subject) {
  const gate = /^eff:(merge|deploy):(.+?):[0-9a-f]{40}(?::\d+)?$/.exec(subject);
  // The gate's effects carry the target it checks: a deploy's is the place `deploy:<name>`.
  const [, kind, target] = gate ?? /^eff:([^:]+):(.+):[^:]+$/.exec(subject) ?? [];
  return kind ? fact('effect.intended', subject, {kind, target: gate && kind === 'deploy' ? `deploy:${target}` : target}, {nth: 1}) : null;
}

// The kinds work.obligation takes (schema.sql). Anything else is refused there after it was written.
const KINDS = ['reply', 'deliver', 'handoff', 'relay', 'review', 'accept', 'merge', 'deploy', 'followup', 'check', 'investigate'];
/**
 * What the database would turn down in `done`, asked before it is written: a refusal afterwards stays as a conflict alert.
 * The epoch is told, not filled in: it is what stops a run that lost its claim. Without the database the record goes as it is.
 */
async function closable(event) {
  const row = await command('show', {key: event.subject}, DB_MS).catch(() => null);
  if (!row?.state || row.stale || row.history?.some(e => e.key === event.key)) return row;
  const {epoch, next: nexts, terminal} = event.body;
  if (row.state !== 'open') throw new Refused('CLOSED', `이미 ${row.state} 상태예요. 다시 닫지 않아도 돼요`);
  if (epoch === undefined ? row.claimed_run : epoch !== row.epoch) {
    throw new Refused('STALE_EPOCH', row.claimed_run ? `${row.claimed_run}이(가) 잡고 있어요. --epoch ${row.epoch}을(를) 붙여 주세요` : `지금 번호는 ${row.epoch}이에요. --epoch를 빼거나 이 번호를 적어 주세요`, {epoch: row.epoch});
  }
  if (row.kind !== 'reply' && !row.then_next?.length && !nexts?.length && !terminal?.trim()) {
    throw new Refused('NEXT_REQUIRED', "--next '담당: 일 @기한'이나 --terminal '<끝인 까닭>'을 붙여 주세요");
  }
  return row;
}
/** The lead's own among the works the database opens when `ob` is closed, numbered as it numbers them. */
const ownNext = (ob, list) => list.flatMap((n, i) => n.holder === me() ? [[n.ob_id ?? `${ob}>${i + 1}`, 1]] : []);
const seenRow = ob => command('show', {key: ob}, DB_MS).catch(() => null);
/** The turns a `done` of the lead makes for itself: its own work to accept, or the next work written down for it. */
function doneTurns(ob, row, nexts = []) {
  if (!row?.state) return [];
  if (row.accept_by) return row.accept_by === me() ? [[ob, row.rev + 1]] : [];
  return ownNext(ob, [...(row.then_next ?? []), ...nexts]);
}

const S = {type: 'string'}, B = {type: 'boolean'}, M = {type: 'string', multiple: true};
// name: [options, positional names, run]
export const COMMANDS = {
  'wake-snapshot': [{}, [], () => command('wake-snapshot', {}, 1000)],
  mine: [{who: S, due: S}, [], v => command('mine', {who: v.who ?? me(), due: v.due ? duration(v.due) ?? undefined : undefined})],
  // The one answer that is a table to read; --json gives the same rows.
  sessions: [{all: B, json: B}, [], async v => {
    const view = shapeSessions(await command('sessions'), v.all);
    return v.json ? view : {text: sessionTable(view, v.all)};
  }],
  show: [{}, ['키'], (_, key) => command('show', {key})],
  open: [{kind: S, title: S, to: S, by: S, ticket: S, source: S, 'accept-by': S, after: S, 'on-decision': S, then: S, key: S}, [], v => {
    need(v, 'kind', 'title', 'to');
    if (!KINDS.includes(v.kind)) throw new Refused('REFUSED', `--kind는 ${KINDS.join(', ')} 가운데 하나예요: ${v.kind}`);
    const due = deadline(v.by), ob = pre('ob:', v.key ?? `${v.kind}:${hash([v.ticket, v.source, v.title, v.to], 12)}`);
    // Only the key fills the ticket: a title may just wait for or mention somebody else's ticket.
    const ticket = v.ticket ?? onlyTicket(v.key), unfilled = !ticket && /(?<![a-z0-9])iyen-\d/i.test(v.title);
    const event = fact('ob.open', ob, {kind: v.kind, title: title(v.title), holder: v.to, due_at: due, ticket, source_ref: v.source, accept_by: v['accept-by'],
      wait_ob: v.after && pre('ob:', v.after), wait_decision: v['on-decision'] && pre('dec:', v['on-decision']), then_next: v.then && json(v.then, 'then')});
    return asOwn(v.to === me() ? [[ob, 1]] : [], () => record([event], {name: 'ob', key: ob}, row => ({ob_id: ob, due_at: row.due_at ?? due, ...(unfilled && {note: '티켓 칸이 비었어요. 이 일의 티켓이면 --ticket을 적어 주세요'})})));
  }],
  change: [{rev: S, to: S, by: S, 'on-decision': S, after: S, why: S}, ['ob'], async (v, ob) => {
    if (!v.why?.trim()) throw new Refused('WHY_REQUIRED');
    // A run that gives its own work to someone else ends as `handed`, and first: the watch looks for a taker after the end.
    const {run} = v.to ? await command('handover', {ob, to: v.to, rev: Number(v.rev), ...caller(v)}, 1000).catch(() => ({})) : {};
    const events = [...(run ? [runEnded(run, me(), Date.now(), 'handed')] : []), fact('ob.change', ob, {base_rev: whole(v.rev, 'rev'), holder: v.to, due_at: v.by && deadline(v.by), why: cut(v.why, 300),
      wait_decision: v['on-decision'] && pre('dec:', v['on-decision']), wait_ob: v.after && pre('ob:', v.after)})];
    return asOwn([[ob, Number(v.rev) + 1]], () => record(events, {name: 'ob', key: ob}, row => ({rev: row.rev})));
  }],
  claim: [{ttl: S, run: S}, ['ob'], (v, ob) => command('claim', {ob, ...(v.ttl ? {ttl: interval(v.ttl)} : {}), ...caller(v)})],
  done: [{evidence: S, next: M, terminal: S, epoch: S}, ['ob'], async (v, ob) => {
    if (!v.evidence?.trim()) throw new Refused('EVIDENCE_REQUIRED');
    const event = fact('ob.done', ob, {evidence: v.evidence, terminal: v.terminal, next: v.next?.map(next), epoch: v.epoch && whole(v.epoch, 'epoch')});
    const row = !disabled() && recording() ? await closable(event) : undefined;
    return asOwn(doneTurns(ob, row, event.body.next), () => record([event], {name: 'done', key: ob}, look => look));
  }],
  accept: [{submission: S, evidence: S}, ['ob'], async (v, ob) => {
    const event = fact('ob.accepted', ob, {submission: whole(v.submission, 'submission'), evidence: v.evidence});
    const row = await seenRow(ob);
    return asOwn(ownNext(ob, [...(row?.then_next ?? []), ...(row?.sub_next ?? [])]), () => record([event], {name: 'done', key: ob}, look => look));
  }],
  reject: [{submission: S, why: S, by: S}, ['ob'], async (v, ob) => {
    if (!v.why?.trim()) throw new Refused('WHY_REQUIRED');
    const event = fact('ob.rejected', ob, {submission: whole(v.submission, 'submission'), why: cut(v.why, 300), due_at: v.by && deadline(v.by)});
    const row = await seenRow(ob);
    return asOwn(row?.holder === me() ? [[ob, row.rev + 1]] : [], () => record([event], {name: 'ob', key: ob}, after => ({state: after.state})));
  }],
  wait: [{rev: S, 'on-decision': S, after: S, clear: B, why: S}, ['ob'], (v, ob) => {
    if (!v.why?.trim()) throw new Refused('WHY_REQUIRED');
    if ([v['on-decision'], v.after, v.clear].filter(Boolean).length !== 1) throw new Refused('REFUSED', '--on-decision, --after, --clear 가운데 하나만 적어 주세요');
    const on = v.clear ? {wait_decision: null, wait_ob: null} : v.after ? {wait_ob: pre('ob:', v.after)} : {wait_decision: pre('dec:', v['on-decision'])};
    const event = fact('ob.change', ob, {base_rev: whole(v.rev, 'rev'), why: cut(v.why, 300), ...on});
    return asOwn([[ob, Number(v.rev) + 1]], () => record([event], {name: 'ob', key: ob}, row => ({rev: row.rev})));
  }],
  cancel: [{why: S}, ['ob'], (v, ob) => {
    if (!v.why?.trim()) throw new Refused('WHY_REQUIRED');
    return record([fact('ob.cancelled', ob, {why: cut(v.why, 300)})], {name: 'ob', key: ob}, row => ({state: row.state}));
  }],
  ask: [{key: S, title: S, ticket: S, hold: S, ref: S}, [], async v => {
    need(v, 'key', 'title');
    if (me() !== 'iyen') throw new Refused('ONLY_LEAD_ASKS');
    // This machine's ledger is where every question starts, so a repeat is seen without the database too.
    const dec = pre('dec:', v.key), past = await history(dec), asked = past.find(e => e.kind === 'decision.asked');
    if (asked) {
      const answer = past.findLast(e => e.kind === 'decision.answered')?.body;
      throw new Refused('ALREADY_ASKED', dec, {decision_id: dec, origin_ref: asked.body.ref ?? null, ...(answer ? {answer: answer.answer, answer_ref: answer.ref} : {})});
    }
    const ref = v.ref ?? v.ticket, place = v.hold && placeName(v.hold);
    return record([fact('decision.asked', dec, {title: title(v.title), ref}, {nth: 1}),
      ...(place ? [fact('hold.set', `hold:${place}:${dec}`, {resource: place, reason: cut(`답 전에는 금지: ${v.title}`, 200), decision_id: dec}, {nth: 1})] : [])], undefined, () => ({decision_id: dec, origin_ref: ref ?? null, ...(place ? {hold_id: `hold:${place}:${dec}`} : {})}));
  }],
  withdraw: [{why: S}, ['dec'], (v, dec) => {
    if (!v.why?.trim()) throw new Refused('WHY_REQUIRED');
    return record([fact('decision.withdrawn', pre('dec:', dec), {why: cut(v.why, 300)})]);
  }],
  applied: [{revision: S, ref: S}, ['dec'], (v, dec) => { need(v, 'ref'); return record([fact('decision.applied', pre('dec:', dec), {revision: whole(v.revision, 'revision'), ref: v.ref})]); }],
  answer: [{choice: S, ref: S, revision: S, 'release-hold': B}, ['dec'], async (v, id) => {
    need(v, 'choice', 'ref');
    const dec = pre('dec:', id), revision = v.revision ? whole(v.revision, 'revision') : 1;
    const holds = v['release-hold'] ? await command('holds', {decision: dec}, 1000).catch(() => []) : [];
    return record([fact('decision.answered', dec, {answer: title(v.choice), ref: v.ref, revision}, {nth: revision, actor: 'owner'}),
      ...holds.map(hold => fact('hold.released', hold, {ref: v.ref}, {nth: 1}))], {name: 'woke', key: dec}, look => look)
      .then(answer => answer.error === 'KEY_CLASH' ? {...answer, error: 'STALE_REVISION', detail: `${revision}번째 답이 이미 있어요. 바뀐 답이면 --revision ${revision + 1}`} : answer);
  }],
  hold: [{reason: S, decision: S}, ['자리'], (v, name) => {
    need(v, 'reason');
    const place = placeName(name), id = `hold:${place}:${Date.now()}`;
    return record([fact('hold.set', id, {resource: place, reason: cut(v.reason, 200), decision_id: v.decision && pre('dec:', v.decision)}, {nth: 1})], undefined, () => ({hold_id: id}));
  }],
  release: [{ref: S}, ['hold'], (v, hold) => { need(v, 'ref'); return record([fact('hold.released', hold, {ref: v.ref}, {nth: 1})], undefined, () => ({hold_id: hold})); }],
  lease: [{ttl: S, run: S, ob: S}, ['자리'], (v, place) => command('lease', {place: placeName(place), ob: v.ob, ...(v.ttl ? {ttl: interval(v.ttl)} : {}), ...caller(v)})],
  deployed: [{}, ['자리'], (_, place) => command('deployed', {place: placeName(place)})],
  check: [{pr: S, sha: S, effect: S}, ['자리', 'token'], (v, place, token) => command('check', {place: placeName(place), token: whole(token, 'token'), change: v.pr && pre('pr:', v.pr), sha: v.sha, effect: v.effect})],
  free: [{}, ['자리', 'token'], (_, place, token) => command('free', {place: placeName(place), token: whole(token, 'token')})],
  settle: [{confirmed: S, failed: B, 'given-up': S}, ['effect'], async (v, effect) => {
    if ([v.confirmed, v.failed, v['given-up']].filter(Boolean).length !== 1) throw new Refused('REFUSED', '--confirmed <ref>, --failed, --given-up "<까닭>" 가운데 하나만 적어 주세요');
    const past = await history(effect);
    // Another machine may have written the intention; said again it stays in the database as a conflict.
    const there = past.some(e => e.kind === 'effect.intended') || Boolean((await command('show', {key: effect}, 2000).catch(() => null))?.kind);
    const intended = there ? null : intent(effect);
    if (past.some(e => e.kind === 'effect.settled' && e.body.result === 'confirmed') && !v.confirmed) throw new Refused('ALREADY_CONFIRMED', effect);
    return record([fact('effect.settled', effect, {result: v.failed ? 'failed' : v.confirmed ? 'confirmed' : 'given_up', ref: v.confirmed ?? v['given-up']}, {nth: `${Date.now()}.${process.pid}`}), ...(intended ? [intended] : [])].reverse());
  }],
  quiet: [{until: S, why: S, run: S}, [], async v => { need(v, 'why'); return record([fact('run.quiet', (await command('run', caller(v))).run, {until: deadline(v.until, 'REFUSED'), why: cut(v.why, 300)})]); }],
  changes: [{}, [], () => command('changes')],
  // What a reviewer concluded about one commit of a pull request. The database refuses the maker's own pass.
  verdict: [{ref: S, actor: S}, ['pass|fail', 'repo#PR', 'sha'], (v, result, pr, sha) => {
    need(v, 'ref');
    if (!['pass', 'fail'].includes(result)) throw new Refused('REFUSED', '판정은 pass나 fail이에요');
    if (!/^[\w.-]+\/[\w.-]+#\d+$/.test(pr.replace(/^pr:/, ''))) throw new Refused('REFUSED', 'PR은 저장소#번호예요 (예: owner/repo#12)');
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Refused('REFUSED', '커밋은 40자 전체가 필요해요');
    return record([fact('change.verdict', pre('pr:', pr), {head_sha: sha, gate: 'review', result, ref: cut(v.ref, 300)}, {actor: v.actor ?? me(), nth: `${Date.now()}.${process.pid}`})]);
  }],
  gate: [{}, ['repo#PR', 'sha'], (_, pr, sha) => command('gate', {change: pre('pr:', pr), sha})],
  'job-on': [{every: S, to: S, 'used-by': M, title: S, grace: S}, ['이름'], async (v, name) => {
    need(v, 'every', 'to');
    const job = pre('sch:', name), body = strip({title: title(v.title ?? name), holder: v.to, every: interval(v.every), grace: v.grace && interval(v.grace), used_by: v['used-by']?.flatMap(x => x.split(',')).map(x => pre('sch:', x))});
    // Installing the same job again changes nothing.
    const last = (await history(job)).findLast(e => ['schedule.set', 'schedule.disabled'].includes(e.kind));
    if (last?.kind === 'schedule.set' && hash(last.body) === hash(body)) return {queued: true, key: last.key, unchanged: true};
    return record([fact('schedule.set', job, body)]);
  }],
  'job-off': [{why: S, 'consumers-checked': B}, ['이름'], (v, name) => {
    if (!v.why?.trim()) throw new Refused('WHY_REQUIRED');
    return record([fact('schedule.disabled', pre('sch:', name), {why: cut(v.why, 300), consumers_checked: v['consumers-checked']})]);
  }],
  alerts: [{}, [], () => command('alerts')],
  resolve: [{why: S}, ['기록 키'], (v, key) => { if (!v.why?.trim()) throw new Refused('WHY_REQUIRED'); return command('resolve', {key, why: v.why}); }],
  result: [{}, ['키'], (_, key) => command('result', {key})],
  status: [{}, [], () => command('ping')],
  // For programs whose event has no command of its own: a role bot's bridge, a deploy script.
  record: [{key: S, actor: S, at: S, body: S}, ['종류', '대상'], (v, kind, subject) => record([{...fact(kind, subject, object(v.body ?? '{}', 'body'), {actor: v.actor ?? me()}), ...(v.key ? {key: v.key} : {}), ...(v.at ? {at: iso(v.at)} : {})}])],
};
COMMANDS.event = COMMANDS.record;

/** Runs the command with this terminal as its own and ends as it ended. Recording comes after, and cannot change that. */
export async function job(name, argv) {
  const started = new Date().toISOString(), child = spawn(argv[0], argv.slice(1), {stdio: 'inherit'});
  const pass = ['SIGTERM', 'SIGINT', 'SIGHUP'].map(signal => { const send = () => child.kill(signal); process.on(signal, send); return [signal, send]; });
  const [code, signal, error] = await new Promise(resolve => { child.once('error', e => resolve([e.code === 'ENOENT' ? 127 : 126, null, e])); child.once('exit', (c, s) => resolve([c, s])); });
  for (const [name_, send] of pass) process.off(name_, send);
  if (error) console.error(`work job: ${error.message}`);
  try {
    if (recording()) {
      const subject = pre('sch:', name), ok = code === 0;
      const detail = signal ? `신호 ${signal}` : `종료 코드 ${code}`;
      const past = await command('history', {key: subject}, 1000).catch(() => null);
      // The database keeps a result for an unknown job waiting for ever, so it is only noted here.
      if (past && !past.some(e => e.kind === 'schedule.set')) appendFileSync(join(workDir(), 'refusals.jsonl'), JSON.stringify({at: started, code: 'SCHEDULE_UNKNOWN', subject}) + '\n', {mode: 0o600});
      else await post({events: [fact(ok ? 'schedule.ok' : 'schedule.bad', subject, ok ? {} : {detail}, {nth: started})]});
    }
  } catch (e) { console.error('work_record_failed ' + e.message); }
  return signal ? {signal, code: 128 + (constants.signals[signal] ?? 0)} : {code};
}

export async function main([name, ...rest]) {
  if (name === 'job') {
    const split = rest.indexOf('--');
    if (split !== 1 || !rest[2]) throw new Refused('REFUSED', 'work job <이름> -- <명령>');
    const end = await job(rest[0], rest.slice(2));
    if (end.signal) process.kill(process.pid, end.signal);
    return void (process.exitCode = end.code);
  }
  if (name === 'reconcile' || name === 'audit') {
    const nightly = await import('./nightly.mjs');
    return nightly.run(name, rest);
  }
  if (!Object.hasOwn(COMMANDS, name ?? '')) throw new Refused('REFUSED', `명령: ${[...Object.keys(COMMANDS), 'job', 'reconcile', 'audit'].join(' ')}`);
  const [options, names, run] = COMMANDS[name];
  let parsed;
  try { parsed = parseArgs({args: rest, options, allowPositionals: true}); } catch (error) { throw new Refused('REFUSED', error.message); }
  if (parsed.positionals.length !== names.length) throw new Refused('REFUSED', `work ${name} ${names.map(n => `<${n}>`).join(' ')} ${Object.keys(options).map(o => `[--${o}]`).join(' ')}`.trim());
  const answer = await run(parsed.values, ...parsed.positionals);
  console.log(typeof answer.text === 'string' ? answer.text : JSON.stringify(answer));
  if (answer.error) process.exitCode = 1;
}
if (isMain(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    if (!(error instanceof Refused)) throw error;
    console.log(JSON.stringify({error: error.code, ...(error.detail ? {detail: error.detail} : {}), ...error.more}));
    process.exitCode = 1;
  }
}
