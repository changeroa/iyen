// Lets a merge or a deploy through only when the work database agrees (IYEN-353). bin/work-gate starts it.
//   gate.mjs mode
//   gate.mjs merge -- gh pr merge <PR> --repo <owner/repo> --match-head-commit <sha> ...
//   gate.mjs deploy <target> <sha> [--ttl 30m] [--verify '<command>'] -- <command...>
//   gate.mjs recheck | settle <effect> --confirmed <ref> | settle <effect> --failed <why> | report
// ~/.work/gate.json {"mode": "off" | "shadow" | "on"}. No file is off. shadow runs the command as before and only writes
// down what it would have stopped. Exit 75: not run. Exit 76: it ran and the result is unknown.
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {constants, homedir, userInfo} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {beforeMerge} from './ci.mjs';
import {openJournal} from './journal.mjs';
import {explain, workCommand} from './work.mjs';

export const REFUSED = 75, UNKNOWN = 76;
const HERE = dirname(fileURLToPath(import.meta.url));
// The `work` beside this gate: a machine does not have to have it on PATH.
const workBin = cfg => (!cfg.locked && process.env.WORK_BIN) || cfg.work || join(HERE, '../../bin/work');
// This account's own file. Read from the account's home and not from $HOME, which a caller can set.
const machineFile = () => join(userInfo().homedir, '.work/gate.json');
const LEVEL = ['off', 'shadow', 'on'];
/**
 * WORK_GATE_CONFIG may only be as strict as the machine's own file, or stricter: otherwise naming another file would be a
 * way around a gate that is on. While the machine's file says on, WORK_BIN is not listened to either.
 */
export function choose(machine = machineFile(), other = process.env.WORK_GATE_CONFIG) {
  const level = file => { try { return LEVEL.indexOf(readConfig(file).mode); } catch { return 2; } };
  const own = level(machine);
  if (!other) return {file: existsSync(machine) ? machine : join(homedir(), '.work/gate.json'), locked: own === 2};
  return own > level(other) || own === 2 ? {file: machine, locked: own === 2} : {file: other, locked: false};
}
const configFile = () => choose().file;
function readConfig(file) {
  if (!existsSync(file)) return {mode: 'off'};
  const cfg = {waitMs: 2000, recheckMs: 120_000, marginMs: 30_000, ...JSON.parse(readFileSync(file, 'utf8'))};
  if (!['off', 'shadow', 'on'].includes(cfg.mode)) throw new Error('mode must be off, shadow or on');
  return {...cfg, journal: join(dirname(file), 'gate.db'), log: join(dirname(file), 'gate.jsonl')};
}
export function loadConfig(file) {
  if (file) return readConfig(file);
  const chosen = choose(), cfg = readConfig(chosen.file);
  return chosen.locked ? {...cfg, locked: true} : cfg;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const say = text => console.error(text);
// The three days are counted per version of the judging code, so every record says which one judged.
const version = () => createHash('sha256').update(['gate', 'journal', 'work', 'ci'].map(name => readFileSync(join(HERE, `${name}.mjs`))).join()).digest('hex').slice(0, 12);
const cut = text => Array.from(String(text).replace(/\s+/g, ' ')).slice(0, 200).join('');

const FULL_SHA = /^[0-9a-f]{40}$/;
/** What a `gh pr merge` command would merge. Read from the command itself, so the check and the merge cannot differ. */
export function mergeTarget(command) {
  const args = command.slice(3), value = (...names) => {
    for (let i = 0; i < args.length; i++) for (const name of names) {
      if (args[i] === name) return args[i + 1];
      if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
    }
  };
  const pr = args[0], repo = value('--repo', '-R'), sha = value('--match-head-commit');
  if (!/^\d+$/.test(pr ?? '') || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !FULL_SHA.test(sha ?? '')) return null;
  return {kind: 'merge', repo, pr, sha, change: `${repo}#${pr}`, resource: `merge:${repo}`, effect: `eff:merge:${repo}#${pr}:${sha}`, ttl: '10m'};
}
export function deployTarget(target, sha, {ttl = '30m', verify} = {}) {
  if (!/^[\w.:/@-]+$/.test(target ?? '') || !FULL_SHA.test(sha ?? '')) return null;
  return {kind: 'deploy', target, sha, verify, resource: `deploy:${target}`, effect: `eff:deploy:${target}:${sha}`, ttl};
}
const ttlMs = text => {
  const [, n, unit] = /^(\d+)([smh])$/.exec(text) ?? [];
  const ms = Number(n) * {s: 1000, m: 60_000, h: 3600_000}[unit];
  if (!(ms >= 60_000 && ms <= 4 * 3600_000)) throw new Error('--ttl must be 1m to 4h');
  return ms;
};

/** The pull request as GitHub has it now, or null when it cannot be read. */
function readPr({repo, pr}) {
  const run = spawnSync('gh', ['pr', 'view', pr, '--repo', repo, '--json', 'state,mergeCommit,headRefOid'], {encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore']});
  try { return run.status === 0 ? JSON.parse(run.stdout) : null; } catch { return null; }
}
/** What the deploy's own check says: 0 it is this commit, 1 it is not, anything else unknown. Null without a check. */
const seen = job => job.verify ? spawnSync('bash', ['-c', job.verify], {timeout: 60_000, stdio: 'ignore'}).status : null;
/** confirmed, failed, or unknown when the outside world does not show clearly which. */
async function outcome(job, {code, timedOut}, waitMs) {
  if (job.kind === 'merge') {
    let open = 0;
    for (let i = 0; i < 3; i++) {
      if (i) await sleep(waitMs);
      const pr = readPr(job);
      if (pr?.state === 'MERGED' && pr.headRefOid === job.sha && pr.mergeCommit?.oid) return {state: 'confirmed', ref: pr.mergeCommit.oid};
      if (pr?.state === 'MERGED' && pr.headRefOid && pr.headRefOid !== job.sha) return {state: 'failed', ref: '다른 커밋이 병합됨'};
      if (pr?.state === 'OPEN' || pr?.state === 'CLOSED') open++;
    }
    // gh said it worked but it is not merged (a queue, a delay), or it was cut off: neither proves that nothing happened.
    return open >= 2 && code && !timedOut ? {state: 'failed', ref: `gh 종료 ${code}, PR은 병합되지 않음`} : {state: 'unknown'};
  }
  if (!job.verify) return code === 0 ? {state: 'confirmed', ref: '배포 명령 종료 0'} : {state: 'unknown'};
  const status = seen(job);
  if (status === 0) return {state: 'confirmed', ref: `실물 확인 ${job.sha}`};
  return status === 1 && code && !timedOut ? {state: 'failed', ref: `배포 명령 종료 ${code}, 실물은 이 커밋이 아님`} : {state: 'unknown'};
}

/** Runs the command with this process's own input and output. A limit ends it and everything it started. */
function execute(command, limitMs) {
  return new Promise(resolve => {
    const child = spawn(command[0], command.slice(1), {stdio: 'inherit', detached: Boolean(limitMs)});
    const signal = name => { try { process.kill(limitMs ? -child.pid : child.pid, name); } catch { /* already gone */ } };
    const names = ['SIGINT', 'SIGTERM', 'SIGHUP'], forward = names.map(name => () => signal(name));
    names.forEach((name, i) => process.on(name, forward[i]));
    let timedOut = false, hard;
    const soft = limitMs && setTimeout(() => { timedOut = true; signal('SIGTERM'); hard = setTimeout(() => signal('SIGKILL'), 10_000); }, limitMs);
    const end = result => {
      clearTimeout(soft); clearTimeout(hard);
      if (timedOut) signal('SIGKILL');
      names.forEach((name, i) => process.off(name, forward[i]));
      resolve({...result, timedOut});
    };
    child.on('error', error => end({code: error.code === 'ENOENT' ? 127 : 126, started: false}));
    child.on('exit', (code, name) => end({code: code ?? 128 + (constants.signals[name] ?? 0), killed: Boolean(name), started: true}));
  });
}

/** Tells the database about results it has not heard. They stay on disk until it takes them. */
function tell(journal, work) {
  for (const row of journal.untold()) {
    try {
      const answer = work('settle', row.effect, ...(row.state === 'confirmed' ? [`--confirmed=${row.ref}`] : ['--failed']));
      // queued means the durable local work ledger accepted it; validate DB application before marking delivered.
      const held = work('show', row.effect);
      if ((!answer.error && answer.queued === true && held.result === row.state) ||
          (answer.error === 'ALREADY_CONFIRMED' && row.state === 'confirmed')) journal.set(row.id, {told: 1, tell_error: null});
      else journal.set(row.id, {tell_error: cut(`${answer.error ?? 'NOT_APPLIED'}: ${answer.result ?? ''} ${answer.text ?? ''}; DB=${held.error ?? held.result ?? 'unknown'}`)});
    } catch (error) { journal.set(row.id, {tell_error: cut(error.message)}); }
  }
}
/** Looks up earlier merges of unknown result on GitHub. One that gh had accepted is never called failed from here. */
function recheck(journal, {recheckMs}, only, now = Date.now()) {
  for (const row of journal.unknown(now)) {
    if (only && row.effect !== only) continue;
    const [, repo, pr, sha] = /^eff:merge:(.+)#(\d+):([0-9a-f]{40})$/.exec(row.effect) ?? [];
    const seen = repo && readPr({repo, pr});
    if (!seen) continue;
    if (seen.state === 'MERGED' && seen.headRefOid === sha && seen.mergeCommit?.oid) journal.set(row.id, {state: 'confirmed', ref: seen.mergeCommit.oid});
    else if (!row.accepted && now - row.at > recheckMs) journal.set(row.id, {state: 'failed', ref: '다시 보니 병합되지 않음'});
  }
}

/** Asks for everything that must hold before the command. In shadow it goes on after a refusal, to find them all. */
function ask(job, {work, journal, id, shadow}) {
  const reasons = [], got = {effect: job.effect};
  const no = (code, text) => { reasons.push(cut(text ? `${code}: ${text}` : code)); return !shadow; };
  const failed = answer => no(answer.error, answer.text);
  const refused = answer => answer.ok !== true || answer.blockers?.length ? (answer.blockers?.length ? answer.blockers : ['not_ok']).map(b => no(cut(b))).some(Boolean) : false;
  const offline = answer => ['OFFLINE', 'WORK_FAILED'].includes(answer.error);
  const done = () => ({reasons, ...got});
  // Results this machine could not tell the database yet go first, so that what it says about an earlier run is current.
  tell(journal, work);

  if (job.kind === 'merge') {
    const gate = work('gate', job.change, job.sha);
    if (gate.error ? failed(gate) || offline(gate) : refused(gate)) return done();
  }
  got.leaseAsked = Date.now();
  const lease = work('lease', job.resource, '--ttl', job.ttl);
  if (lease.error || !lease.token) { if ((lease.error ? failed(lease) : no('WORK_FAILED', 'token 없음')) || offline(lease)) return done(); }
  else got.token = String(lease.token);

  // A key of this run's own: the work record repeats its first answer to a repeated key, so another run would look new.
  const write = effect => work('record', 'effect.intended', effect, '--body', JSON.stringify({kind: job.kind, target: job.kind === 'merge' ? job.change : job.resource}), '--key', `effect.intended:${effect}:${process.pid}.${Date.now()}`);
  // A commit that is what the target has now does not go out again. What the deploy's own check sees comes first; without
  // a clear answer from it, the last deploy to this target that the database holds as confirmed decides.
  let there = null, already = false;
  if (job.kind === 'deploy') {
    there = seen(job);
    if (there === 0) already = true;
    else if (there !== 1) {
      const last = work('deployed', job.resource);
      if (last.error) { if (failed(last)) return done(); }
      else already = last.sha === job.sha;
    }
    if (already && shadow) no('ALREADY_DONE', job.effect);
  }
  const stop = already && !shadow;
  // The intention goes in before the effect, under a key made from what is done. A second deploy of a commit that was
  // already deployed (a rollback, after another one) is a new effect and gets the next number.
  for (let nth = 1; nth <= 20; nth++) {
    const effect = nth === 1 ? job.effect : `${job.effect}:${nth}`;
    got.effect = effect;
    // Look first and write only what is not there: a second intention stays in the database as a conflict somebody has to resolve.
    let known = work('show', effect);
    if (known.error === 'NOT_FOUND') {
      if (stop) { journal.set(id, {intended: 0}); no('ALREADY_DONE', effect); break; }
      const wrote = write(effect);
      const result = String(wrote.result ?? '');
      if (!wrote.error) journal.set(id, {effect, intended: 1});
      if (result === 'applied') break;
      if (!/^(duplicate|conflict:already_intended)/.test(result) && wrote.error !== 'KEY_CLASH') {
        if (wrote.error ? failed(wrote) : no('OFFLINE', `effect.intended 을(를) DB가 받지 않음 ${result}`)) return done();
        break;
      }
      known = work('show', effect); // somebody else wrote it in between
    }
    if (known.error) { if (failed(known)) return done(); break; }
    if (known.result === 'confirmed') {
      if (job.kind === 'deploy' && !stop && nth < 20) continue;
      journal.set(id, {intended: 0}); // its result belongs to the attempt that did it
      if (no('ALREADY_DONE', effect)) return done();
      break;
    }
    // Tried before. It goes again only when the record says it failed: then the intention is written once more, which opens
    // the effect again, so that an unknown end of this run is unknown to every machine and is told about.
    // Before that a deploy is looked up where it runs, when there is a way to look.
    if (there === 0) {
      work('settle', effect, '--confirmed', `실물 확인 ${job.sha}`);
      journal.set(id, {intended: 0});
      no('ALREADY_DONE', effect);
    } else if (stop) {
      journal.set(id, {intended: 0});
      no('ALREADY_DONE', effect);
    } else if (known.result === 'failed') {
      const again = write(effect);
      if (!again.error && again.result === 'applied') { journal.set(id, {effect, intended: 1}); break; }
      journal.set(id, {intended: 0});
      if (again.error) failed(again); else no('RESULT_UNKNOWN', `다른 곳에서 시작한 ${effect}`);
    } else {
      journal.set(id, {intended: 0});
      no('RESULT_UNKNOWN', `다른 곳에서 시작한 ${effect}`);
    }
    break;
  }
  if (got.token) {
    const check = work('check', job.resource, got.token, ...(job.kind === 'merge' ? ['--pr', job.change] : ['--effect', got.effect]), '--sha', job.sha);
    if (check.error) failed(check); else refused(check);
  }
  return done();
}

async function run(job, command, cfg) {
  const shadow = cfg.mode === 'shadow', started = Date.now();
  const work = workCommand(workBin(cfg), shadow ? 5000 : 15_000);
  let answerLeaseAsked, reasons = [], effect = job?.effect, token, limit = 0, journal, id;
  // Nothing on the recording side may change what happens in shadow; when it counts, every trouble is a refusal.
  try {
    if (!job) reasons = ['TARGET_REQUIRED: 저장소, PR 번호나 배포 대상, 40자리 커밋이 모두 있어야 함'];
    else {
      if (!shadow) ttlMs(job.ttl);
      journal = await openJournal(cfg.journal);
      recheck(journal, cfg, job.effect);
      const place = journal.begin({effect: job.effect, resource: job.resource, force: shadow});
      id = place.id;
      if (place.why) reasons.push(`${place.why.code}: ${place.why.text}`);
      if (id) {
        const answer = ask(job, {work, journal, id, shadow});
        ({token, effect} = answer);
        answerLeaseAsked = answer.leaseAsked;
        // The command must be over before the lease is, or a second one could start beside it.
        if (!shadow) limit = ttlMs(job.ttl) - (Date.now() - answer.leaseAsked) - cfg.marginMs;
        reasons.push(...answer.reasons.filter(reason => !reasons.includes(reason)));
      }
      if (!reasons.length && !shadow && limit < 1000) reasons.push('LEASE_SHORT: 확인하는 데 오래 걸려 남은 자리 시간이 모자람');
      if (job.kind === 'merge' && !reasons.length) {
        beforeMerge(job, work);
        const check = work('check', job.resource, token, '--pr', job.change, '--sha', job.sha);
        if (check.error) reasons.push(cut(`${check.error}: ${check.text ?? ''}`));
        else if (check.ok !== true || check.blockers?.length) reasons.push(...(check.blockers?.length ? check.blockers : ['not_ok']));
        if (!shadow) {
          limit = ttlMs(job.ttl) - (Date.now() - answerLeaseAsked) - cfg.marginMs;
          if (limit < 1000) reasons.push('LEASE_SHORT: CI 확인 뒤 남은 자리 시간이 모자람');
        }
      }
      if (id && (shadow || !reasons.length)) journal.set(id, {state: 'sent'});
    }
  } catch (error) { reasons.push(`GATE_ERROR: ${cut(error.message)}`); }

  const asked = Date.now() - started;
  const free = () => token && work('free', job.resource, token);
  const log = more => {
    try {
      mkdirSync(dirname(cfg.log), {recursive: true, mode: 0o700});
      appendFileSync(cfg.log, JSON.stringify({at: new Date(started).toISOString(), code: version(), mode: cfg.mode, effect: effect ?? null,
        blocked: reasons.length > 0, reasons, askedMs: asked, ...more}) + '\n', {mode: 0o600});
    } catch (error) { if (!shadow) say(`work-gate: 기록하지 못함: ${error.message}`); }
  };
  if (reasons.length && !shadow) {
    try { if (id) { journal.set(id, {state: 'failed', ref: '실행 전에 막음'}); tell(journal, work); } free(); } catch { /* the lease runs out by itself */ }
    log({ran: false});
    for (const reason of reasons) say(`WORK_REFUSED ${explain(reason)}`);
    if (reasons.some(reason => reason.startsWith('RESULT_UNKNOWN')))
      say(`확인: bin/work-gate recheck (병합), 또는 직접 본 뒤 bin/work-gate settle <effect> --confirmed <근거> | --failed <까닭>`);
    return REFUSED;
  }

  // A command that stops before it starts the work makes this file, so that a run that never began is not called unknown.
  const notStarted = journal && `${cfg.journal}.not-started.${process.pid}`;
  if (notStarted) { rmSync(notStarted, {force: true}); process.env.WORK_GATE_NOT_STARTED = notStarted; }
  const ran = await execute(command, limit);
  let end = {state: 'unknown'};
  try {
    if (job) {
      const never = !ran.started ? '명령을 시작하지 못함' : ran.code && notStarted && existsSync(notStarted) ? '시작 전에 멈춤' : null;
      end = never ? {state: 'failed', ref: never} : await outcome(job, {code: ran.code, timedOut: ran.timedOut || ran.killed}, cfg.waitMs);
      if (notStarted) rmSync(notStarted, {force: true});
      if (id) journal.set(id, {state: end.state, ref: end.ref ?? null, accepted: ran.code === 0 ? 1 : 0});
      if (end.state !== 'unknown') { // an unknown one keeps the place until the lease runs out
        if (id) tell(journal, work);
        if (end.state === 'confirmed' && job.kind === 'merge') work('record', 'change.merged', `pr:${job.change}`, '--body', JSON.stringify({sha: end.ref}));
        free();
      }
    }
  } catch (error) { if (!shadow) say(`work-gate: ${error.message}`); }
  log({ran: true, exit: ran.code, outcome: end.state});
  if (shadow || end.state !== 'unknown') return ran.code;
  say(`WORK_UNKNOWN ${effect}: 실행했지만 결과를 모릅니다(명령 종료 ${ran.code}${ran.timedOut ? ', 시간 초과로 끊음' : ''}). 확인하기 전에는 다시 실행되지 않습니다.`);
  say(`확인: ${job.kind === 'merge' ? 'bin/work-gate recheck, 또는 직접 본 뒤 ' : ''}bin/work-gate settle ${effect} --confirmed <근거> | --failed <까닭>`);
  return UNKNOWN;
}

/** What the record holds, per version of the judging code: how many runs, and each one that was or would have been stopped. */
function report(cfg) {
  const rows = existsSync(cfg.log) ? readFileSync(cfg.log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  for (const [code, list] of Map.groupBy(rows, row => `${row.code} ${row.mode}`)) {
    const stopped = list.filter(row => row.blocked);
    console.log(`${code}: ${list[0].at} ~ ${list.at(-1).at}, ${list.length}번 가운데 막${list[0].mode === 'on' ? '은 것' : '았을 것'} ${stopped.length}번`);
    for (const row of stopped) console.log(`  ${row.at} ${row.effect ?? '-'} ${row.reasons.map(explain).join(' / ')}${row.outcome ? ` → ${row.outcome}` : ''}`);
  }
}

async function main(argv) {
  const [verb, ...rest] = argv, cfg = loadConfig();
  if (verb === 'mode') { console.log(cfg.mode); return 0; }
  const split = rest.indexOf('--'), args = split < 0 ? rest : rest.slice(0, split), command = split < 0 ? [] : rest.slice(split + 1);
  const option = name => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1) ?? (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  if (['merge', 'deploy'].includes(verb) && command.length) {
    const job = verb === 'merge' ? mergeTarget(command) : deployTarget(args[0], args[1], {ttl: option('--ttl'), verify: option('--verify')});
    return cfg.mode === 'off' ? (await execute(command, 0)).code : run(job, command, cfg);
  }
  const files = {journal: join(dirname(configFile()), 'gate.db'), log: join(dirname(configFile()), 'gate.jsonl'), recheckMs: 120_000, ...cfg};
  if (verb === 'report') { report(files); return 0; }
  if (verb === 'recheck' || verb === 'settle') {
    const journal = await openJournal(files.journal), work = workCommand(workBin(cfg), 15_000);
    if (verb === 'settle') {
      const effect = args[0], [, resource] = /^eff:(merge:[^#]+|deploy:.+?)(?:#\d+)?:[0-9a-f]{40}(?::\d+)?$/.exec(effect ?? '') ?? [];
      const confirmed = option('--confirmed'), ref = confirmed ?? option('--failed');
      if (!resource || !ref?.trim()) { say('usage: work-gate settle <effect> --confirmed <근거> | --failed <까닭>'); return 2; }
      if (!journal.settle(effect, resource, confirmed ? 'confirmed' : 'failed', cut(ref))) { say('WORK_REFUSED 아직 실행 중'); return REFUSED; }
    } else recheck(journal, files);
    tell(journal, work);
    if (verb === 'settle') {
      const wanted = option('--confirmed') ? 'confirmed' : 'failed', held = work('show', args[0]);
      if (held.result !== wanted) { say(`WORK_UNKNOWN ${args[0]}: DB에 ${wanted}로 적히지 않았어요. DB의 지금 값: ${held.error ?? held.result ?? '모름'}`); return UNKNOWN; }
    }
    const left = journal.unknown();
    for (const row of left) console.log(`RESULT_UNKNOWN ${row.effect} ${new Date(row.at).toISOString()}`);
    const pending = journal.untold(), untold = pending.length;
    for (const row of pending) if (row.tell_error) console.log(`TELL_ERROR ${row.effect}: ${row.tell_error}`);
    if (untold) console.log(`DB에 아직 못 알린 결과 ${untold}건. 다음에 다시 보냄`);
    if (!left.length && !untold) console.log('결과를 모르는 실행 없음');
    return left.length || untold ? UNKNOWN : 0;
  }
  say('usage: work-gate merge|deploy ... -- <command>, recheck, settle, report');
  return 2;
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { say(`work-gate: ${error.message}`); process.exitCode = 70; });
