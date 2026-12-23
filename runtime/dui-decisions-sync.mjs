#!/usr/bin/env bun
// Sends the owner decision waits to the DUI decision inbox (POST /api/ingest/decisions). A wait is a Linear IYEN issue
// carrying the `결정 대기` label (contract v1, linear-decisions.mjs); its row comes from the open question comment.
// A failed or partial Linear lookup sends nothing, so DUI keeps the last good list. Prints only HTTP status and counts.
// Usage: bun dui-decisions-sync.mjs [--dry-run [--dump <owner-only local file>]]
//        bun dui-decisions-sync.mjs --resend <backup body.json>   (rollback: re-send a backed-up body with a fresh observedAt)
// Every real send first copies the last sent body (= what DUI stores) to SENT_DIR/backup-<time>.json, then records the new one as last-sent.json.
import {readFile, writeFile, copyFile, mkdir} from 'node:fs/promises';
import {decisionSnapshot} from './dui-contract/decisions.mjs';
import {waits} from './linear-decisions.mjs';
import {loadDuiConfig} from './dui-contract/config.mjs';
import {bareLink, loadTerms, redact} from './dui-redact.mjs';

const arg = k => process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : null;
const SENT_DIR = '/Users/iyen/.dori/state/dui-decisions';
const QA_FIELDS = ['value', 'title', 'rec', 'statusCategory', 'url'];
const TOKEN = '/Users/iyen/.dori/secrets/dui-ingest-service-token.json';
const INGEST = 'https://dui.iyen.dev/api/ingest/decisions';
const dryRun = process.argv.includes('--dry-run');
const kstDate = new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'});

const dui = await loadDuiConfig(process.env.DUI_CONFIG ?? '/Users/iyen/.dori/dui.config.json');
const listed = loadTerms(dui.paths.redactTerms);
// Tickets are shown without a list too, as on the board (dui-now-sync.mjs).
const terms = await listed.catch(error => { console.error(error.message); return []; });
const clip = v => (typeof v === 'string' && v.trim() ? redact(v.trim(), terms).slice(0, 2000) : null);

// Pre-send gate shared by sync and resend: qa rows must be a subset of owner rows, carry only QA_FIELDS, and come from shared sources.
function gate(body, sharedValues) {
  const values = body.owner.map(r => r.value);
  if (new Set(values).size !== values.length) throw new Error('duplicate_value');
  for (const r of body.qa) {
    if (Object.keys(r).some(k => !QA_FIELDS.includes(k))) throw new Error('qa_field_leak:' + r.value);
    if (!sharedValues.has(r.value)) throw new Error('qa_restricted_row:' + r.value);
  }
  const checked = decisionSnapshot.safeParse(body);
  if (!checked.success) throw new Error('contract_invalid:' + checked.error.issues.map(i => i.path.join('.') + ' ' + i.message).join('; '));
}

async function send(body, summary) {
  await mkdir(SENT_DIR, {recursive: true, mode: 0o700});
  const last = SENT_DIR + '/last-sent.json';
  const backup = SENT_DIR + '/backup-' + body.observedAt.replace(/[:.]/g, '-') + '.json';
  await copyFile(last, backup).catch(e => { if (e.code !== 'ENOENT') throw e; });
  const tok = JSON.parse(await readFile(TOKEN, 'utf8'));
  const res = await fetch(INGEST, {method: 'POST', redirect: 'manual',
    headers: {'content-type': 'application/json', 'CF-Access-Client-Id': tok.clientId, 'CF-Access-Client-Secret': tok.clientSecret},
    body: JSON.stringify(body)});
  if (res.status === 200) await writeFile(last, JSON.stringify(body), {mode: 0o600});
  console.log(JSON.stringify({mode: 'post', status: res.status, ...summary, backup}));
  if (res.status !== 200) process.exit(1);
}

if (arg('--resend')) {
  // A backup may be older than the list or than the masking itself.
  await listed;
  const saved = JSON.parse(await readFile(arg('--resend'), 'utf8'));
  const masked = row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k,
    k === 'url' ? {...v, url: bareLink(v.url)} : k === 'options' ? v?.map(clip) ?? null : ['title', 'question', 'rec', 'reason', 'deadline', 'impact'].includes(k) ? clip(v) : v]));
  const body = {...saved, owner: saved.owner.map(masked), qa: saved.qa.map(masked), observedAt: new Date().toISOString()};
  gate(body, new Set(body.qa.map(r => r.value)));
  await send(body, {observedAt: body.observedAt, owner: body.owner.length, qa: body.qa.length, resent: arg('--resend')});
  process.exit(0);
}

const observedAt = new Date().toISOString();
// Linear is the team's shared tracker, so every wait is visible to QA with the QA fields only.
const owner = (await waits()).map(w => {
  const q = w.question;
  const rec = q?.options.find(o => o.key === q.rec);
  return {
    value: w.key, title: clip(w.title), question: clip(q?.question) ?? clip('결정 대기 라벨은 있지만 질문 댓글이 없어요. 확인이 필요해요.'),
    rec: rec ? clip(`${rec.key}. ${rec.label}`) : null, reason: clip(q?.reason),
    options: q?.options.length ? q.options.map(o => clip(`${o.key}. ${o.label}`)) : null, deadline: null, impact: null,
    registeredOn: q ? kstDate.format(new Date(q.createdAt)) : null,
    statusCategory: 'decision', statusEvidence: {basis: 'explicit', checkedAt: observedAt}, url: {state: 'open', url: bareLink(q?.url ?? w.url)},
  };
});
const qa = owner.map(r => Object.fromEntries(QA_FIELDS.map(k => [k, r[k]])));
const body = {state: 'ready', observedAt, owner, qa};
gate(body, new Set(owner.map(r => r.value)));

const summary = {observedAt, owner: owner.length, qa: qa.length, ownerDecision: owner.length, missingQuestion: owner.filter(r => !r.options).length};
if (dryRun) {
  if (process.argv.includes('--dump')) await writeFile(arg('--dump'), JSON.stringify(body), {mode: 0o600});
  console.log(JSON.stringify({mode: 'dry-run', ...summary}));
} else {
  await send(body, summary);
}
