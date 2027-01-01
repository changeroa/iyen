// Automation health watcher (owner approval 2026-12-19, #dui thread 1797667696.340329): finds launchd jobs and
// ~/.dori/cron jobs that fail, stop running, lose the consumer of their output, or keep repeating one error, and
// tells the lead through the Dori inbox. Detect only: it never stops, starts or edits another job and never posts to Slack.
// Run: node automation-health.mjs [--dry-run] [--json]   (launchd com.iyen.dori.automation-health, every 15 minutes)
import {code,iyenHome} from './home.mjs';
import {execFile} from 'node:child_process';
import {readFile, readdir, writeFile, rename, mkdir} from 'node:fs/promises';
import {basename} from 'node:path';
import {promisify} from 'node:util';
import {redact} from './dui-redact.mjs';
import {enqueue} from './inbox.mjs';

const run = promisify(execFile);
const HOME = '/Users/iyen';
const AGENTS = HOME + '/Library/LaunchAgents';
const CRON = iyenHome()+'/cron';
const STATE_DIR = iyenHome()+'/state';
const STATE_FILE = STATE_DIR + '/automation-health/state.json';
const CONSUMERS = code + '/runtime/automation-consumers.json';
const REQUIRED = code + '/runtime/required-jobs.json';
const SLACK_CONFIG = iyenHome()+'/slack-runtime.json';
export const OWN_LABEL = /^(com\.iyen|com\.iyendev|com\.iyenteam|dev\.iyen|io\.iyen)\./;
const GRACE = 300;
const REPEAT_MIN = 3;
const REPEAT_WINDOW = 7 * 86400;

// Expected seconds between runs, or null for daemons and load-only jobs.
export function periodSeconds(plist) {
  if (plist.StartInterval) return plist.StartInterval;
  const cal = plist.StartCalendarInterval;
  if (!cal) return null;
  const list = Array.isArray(cal) ? cal : [cal];
  if (list.some(c => c.Day !== undefined)) return 31 * 86400;
  if (list.some(c => c.Weekday !== undefined)) return 7 * 86400;
  if (list.some(c => c.Hour !== undefined)) {
    // Longest gap between the day's run times, midnight included: uneven schedules rest longer than 86400/n.
    const at = [...new Set(list.flatMap(c => (c.Hour === undefined ? [...Array(24).keys()] : [c.Hour]).map(h => h * 3600 + (c.Minute ?? 0) * 60)))].sort((a, b) => a - b);
    return Math.max(...at.map((t, i) => (at[i + 1] ?? at[0] + 86400) - t));
  }
  return 3600 / Math.max(1, new Set(list.map(c => c.Minute ?? 0)).size);
}

// run-job writes "YYYY-MM-DD HH:MM:SS [job] message" in KST.
export function parseRunLog(text) {
  const runs = [];
  for (const line of text.split('\n')) {
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) \[[^\]]+\] (.*)$/.exec(line);
    if (!m) continue;
    const at = Date.parse(`${m[1]}T${m[2]}+09:00`) / 1000, msg = m[3];
    if (msg.startsWith('start') || msg.startsWith('skip:')) runs.push({at, outcome: msg.startsWith('skip:') ? 'skip' : 'running', line});
    const cur = runs.at(-1);
    if (!cur) continue;
    if (msg === 'ok') cur.outcome = 'ok';
    else if (msg === 'gate: skip') cur.outcome = 'skip';
    else if (msg.startsWith('FAIL:')) { cur.outcome = 'fail'; cur.error = msg.slice(5).trim(); }
  }
  return runs;
}

// Same failure, different run: drop times, log paths, ids and numbers so the cause stays.
export function signature(line) {
  return String(line ?? '')
    .replace(/\(log [^)]*\)/g, '')
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g, 'T')
    .replace(/\/[\w./-]+/g, 'PATH')
    .replace(/\b[0-9a-f]{7,}\b/gi, 'H')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ').trim().slice(0, 160);
}

// Asleep spans from `pmset -g log`; the Mac mini normally never sleeps, so this is usually empty.
export function sleepSpans(pmsetLog) {
  const spans = [];
  let asleep = null;
  for (const line of pmsetLog.split('\n')) {
    const m = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2}) (Sleep|Wake|DarkWake)\s/.exec(line);
    if (!m) continue;
    const at = Date.parse(`${m[1].replace(' ', 'T')}${m[2]}:${m[3]}`) / 1000;
    if (m[4] === 'Sleep') asleep ??= at;
    else if (asleep !== null) { spans.push([asleep, at]); asleep = null; }
  }
  if (asleep !== null) spans.push([asleep, Infinity]);
  return spans;
}

export function awakeSeconds(from, to, spans) {
  let s = to - from;
  for (const [a, b] of spans) s -= Math.max(0, Math.min(b, to) - Math.max(a, from));
  return s;
}

// One job's problems. job: {name, label, period, loaded, pid, exitCode, keepAlive, lastRunAt, runs, errorLine, log}
export function detect(job, now, spans) {
  const out = [];
  const add = (kind, detail, sig = kind, lastError = job.errorLine) => out.push({job: job.name, kind, signature: sig, detail, lastError: lastError ?? null, log: job.log ?? null});
  if (job.label && !job.loaded) { add('not-loaded', 'plist는 있지만 launchd에 올라가 있지 않음'); return out; }
  if (job.keepAlive && job.loaded && !job.pid) add('down', `상주 프로세스가 떠 있지 않음 (exit ${job.exitCode})`, `down ${job.exitCode}`);
  const last = job.runs?.at(-1);
  if (last?.outcome === 'fail') add('failed', '마지막 실행 실패', 'failed ' + signature(last.error));
  else if (!job.runs && job.period && !job.pid && job.exitCode !== 0 && job.exitCode !== undefined) add('failed', `마지막 종료 코드 ${job.exitCode}`, `failed ${job.exitCode} ${signature(job.errorLine)}`);
  if (job.period && job.lastRunAt) {
    const awake = awakeSeconds(job.lastRunAt, now, spans);
    if (awake > 2 * job.period + GRACE) add('stale', `주기 ${fmt(job.period)}인데 마지막 실행이 ${fmt(now - job.lastRunAt)} 전`, 'stale');
  }
  const fails = (job.runs ?? []).filter(r => r.outcome === 'fail' && now - r.at < REPEAT_WINDOW);
  const counts = new Map();
  for (const r of fails) { const s = signature(r.error); counts.set(s, {n: (counts.get(s)?.n ?? 0) + 1, error: r.error}); }
  for (const [sig, {n, error}] of counts) if (n >= REPEAT_MIN) add('repeated', `같은 오류 ${n}회(7일)`, 'repeated ' + sig, error);
  return out;
}

// consumers: links from automation-consumers.json; active(name,type) says whether a job is enabled and loaded.
export function orphans(links, active) {
  return links.filter(l => l.consumer.type !== 'external' && active(l.producer, 'producer') && !active(l.consumer.name, l.consumer.type))
    .map(l => ({job: l.producer, kind: 'orphan', signature: 'orphan ' + l.consumer.name, detail: `출력(${l.output})을 읽던 ${l.consumer.name}이 꺼져 있거나 없음`, lastError: null, log: null}));
}

// Jobs the team's policy relies on (required-jobs.json). files: names in ~/Library/LaunchAgents; loaded: labels in
// launchctl list. One turned off on purpose carries off: {why, link} and is not reported; without a link it still is.
export function requiredProblems(required, files, loaded) {
  const out = [];
  for (const {label, does, off} of required) {
    if (off?.link) continue;
    const state = files.includes(`${label}.plist.disabled`) ? '.disabled로 꺼져 있음'
      : !files.includes(`${label}.plist`) ? '없음'
      : !loaded.has(label) ? '꺼져 있음(launchd에 올라가 있지 않음)' : null;
    if (state) out.push({job: label, kind: 'required', signature: 'required ' + state, detail: `정책이 기대는 예약 작업이 ${state} — 맡은 일: ${does}`, lastError: null, log: null});
  }
  return out;
}

// A required job is told once, by requiredProblems; one turned off on purpose is not told as not-loaded either.
export function mergeRequired(problems, required, files, loaded) {
  const listed = new Set(required.map(r => r.label));
  return [...problems.filter(p => !(p.kind === 'not-loaded' && listed.has(p.job))), ...requiredProblems(required, files, loaded)];
}

export const problemKey = p => `${p.job}|${p.signature}`;

// Compare with what was already reported; returns the inbox text (or null) and the next state.
export function diff(prevOpen, problems, now) {
  const open = {};
  const fresh = [];
  for (const p of problems) {
    const k = problemKey(p);
    open[k] = prevOpen[k] ?? {job: p.job, kind: p.kind, since: now};
    if (!prevOpen[k]) fresh.push(p);
  }
  const stillBad = new Set(problems.map(p => p.job));
  const recovered = [...new Set(Object.values(prevOpen).map(o => o.job))].filter(j => !stillBad.has(j));
  return {open, fresh, recovered};
}

export function eventText(fresh, recovered) {
  if (!fresh.length && !recovered.length) return null;
  const lines = ['[AUTOMATION] 자동 작업 상태 변화 (automation-health, Slack에 올리지 말 것)'];
  for (const p of fresh) lines.push(`- ${p.job}: ${p.kind} — ${p.detail}${p.lastError ? ` | 마지막 오류: ${redact(p.lastError).slice(0, 300)}` : ''}${p.log ? ` | 로그: ${p.log}` : ''}`);
  for (const j of recovered) lines.push(`- RECOVERED ${j}: 이전에 알린 문제가 모두 사라짐`);
  return lines.join('\n');
}

function fmt(s) {
  return s >= 86400 ? `${Math.round(s / 3600 / 24 * 10) / 10}일` : s >= 3600 ? `${Math.round(s / 360) / 10}시간` : `${Math.round(s / 60)}분`;
}

const readText = p => readFile(p, 'utf8').catch(() => '');
const lastLine = t => t.split('\n').map(l => l.trim()).filter(Boolean).at(-1) ?? null;
async function json(p, fallback) { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return fallback; } }
async function sh(cmd, args) { try { return (await run(cmd, args, {maxBuffer: 64 << 20})).stdout; } catch (e) { return e.stdout ?? ''; } }

async function inventory(now, prevRuns) {
  const uid = (await sh('id', ['-u'])).trim();
  const loaded = new Map();
  for (const line of (await sh('launchctl', ['list'])).split('\n').slice(1)) {
    const [pid, status, label] = line.split('\t');
    if (label) loaded.set(label, {pid: pid === '-' ? null : Number(pid), exitCode: Number(status)});
  }
  const files = await readdir(AGENTS);
  const disabled = files.filter(f => f.endsWith('.plist.disabled')).map(f => f.replace(/\.plist\.disabled$/, ''));
  const jobs = [];
  const runCounts = {};
  for (const f of files.filter(f => f.endsWith('.plist'))) {
    const plist = JSON.parse(await sh('plutil', ['-convert', 'json', '-o', '-', `${AGENTS}/${f}`]) || '{}');
    const label = plist.Label ?? f.replace(/\.plist$/, '');
    if (!OWN_LABEL.test(label)) continue;
    const l = loaded.get(label);
    const args = plist.ProgramArguments ?? [];
    const runJob = args.findIndex(a => a.endsWith('/cron/bin/run-job'));
    const job = {name: label, label, period: periodSeconds(plist), loaded: !!l, pid: l?.pid ?? null, exitCode: l?.exitCode,
      keepAlive: !!plist.KeepAlive && !plist.StartInterval, log: plist.StandardErrorPath ?? plist.StandardOutPath ?? null};
    if (runJob >= 0) {
      const name = args[runJob + 1];
      const log = `${CRON}/logs/${name}/run.log`;
      const runs = parseRunLog(await readText(log));
      Object.assign(job, {name, runs, lastRunAt: runs.at(-1)?.at ?? null, log});
      const lastFail = runs.filter(r => r.outcome === 'fail').at(-1);
      job.errorLine = runs.at(-1)?.outcome === 'fail' ? lastFail.error : null;
    } else if (job.period && job.loaded) {
      // launchd keeps a run counter; a counter that stopped moving means the job stopped running. Many jobs log
      // nothing on a quiet run, so a first sighting only records the baseline and staleness starts from there.
      const runsNow = Number(/\n\s*runs = (\d+)/.exec(await sh('launchctl', ['print', `gui/${uid}/${label}`]))?.[1] ?? NaN);
      const prev = prevRuns[label];
      const at = prev && prev.runs === runsNow ? prev.at : now;
      runCounts[label] = {runs: runsNow, at};
      job.lastRunAt = at;
      if (job.exitCode !== 0) job.errorLine = lastLine(await readText(plist.StandardErrorPath ?? ''));
    }
    if (job.keepAlive && job.loaded && !job.pid) job.errorLine = lastLine(await readText(plist.StandardErrorPath ?? ''));
    jobs.push(job);
  }
  return {jobs, disabled, runCounts, files, loaded};
}

function isActive(jobs) {
  return (name, type) => jobs.some(j => j.loaded && (type === 'cron' ? j.label === `com.iyen.dori.cron.${name}` : (j.name === name || j.label === name)));
}

async function atomic(path, data) {
  await mkdir(path.slice(0, path.lastIndexOf('/')), {recursive: true});
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
  await rename(tmp, path);
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  const now = Date.now() / 1000;
  const state = await json(STATE_FILE, {open: {}, runs: {}});
  const spans = sleepSpans(await sh('pmset', ['-g', 'log']));
  const {jobs, disabled, runCounts, files, loaded} = await inventory(now, state.runs ?? {});
  const consumers = await json(CONSUMERS, {links: []});
  // A list that cannot be read is a problem of its own, never "nothing required".
  const required = (await json(REQUIRED, null))?.jobs;
  const found = [...jobs.flatMap(j => detect(j, now, spans)), ...orphans(consumers.links, isActive(jobs))];
  const problems = required ? mergeRequired(found, required, files, loaded)
    : [...found, {job: 'required-jobs.json', kind: 'required', signature: 'required unreadable', detail: '필수 예약 작업 목록을 읽지 못함', lastError: null, log: null}];
  const {open, fresh, recovered} = diff(state.open ?? {}, problems, now);
  const text = eventText(fresh, recovered);
  let eventId = null;
  if (!dry) {
    if (text) {
      eventId = 'automation-' + Math.round(now * 1000);
      const event = {id: eventId, source: 'automation-health', owner: true, status: 'pending', ts: String(now), receivedAt: new Date(now * 1000).toISOString(), text};
      // With Slack on the unified inbox, the lead dispatcher is the consumer; otherwise slack-service reads its own inbox.
      if ((await json(SLACK_CONFIG, {})).dispatch === 'external') enqueue({...event, config: SLACK_CONFIG});
      else await atomic(`${STATE_DIR}/inbox/${eventId}.json`, event);
    }
    await atomic(STATE_FILE, {checkedAt: new Date(now * 1000).toISOString(), open, runs: runCounts, eventId: eventId ?? state.eventId ?? null});
  }
  const summary = {checkedAt: new Date(now * 1000).toISOString(), jobs: jobs.length, disabled, problems, fresh: fresh.length, recovered, eventId};
  console.log(process.argv.includes('--json') ? JSON.stringify(summary, null, 2) : `AUTOMATION_HEALTH jobs=${jobs.length} problems=${problems.length} new=${fresh.length} recovered=${recovered.length}${eventId ? ' event=' + eventId : ''}`);
}

if (process.argv[1] && basename(process.argv[1]) === 'automation-health.mjs') await main();
