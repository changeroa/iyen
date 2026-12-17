#!/usr/bin/env bun
// Sends the "지금 하는 일" board to DUI (POST /api/ingest/now): only Dori lanes whose pane is live now, and IYEN tickets that are
// moving (In Progress/In Review touched in the last 3 days), waiting on the owner, or carrying curated decision history.
// Each item carries an explanation (무슨 일 / 왜 / 어디까지 / 막힌 것 / 결정). Lane parts come from the brief and reports.jsonl.
// An open decision exists only while the Linear issue carries the `결정 대기` label (contract v1, linear-decisions.mjs) and
// is built from its question comment; explain.json (keyed by lane key or ticket id) supplies text, quotes, images and
// decided history only, never an open decision.
// Lanes from a DM or private channel are shown in full (owner decision 2026-12-17) and marked private; every item's text
// goes through dui-redact.mjs first, which masks secrets, personal information and customer-internal terms.
// Usage: bun dui-now-sync.mjs [--dry-run [--dump <owner-only local file>]]
import {readFile, readdir} from 'node:fs/promises';
import {config, secret, api} from './slack-common.mjs';
import {isWaiting, openQuestion, readGql, WAIT_LABEL_ID} from './linear-decisions.mjs';
import {nowSnapshot} from '/Users/iyen/work/agent-dashboard/src/now-contract.ts';
import {loadTerms, redactDeep} from './dui-redact.mjs';

const LANES = '/Users/iyen/.dori/state/lanes';
const EXPLAIN = '/Users/iyen/.dori/state/dui-now/explain.json';
const TOKEN = '/Users/iyen/.dori/secrets/dui-ingest-service-token.json';
const INGEST = 'https://dui.iyen.dev/api/ingest/now';
const MOVING_MS = 3 * 86400_000;
const dryRun = process.argv.includes('--dry-run');
const clip = (v, n = 200) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, n) : null);

const cfg = await config();
const slackToken = await secret(cfg, cfg.userSecret);
const curated = JSON.parse(await readFile(EXPLAIN, 'utf8').catch(() => '{}'));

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

const items = [];
let privateShown = 0;
for (const file of (await readdir(LANES)).filter(f => f.endsWith('.json'))) {
  const lane = JSON.parse(await readFile(`${LANES}/${file}`, 'utf8'));
  if (lane.closedAt || lane.status === 'closed' || !live.has(lane.pane)) continue;
  const link = await threadLink(lane.thread);
  if (link.private) privateShown++;
  const reps = await reports(lane.key);
  const brief = await briefParts(lane.brief);
  const last = reps.at(-1);
  const steps = [{label: '시작', state: 'done', at: lane.openedAt ?? null},
    ...reps.filter(r => r.kind === 'milestone').slice(-3).map(r => ({label: clip(r.text, 60), state: 'done', at: r.at})),
    {label: last && last.kind !== 'milestone' ? clip(last.text, 60) : '작업 중', state: 'now', at: last?.at ?? null},
    {label: '완료 확인', state: 'todo'}];
  const extra = curated[lane.key] ?? {};
  items.push({kind: 'lane', id: lane.key, state: 'progress', private: link.private, title: clip(lane.title ?? lane.key) ?? lane.key, owner: lane.key,
    at: last?.at ?? lane.openedAt ?? null, url: link.url,
    explain: {what: extra.what ?? brief.what ?? clip(lane.title ?? lane.key),
      why: extra.why ?? (brief.quote ? {who: '회장님 요청', when: lane.openedAt ?? null, quote: brief.quote} : null),
      steps, blocker: extra.blocker ?? (last && ['blocker', 'question'].includes(last.kind) ? clip(last.text, 400) : null),
      decisions: await history(extra.decisions)}});
}

const curatedIds = Object.keys(curated).filter(k => /^IYEN-\d+$/.test(k));
const fields = 'identifier title url updatedAt description state { name type } assignee { displayName name } delegate { displayName name }';
const marked = 'labels { nodes { id } } comments(first: 50, filter: {body: {startsWith: "[decision-"}}) { pageInfo { hasNextPage } nodes { id url body createdAt } }';
const page = (name, n, filter, extra = '') => `${name}: issues(first: ${n}, filter: {team: {key: {eq: "IYEN"}}, ${filter}}) { pageInfo { hasNextPage } nodes { ${fields} ${extra} } }`;
// A failed or partial lookup throws before anything is sent, so DUI keeps the last good board.
const data = await readGql(`{ ${page('waiting', 50, `labels: {some: {id: {eq: "${WAIT_LABEL_ID}"}}}`, marked)}
  ${page('moving', 100, 'state: {name: {in: ["In Progress", "In Review"]}}')}
  ${page('decided', 50, `number: {in: [${curatedIds.map(k => k.split('-')[1]).join(',')}]}`)} }`);
for (const k of ['waiting', 'moving', 'decided']) if (data[k].pageInfo.hasNextPage) throw new Error('linear_lookup_incomplete:' + k);
const waiting = data.waiting.nodes.filter(isWaiting);
const waitingIds = new Set(waiting.map(i => i.identifier));
const FLOW = ['Todo', 'In Progress', 'In Review', 'Done'];
const LABEL = {Todo: '할 일', 'In Progress': '진행', 'In Review': '검수', Done: '완료'};
const seen = new Set();
for (const i of [...waiting, ...data.decided.nodes, ...data.moving.nodes]) {
  const extra = curated[i.identifier];
  const waits = waitingIds.has(i.identifier);
  if (seen.has(i.identifier) || (!extra && !waits && Date.now() - Date.parse(i.updatedAt) > MOVING_MS)) continue;
  seen.add(i.identifier);
  const at = FLOW.indexOf(i.state.name === 'To Do' ? 'Todo' : i.state.name);
  const steps = FLOW.map((s, n) => ({label: LABEL[s], state: at < 0 ? 'todo' : n < at ? 'done' : n === at ? 'now' : 'todo'}));
  const problem = /문제:\s*\n+([^\n]+)/.exec(i.description ?? '')?.[1];
  const state = ['completed', 'canceled'].includes(i.state.type) ? 'done' : i.state.name === 'In Review' ? 'review' : 'progress';
  items.push({kind: 'ticket', id: i.identifier, state, title: clip(`${i.identifier} ${i.title}`), url: i.url, at: i.updatedAt,
    owner: clip(i.delegate?.displayName ?? i.assignee?.displayName ?? i.assignee?.name) ?? '담당 미정',
    explain: {what: extra?.what ?? clip(problem, 400) ?? clip(i.title), why: extra?.why ?? null,
      steps: at < 0 ? [{label: i.state.name, state: 'now'}] : steps, blocker: extra?.blocker ?? null,
      decisions: [...(await history(extra?.decisions)).slice(waits ? -5 : -6), ...(waits ? [linearDecision(i)] : [])]}});
}
items.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));

const terms = await loadTerms();
const body = nowSnapshot.parse({observedAt: new Date().toISOString(), items: items.map(item => redactDeep(item, terms))});
const summary = {lanes: items.filter(i => i.kind === 'lane').length, tickets: items.filter(i => i.kind === 'ticket').length,
  openDecisions: items.flatMap(i => i.explain.decisions).filter(d => d.status === 'open').length, privateShown, bytes: JSON.stringify(body).length};
if (dryRun && process.argv.includes('--dump')) await (await import('node:fs/promises')).writeFile(process.argv[process.argv.indexOf('--dump') + 1], JSON.stringify(body), {mode: 0o600});
if (dryRun) { console.log(JSON.stringify({mode: 'dry-run', ...summary})); process.exit(0); }
const tok = JSON.parse(await readFile(TOKEN, 'utf8'));
const post = await fetch(INGEST, {method: 'POST', redirect: 'manual',
  headers: {'content-type': 'application/json', 'CF-Access-Client-Id': tok.clientId, 'CF-Access-Client-Secret': tok.clientSecret},
  body: JSON.stringify(body)});
console.log(JSON.stringify({mode: 'post', status: post.status, ...summary}));
if (post.status !== 200) process.exit(1);
