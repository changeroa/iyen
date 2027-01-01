#!/usr/bin/env bun
// Sends the "지금 하는 일" board to DUI (POST /api/ingest/now): only Dori lanes whose pane is live now
// (or could not be checked, and says so), and IYEN tickets that are
// moving (In Progress/In Review touched in the last 3 days), waiting on the owner, or carrying curated decision history.
// Each item carries an explanation (무슨 일 / 왜 / 어디까지 / 막힌 것 / 결정). Lane parts come from the brief and reports.jsonl.
// An open decision exists only while the Linear issue carries the `결정 대기` label (contract v1, linear-decisions.mjs) and
// is built from its question comment; explain.json (keyed by lane key or ticket id) supplies text, quotes, images and
// decided history only, never an open decision.
// Lanes from a DM or private channel are shown in full (owner decision 2026-12-17) and marked private; every item's text
// goes through dui-redact.mjs first, which masks secrets, personal information and customer-internal terms.
// Usage: bun dui-now-sync.mjs [--dry-run [--dump <owner-only local file>]]
import {iyenHome} from './home.mjs';
import {execFile} from 'node:child_process';
import {readFile, readdir} from 'node:fs/promises';
import {promisify} from 'node:util';
import {config, secret, api} from './slack-common.mjs';
import {allComments, everyPage, isWaiting, openQuestion, readGql, WAIT_LABEL_ID} from './linear-decisions.mjs';
import {nowSnapshot} from './dui-contract/now.mjs';
import {createHash} from 'node:crypto';
import {bareLink, holdsTerm, loadTerms, redact, redactDeep} from './dui-redact.mjs';
import {loadDuiConfig} from './dui-contract/config.mjs';

// Team-specific values live in dui.config.json (schema: dui-contract/config.mjs).
const dui = await loadDuiConfig(process.env.DUI_CONFIG ?? iyenHome()+'/dui.config.json');
const LANES = dui.paths.lanes;
const EXPLAIN = dui.paths.explain;
const WORKLOG = dui.paths.worklog;
const DONE_KEEP_MS = 86400_000;
const TOKEN = dui.paths.ingestToken;
const INGEST = dui.ingestUrl;
const MOVING_MS = 3 * 86400_000;
const dryRun = process.argv.includes('--dry-run');
// Without a usable list nothing that may come from a private thread is shown; tickets and public threads still are.
const terms = await loadTerms(dui.paths.redactTerms).catch(error => { console.error(error.message); return null; });
// Masked before it is cut: the masks do not recognise half a phone number or half a name.
const clip = (v, n = 200) => (typeof v === 'string' && v.trim() ? redact(v.trim().replace(/\s+/g, ' '), terms ?? []).slice(0, n) : null);

const cfg = await config();
const slackToken = await secret(cfg, cfg.userSecret);
// Hand-written explanations do not say which thread they came from, so without a list they are left out too.
const curated = terms ? JSON.parse(await readFile(EXPLAIN, 'utf8').catch(() => '{}')) : {};

const dataUrl = async path => `data:image/${path.endsWith('.png') ? 'png' : 'jpeg'};base64,${(await readFile(path)).toString('base64')}`;
const toImage = async i => ({src: await dataUrl(i.imagePath), caption: i.caption});
async function decisions(list = []) {
  return Promise.all(list.map(async d => ({...d,
    options: await Promise.all(d.options.map(async ({imagePath, caption, ...o}) => ({...o, image: imagePath ? await toImage({imagePath, caption}) : null}))),
    evidence: await Promise.all(d.evidence.map(async e => e.kind === 'images' ? {kind: 'images', images: await Promise.all(e.images.map(toImage))} : e)),
  })));
}
const history = list => decisions((list ?? []).filter(d => d.status === 'decided'));
// The board card for a labelled issue; answering it posts decisionId <key>:q-<question comment id> back to the poller.
function linearDecision(i) {
  const q = openQuestion(i);
  if (!q?.question) return {id: null, question: '결정 대기 라벨은 있지만 읽을 수 있는 질문 댓글이 없어요. 확인이 필요해요.', status: 'open',
    options: [], link: {label: 'Linear 이슈', url: i.url}, evidence: []};
  const options = q.options.map(o => ({key: o.key, label: clip(o.label, 120), pros: [], cons: [], image: null}));
  const answerable = options.some(o => o.key === q.rec);
  return {id: `${i.identifier}:q-${q.id}`, question: clip(q.question, 500), status: 'open', rec: answerable ? q.rec : null,
    options: answerable ? options : [], link: {label: 'Linear 질문', url: q.url},
    evidence: q.reason ? [{kind: 'quote', source: '추천 이유', text: clip(q.reason, 500)}] : []};
}

const live = await Bun.$`herdr-core ls`.json().then(r => new Set(r.terminals.filter(t => t.state === 'live').map(t => t.address)));

// A lane opened with `iyen launch` is recorded by its hub's address, so that hub is asked, once per run for all its lanes.
const hubs = new Map();
const askHub = hc => {
  if (!hubs.has(hc)) hubs.set(hc, promisify(execFile)(hc, ['ls', '--json'], {timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 1 << 24}).then(({stdout}) => {
    const {machines = [], terminals} = JSON.parse(stdout);
    return {connected: new Set(machines.filter(m => m.state === 'connected').map(m => m.name)),
      live: new Set(terminals.filter(t => t.state === 'live').map(t => t.address))};
  }).catch(() => { console.error('hub_unchecked: a hub did not answer, its lanes are shown as not checked'); return null; }));
  return hubs.get(hc);
};
async function liveness(lane) {
  const at = lane.sessionRef?.hub;
  if (!at) return live.has(lane.pane) ? 'live' : 'ended';
  if (!at.hc || !at.id) return lane.hcTerminal ? 'unchecked' : 'ended';
  const hub = await askHub(at.hc);
  // An address without a machine is on the hub itself.
  const answered = hub && (!at.id.includes('/') || hub.connected.has(at.id.slice(0, at.id.lastIndexOf('/'))));
  if (answered) return hub.live.has(at.id) ? 'live' : 'ended';
  // `dori watch` clears hcTerminal once it finds the terminal dead: without it an old record would come back here.
  return lane.hcTerminal ? 'unchecked' : 'ended';
}

const shared = new Map();
async function threadLink(thread) {
  const m = /^slack:([A-Z0-9]+)\/(\d+)\.(\d+)$/.exec(thread ?? '');
  if (!m) return {url: null, private: false};
  const [, channel, sec, frac] = m;
  if (!shared.has(channel)) {
    const info = await api(slackToken, 'conversations.info', {channel}).then(r => r.channel).catch(() => null);
    shared.set(channel, !!info && !info.is_private && !info.is_im && !info.is_mpim);
  }
  return {url: `https://slack.com/archives/${channel}/p${sec}${frac}`, private: !shared.get(channel)};
}

async function reports(key) {
  const raw = await readFile(`${LANES}/${key}/reports.jsonl`, 'utf8').catch(() => '');
  return raw.trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(r => r?.type === 'report');
}

async function briefParts(path) {
  const text = await readFile(path ?? '', 'utf8').catch(() => '');
  const body = text.split('<!-- dori launch: footer start -->')[0];
  const heading = /^#\s+(.+)$/m.exec(body)?.[1];
  const quote = /"([^"]{4,300})"/.exec(/^Owner\b.*$/m.exec(body)?.[0] ?? '')?.[1];
  return {what: clip(heading, 300), quote: clip(quote, 300)};
}

// A lane's state is its last report: a blocker blocks it; a question, or a milestone/done that hands the owner a choice, waits on him.
const ASKS_OWNER = new RegExp(dui.asksOwnerPattern, 'i');
function laneState(last) {
  if (last?.kind === 'blocker') return 'blocked';
  if (last?.kind === 'question' || (['done', 'milestone'].includes(last?.kind) && ASKS_OWNER.test(last.text ?? ''))) return 'waiting';
  return 'progress';
}

const items = [];
let privateShown = 0, privateWithheld = 0;
// A thread that cannot be placed counts as private.
const withhold = link => {
  if (terms || (link.url && !link.private)) return false;
  privateWithheld++;
  return true;
};
// Every owner request the lead logs: open ones are in progress or waiting on him, closed ones stay done for a day.
const requests = new Map();
for (const line of (await readFile(WORKLOG, 'utf8').catch(() => '')).split('\n').filter(Boolean)) {
  let e; try { e = JSON.parse(line); } catch { continue; }
  if (e.op === 'add') requests.set(e.id, {title: e.title, source: e.source, openedAt: e.at});
  const r = requests.get(e.id);
  if (!r) continue;
  if (e.op === 'next') r.next = e.text;
  if (e.op === 'close') { r.closedAt = e.at; r.result = e.result; }
}
for (const [id, r] of requests) {
  if (r.closedAt && Date.now() - Date.parse(r.closedAt) > DONE_KEEP_MS) continue;
  const link = await threadLink(r.source);
  if (withhold(link)) continue;
  if (link.private) privateShown++;
  const state = r.closedAt ? 'done' : /^회장님 답 대기/.test(r.next ?? '') ? 'waiting' : 'progress';
  items.push({kind: 'request', id: `req-${id}`, state, private: link.private, title: clip(r.title) ?? id, owner: null,
    at: r.closedAt ?? r.openedAt ?? null, url: link.url,
    explain: {what: clip(r.result ?? r.next ?? r.title, 400) ?? id, why: null,
      steps: [{label: '요청', state: 'done', at: r.openedAt ?? null},
        ...(r.closedAt ? [{label: '완료', state: 'done', at: r.closedAt}] : [{label: clip(r.next, 60) ?? '진행 중', state: 'now'}])],
      blocker: null, decisions: []}});
}

for (const file of (await readdir(LANES)).filter(f => f.endsWith('.json'))) {
  const lane = JSON.parse(await readFile(`${LANES}/${file}`, 'utf8'));
  if (lane.cancelled) continue;   // `dori cancel`: closed, but not done
  const closedAt = lane.closedAt ?? lane.history?.findLast?.(h => h.status === 'closed')?.at ?? null;
  const closed = !!closedAt || lane.status === 'closed';
  const alive = closed ? null : await liveness(lane);
  if (closed ? !closedAt || Date.now() - Date.parse(closedAt) > DONE_KEEP_MS : alive === 'ended') continue;
  const link = await threadLink(lane.thread);
  if (withhold(link)) continue;
  if (link.private) privateShown++;
  const reps = await reports(lane.key);
  const brief = await briefParts(lane.brief);
  const last = reps.at(-1);
  const steps = [{label: '시작', state: 'done', at: lane.openedAt ?? null},
    ...reps.filter(r => r.kind === 'milestone').slice(-3).map(r => ({label: clip(r.text, 60), state: 'done', at: r.at})),
    ...(closed ? [{label: '완료', state: 'done', at: closedAt}] : [
      ...(alive === 'unchecked' ? [{label: '확인 못 함: 일하는 기기가 응답하지 않아요', state: 'now'}] : []),
      {label: last && last.kind !== 'milestone' ? clip(last.text, 60) : '작업 중', state: 'now', at: last?.at ?? null},
      {label: '완료 확인', state: 'todo'}])];
  const extra = curated[lane.key] ?? {};
  items.push({kind: 'lane', id: lane.key, state: closed ? 'done' : laneState(last), private: link.private, title: clip(lane.title ?? lane.key) ?? lane.key, owner: lane.key,
    at: last?.at ?? lane.openedAt ?? null, url: link.url,
    explain: {what: extra.what ?? brief.what ?? clip(lane.title ?? lane.key),
      why: extra.why ?? (brief.quote ? {who: '회장님 요청', when: lane.openedAt ?? null, quote: brief.quote} : null),
      steps, blocker: extra.blocker ?? (!closed && last?.kind === 'blocker' ? clip(last.text, 400) : null),
      decisions: await history(extra.decisions)}});
}

const curatedIds = Object.keys(curated).filter(k => /^IYEN-\d+$/.test(k));
const fields = 'identifier title url updatedAt description state { name type } assignee { displayName name } delegate { displayName name }';
const marked = 'labels { nodes { id } } comments(first: 50, filter: {body: {startsWith: "[decision-"}}) { pageInfo { hasNextPage endCursor } nodes { id url body createdAt } }';
const page = (name, n, filter, extra = '', after = null) => `${name}: issues(first: ${n}${after ? `, after: ${JSON.stringify(after)}` : ''}, filter: {team: {key: {eq: "${dui.linear.teamKey}"}}, ${filter}}) { pageInfo { hasNextPage endCursor } nodes { ${fields} ${extra} } }`;
// A failed or partial lookup throws before anything is sent, so DUI keeps the last good board.
const lists = [['waiting', 50, `labels: {some: {id: {eq: "${WAIT_LABEL_ID}"}}}`, marked],
  ['moving', 100, 'state: {name: {in: ["In Progress", "In Review", "검수"]}}'],
  ['decided', 50, `number: {in: [${curatedIds.map(k => k.split('-')[1]).join(',')}]}`]];
const data = await readGql(`{ ${lists.map(list => page(...list)).join(' ')} }`);
for (const [name, n, filter, extra = ''] of lists) data[name] = {nodes: await everyPage(data[name],
  async after => (await readGql(`{ ${page(name, n, filter, extra, after)} }`))[name], name)};
const waiting = await Promise.all(data.waiting.nodes.filter(isWaiting).map(i => allComments(i)));
const waitingIds = new Set(waiting.map(i => i.identifier));
const FLOW = ['Todo', 'In Progress', 'In Review', 'Done'];
const LABEL = {Todo: '할 일', 'In Progress': '진행', 'In Review': '검수', Done: '완료'};
// 검수 is the current review state and In Review the old one; both show as the 검수 step.
const flowName = name => ({'To Do': 'Todo', '검수': 'In Review'})[name] ?? name;
const seen = new Set();
for (const i of [...waiting, ...data.decided.nodes, ...data.moving.nodes]) {
  const extra = curated[i.identifier];
  const waits = waitingIds.has(i.identifier);
  if (seen.has(i.identifier)) continue;
  // An open ticket untouched for three days is shown as stalled rather than dropped.
  const stale = Date.now() - Date.parse(i.updatedAt) > MOVING_MS;
  seen.add(i.identifier);
  const at = FLOW.indexOf(flowName(i.state.name));
  const steps = FLOW.map((s, n) => ({label: LABEL[s], state: at < 0 ? 'todo' : n < at ? 'done' : n === at ? 'now' : 'todo'}));
  const problem = /문제:\s*\n+([^\n]+)/.exec(i.description ?? '')?.[1];
  const finished = ['completed', 'canceled'].includes(i.state.type);
  if (finished && Date.now() - Date.parse(i.updatedAt) > DONE_KEEP_MS) continue;
  const state = finished ? 'done' : waits ? 'waiting' : stale ? 'stalled' : flowName(i.state.name) === 'In Review' ? 'review' : 'progress';
  items.push({kind: 'ticket', id: i.identifier, state, title: clip(`${i.identifier} ${i.title}`), url: i.url, at: i.updatedAt,
    owner: clip(i.delegate?.displayName ?? i.assignee?.displayName ?? i.assignee?.name) ?? '담당 미정',
    explain: {what: extra?.what ?? clip(problem, 400) ?? clip(i.title), why: extra?.why ?? null,
      steps: at < 0 ? [{label: i.state.name, state: 'now'}] : steps, blocker: extra?.blocker ?? null,
      decisions: [...(await history(extra?.decisions)).slice(waits ? -5 : -6), ...(waits ? [linearDecision(i)] : [])]}});
}
items.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
// The ingest schema takes at most 100 items: keep every live item and drop the oldest finished ones first.
const MAX_ITEMS = 100;
if (items.length > MAX_ITEMS) {
  const live = items.filter(i => i.state !== 'done');
  const keep = new Set([...live, ...items.filter(i => i.state === 'done')].slice(0, MAX_ITEMS));
  items.splice(0, items.length, ...items.filter(i => keep.has(i)));
}

// Ids and links are not masked as text: an id that holds a listed phrase becomes a digest, and a Linear link loses its title.
const safeId = (id, kind) => terms && holdsTerm(id, terms) ? `${kind}-${createHash('sha256').update(id).digest('hex').slice(0, 12)}` : id;
const safe = item => ({...redactDeep(item, terms ?? []), url: bareLink(item.url),
  id: safeId(item.id, item.kind)});
const shownItems = items.map(safe);
for (const d of shownItems.flatMap(item => item.explain.decisions)) {
  if (d.link) d.link.url = bareLink(d.link.url);
  // An open decision's id is how its answer finds the question; it is made of a ticket number and a comment id.
  if (d.id && d.status !== 'open') d.id = safeId(d.id, 'decision');
}
const body = nowSnapshot.parse({observedAt: new Date().toISOString(), items: shownItems});
const isOpen = d => d?.status === 'open' && 'question' in d;
// Image data and open decision ids are not text: a short phrase could match them by chance and stop the board.
const asText = JSON.stringify(body, function (key, value) { return key === 'src' || (key === 'id' && isOpen(this)) ? undefined : value; });
if (terms && holdsTerm(asText, terms)) throw new Error('redact_incomplete: a listed phrase is still on the board, nothing was sent');
const summary = {lanes: items.filter(i => i.kind === 'lane').length, tickets: items.filter(i => i.kind === 'ticket').length,
  openDecisions: items.flatMap(i => i.explain.decisions).filter(d => d.status === 'open').length, privateShown, privateWithheld, redactTerms: terms?.length ?? null, bytes: JSON.stringify(body).length};
if (dryRun && process.argv.includes('--dump')) await (await import('node:fs/promises')).writeFile(process.argv[process.argv.indexOf('--dump') + 1], JSON.stringify(body), {mode: 0o600});
if (dryRun) { console.log(JSON.stringify({mode: 'dry-run', ...summary})); process.exit(0); }
const tok = JSON.parse(await readFile(TOKEN, 'utf8'));
const post = await fetch(INGEST, {method: 'POST', redirect: 'manual',
  headers: {'content-type': 'application/json', 'CF-Access-Client-Id': tok.clientId, 'CF-Access-Client-Secret': tok.clientSecret},
  body: JSON.stringify(body)});
console.log(JSON.stringify({mode: 'post', status: post.status, ...summary}));
if (post.status !== 200) process.exit(1);
