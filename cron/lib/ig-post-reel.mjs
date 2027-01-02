#!/usr/bin/env node
// Publish today's queued Reel through the official Instagram API (Instagram Login).
// Usage: ig-post-reel.mjs post [--dry-run] [--date YYYY-MM-DD]
//        ig-post-reel.mjs refresh            (refresh long-lived token if older than 7 days)
//        ig-post-reel.mjs check              (token + account + publishing limit, no writes)
// Secrets live only in 1Password vault claw item "Fomodang Instagram API"
// (fields: app_id, app_secret, access_token, ig_user_id, token_expires_at). Never printed.
// Output: one JSON line on stdout. Exit 0 ok/skip, 1 failure.
import {iyenHome} from '../../runtime/home.mjs';
import { execFileSync } from 'node:child_process';
import { kstDay } from '../../runtime/kst.mjs';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { findPublished, pickReel } from './reel-queue.mjs';
import { listRounds } from './missed-runs.mjs';

const HOME = process.env.HOME;
const QUEUE = `${iyenHome()}/state/fomodang-ig-queue.json`;
const OP_ITEM = 'Fomodang Instagram API';
// New Meta apps only get unified login: a never-expiring system user token on graph.facebook.com.
const GRAPH = 'https://graph.facebook.com/v23.0';
// The Cloudflare R2 bucket the video waits in while Instagram fetches it, from the job's private job.env.
const R2_SETTINGS = ['IG_R2_ACCOUNT_ID', 'IG_R2_BUCKET', 'IG_R2_PUBLIC_URL'];
const [CF_ACC, BUCKET, R2_PUBLIC] = R2_SETTINGS.map((name) => process.env[name]);

const args = process.argv.slice(2);
const cmd = args[0];
const dry = args.includes('--dry-run');
const dateArg = args.includes('--date') ? args[args.indexOf('--date') + 1] : null;
const today = kstDay();

const out = (o, code = 0) => { console.log(JSON.stringify(o)); process.exit(code); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function opEnv() {
  const env = { ...process.env };
  for (const l of readFileSync(`${HOME}/.config/op-claw/1password.env`, 'utf8').split('\n')) {
    const m = l.match(/^(?:export\s+)?([A-Z_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}
// Local op 2.42.0 on this Mac hangs on every command (2026-11-16), so op runs on oracle-1.
// The service account token goes over ssh stdin only; nothing is cached on disk.
const shq = (a) => `'${String(a).replace(/'/g, `'\\''`)}'`;
function op(opArgs, opts = {}) {
  const remote = `read -r T; OP_SERVICE_ACCOUNT_TOKEN="$T" timeout 60 op ${opArgs.map(shq).join(' ')} </dev/null`;
  return execFileSync('ssh', ['-o', 'ConnectTimeout=15', '-o', 'BatchMode=yes', 'oracle-1', remote], {
    input: `${opEnv().OP_SERVICE_ACCOUNT_TOKEN}\n`, encoding: 'utf8', timeout: 90000, ...opts,
  });
}
function secrets() {
  const j = JSON.parse(op(['item', 'get', OP_ITEM, '--vault', 'claw', '--format', 'json']));
  const s = {};
  for (const f of j.fields) if (f.label) s[f.label] = f.value;
  if (!s.access_token || !s.ig_user_id) throw new Error('1Password item missing access_token/ig_user_id');
  return s;
}
function saveToken(token, expiresAt) {
  op(['item', 'edit', OP_ITEM, '--vault', 'claw', `access_token[concealed]=${token}`, `token_expires_at[text]=${expiresAt}`], { stdio: ['pipe', 'ignore', 'ignore'] });
}
async function api(method, path, params, token) {
  const u = new URL(GRAPH + path);
  const body = new URLSearchParams({ ...params, access_token: token });
  const r = method === 'GET'
    ? await fetch(`${u}?${body}`)
    : await fetch(u, { method, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`${method} ${path}: ${r.status} ${j.error?.message ?? ''} (code ${j.error?.code ?? '?'}/${j.error?.error_subcode ?? '?'})`);
  return j;
}
function cfHeaders() {
  return {
    'X-Auth-Email': readFileSync(`${HOME}/.config/secrets/cloudflare-email`, 'utf8').trim(),
    'X-Auth-Key': readFileSync(`${HOME}/.config/secrets/cloudflare-api-key`, 'utf8').trim(),
  };
}
const r2url = (key) => `https://api.cloudflare.com/client/v4/accounts/${CF_ACC}/r2/buckets/${BUCKET}/objects/${key}`;
async function r2put(key, file) {
  const r = await fetch(r2url(key), { method: 'PUT', headers: { ...cfHeaders(), 'content-type': 'video/mp4' }, body: readFileSync(file) });
  if (!r.ok) throw new Error(`R2 upload ${r.status} ${(await r.text()).slice(0, 200)}`);
  const pub = `${R2_PUBLIC}/${key}`;
  const h = await fetch(pub, { method: 'HEAD' });
  if (!h.ok) throw new Error(`public URL not reachable: ${h.status}`);
  return pub;
}
async function r2del(key) {
  await fetch(r2url(key), { method: 'DELETE', headers: cfHeaders() }).catch(() => {});
}
function loadQueue() { return JSON.parse(readFileSync(QUEUE, 'utf8')); }
function saveQueue(q) { writeFileSync(QUEUE + '.tmp', JSON.stringify(q, null, 2)); renameSync(QUEUE + '.tmp', QUEUE); }

async function refresh(force = false) {
  const s = secrets();
  if (s.token_expires_at === 'never') return { refreshed: false, tokenExpiresAt: 'never' };
  const left = s.token_expires_at ? Date.parse(s.token_expires_at) - Date.now() : 0;
  if (!force && left > 53 * 864e5) return { refreshed: false, tokenExpiresAt: s.token_expires_at };
  const u = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(s.access_token)}`;
  const j = await (await fetch(u)).json();
  if (!j.access_token) throw new Error(`token refresh failed: ${j.error?.message ?? 'no token'}`);
  const exp = new Date(Date.now() + j.expires_in * 1000).toISOString();
  saveToken(j.access_token, exp);
  return { refreshed: true, tokenExpiresAt: exp };
}

// A replay of a missed round handles only that slot's item and never publishes it twice.
async function replay(q, slot) {
  const item = q.items.find((i) => `${i.date}T${i.time}` === slot);
  const interrupted = q.items.filter((i) => i !== item && i.status === 'publishing').map((i) => `${i.date} ${i.time ?? ''} ${i.title}`);
  const skip = (reason) => out({ ok: true, skip: true, reason, interrupted });
  if (!item) skip(`no item for ${slot}`);
  if (item.status === 'posted') skip(`${slot} already posted`);
  const s = secrets();
  const list = await api('GET', `/${s.ig_user_id}/media`, { fields: 'id,caption,permalink,timestamp', limit: '50' }, s.access_token);
  if (!Array.isArray(list.data)) throw new Error('account media list unavailable');
  const found = findPublished(list.data, item);
  if (found) {
    Object.assign(item, { status: 'posted', permalink: found.permalink, mediaId: found.id, postedAt: found.timestamp, reason: null });
    saveQueue(q);
    skip(`${slot} already on the account`);
  }
  // Cut off mid-publish and not listed: leave it for a person; regular runs keep reporting it.
  if (item.status === 'publishing') skip(`${slot} was cut off while publishing`);
  return { target: item, interrupted };
}

async function post() {
  const date = dateArg ?? today;
  if (!dry && date !== today) out({ ok: false, error: `refusing to publish item for ${date} on ${today}` }, 1);
  const q = loadQueue();
  const slotLimit = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false })
    .format(new Date(Date.now() + 15 * 60000));
  const rounds = listRounds(`${process.env.DORI_CRON_ROOT ?? `${iyenHome()}/cron`}/state`)
    .filter((r) => r.job === 'fomodang-ig-reels');
  // run-job marks a round "attempted" just before starting a replay; nothing has to reach this process through the agent.
  const slot = dry || dateArg ? null : rounds.find((r) => r.status === 'attempted' && r.round.startsWith(`${today}T`))?.round;
  let item, next, interrupted;
  if (slot) {
    ({ target: item, interrupted } = await replay(q, slot));
    next = q.items.filter((i) => i !== item && i.status === 'pending' && `${i.date}T${i.time}` > slot)
      .sort((a, b) => `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`))[0];
  } else {
    // Missed rounds whose replay is still due (or was already spent) are not caught up by a regular run.
    const exclude = dateArg || process.env.DORI_INCLUDE_MISSED ? []
      : rounds.filter((r) => r.status !== 'done').map((r) => r.round);
    ({ item, next } = pickReel(q.items, { date, slotLimit, anySlot: Boolean(dateArg), anyStatus: dry, exclude }));
    interrupted = q.items.filter((i) => i.status === 'publishing').map((i) => `${i.date} ${i.time ?? ''} ${i.title}`);
  }
  if (!item) out({ ok: true, skip: true, reason: `no pending item due by ${slotLimit} on ${date}`, interrupted });
  // Before the item is touched, so that it stays pending.
  const missing = R2_SETTINGS.filter((name) => !process.env[name]);
  if (missing.length) out({ ok: false, error: `setting missing: ${missing.join(', ')} in the private jobs/fomodang-ig-reels/job.env` }, 1);
  const key = `${date}-${item.youtubeId}-${Date.now()}.mp4`;
  const fail = (e) => {
    if (!dry) { item.status = 'failed'; item.reason = String(e.message ?? e); saveQueue(q); }
    out({ ok: false, dryRun: dry, date, title: item.title, error: String(e.message ?? e) }, 1);
  };
  try {
    let tok = { refreshed: false };
    try { tok = await refresh(); } catch (e) { tok = { refreshError: e.message }; }
    const s = secrets();
    const limit = await api('GET', `/${s.ig_user_id}/content_publishing_limit`, { fields: 'quota_usage,config' }, s.access_token);
    const videoUrl = await r2put(key, item.file);
    const c = await api('POST', `/${s.ig_user_id}/media`, { media_type: 'REELS', video_url: videoUrl, caption: item.caption, share_to_feed: 'true' }, s.access_token);
    let status = 'IN_PROGRESS';
    for (let i = 0; i < 60 && status === 'IN_PROGRESS'; i++) {
      await sleep(10000);
      status = (await api('GET', `/${c.id}`, { fields: 'status_code,status' }, s.access_token)).status_code;
    }
    if (status !== 'FINISHED') { await r2del(key); throw new Error(`container ${c.id} status ${status}`); }
    if (dry) { await r2del(key); out({ ok: true, dryRun: true, date, title: item.title, containerId: c.id, status, quota: limit.data?.[0], token: tok }); }
    // A run that dies from here on may have published: a later slot must not post the item again.
    item.status = 'publishing'; item.containerId = c.id; saveQueue(q);
    const p = await api('POST', `/${s.ig_user_id}/media_publish`, { creation_id: c.id }, s.access_token);
    await r2del(key);
    const m = await api('GET', `/${p.id}`, { fields: 'permalink,media_product_type,timestamp' }, s.access_token);
    // Confirm the Reel is listed on the account.
    const list = await api('GET', `/${s.ig_user_id}/media`, { fields: 'id,permalink', limit: '5' }, s.access_token);
    const listed = (list.data ?? []).some((x) => x.id === p.id);
    const pub = await fetch(m.permalink, { redirect: 'follow' }).then((r) => r.status).catch(() => 0);
    item.status = 'posted'; item.permalink = m.permalink; item.mediaId = p.id; item.postedAt = new Date().toISOString(); item.reason = null;
    saveQueue(q);
    out({ ok: true, date, title: item.title, permalink: m.permalink, mediaId: p.id, listedOnProfile: listed, permalinkHttp: pub, next: next ? { date: next.date, time: next.time, title: next.title } : null, interrupted, token: tok });
  } catch (e) { await r2del(key); fail(e); }
}

async function check() {
  const s = secrets();
  const me = await api('GET', `/${s.ig_user_id}`, { fields: 'id,username,media_count' }, s.access_token);
  const limit = await api('GET', `/${s.ig_user_id}/content_publishing_limit`, { fields: 'quota_usage,config' }, s.access_token);
  out({ ok: true, username: me.username, mediaCount: me.media_count, quota: limit.data?.[0], tokenExpiresAt: s.token_expires_at });
}

try {
  if (cmd === 'post') await post();
  else if (cmd === 'refresh') out({ ok: true, ...(await refresh(args.includes('--force'))) });
  else if (cmd === 'check') await check();
  else out({ ok: false, error: 'usage: post [--dry-run] [--date D] | refresh [--force] | check' }, 1);
} catch (e) { out({ ok: false, error: String(e.message ?? e) }, 1); }
