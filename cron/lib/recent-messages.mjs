// recent-messages.mjs [--hours N] [--limit N] [--markers] SOURCE...
// SOURCE: slack:CHANNEL  slack-dm:USER  discord:CHANNEL  discord-dm:USER
// A source prefixed with ? is optional: its failure prints an {source,error} row only.
// A failing required source prints an error row and makes the exit code 1.
// Prints one JSON object per message (oldest first): {source,ts,iso,user,owner,bot,text,thread}
// Slack thread replies inside the window are included. --markers prints only a JSON array of
// owner message ids (used by gates to detect new owner input).
// Recent-message history for scheduled jobs. Tokens are read from Dori's files.
import {readFileSync} from 'node:fs';
const argv = process.argv.slice(2);
let hours = 48, limit = 200, markers = false;
const sources = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--hours') hours = Number(argv[++i]);
  else if (argv[i] === '--limit') limit = Number(argv[++i]);
  else if (argv[i] === '--markers') markers = true;
  else sources.push(argv[i]);
}
if (!sources.length) { console.error('usage: recent-messages.mjs [--hours N] [--markers] slack:C.. discord:..'); process.exit(64); }
const since = Date.now() - hours * 3600e3;
const slackCfg = JSON.parse(readFileSync('/Users/iyen/.dori/slack-runtime.json', 'utf8'));
const discordCfg = JSON.parse(readFileSync('/Users/iyen/.dori/discord-runtime.json', 'utf8'));
const slackToken = () => readFileSync('/Users/iyen/.dori/slack-user.token', 'utf8').trim();
const discordToken = () => readFileSync('/Users/iyen/.dori/discord.token', 'utf8').trim();
const slackOwners = new Set(slackCfg.ownerUserIds), discordOwners = new Set(discordCfg.ownerUserIds);

async function slack(method, params) {
  const r = await fetch('https://slack.com/api/' + method + '?' + new URLSearchParams(params), {headers: {Authorization: 'Bearer ' + slackToken()}, signal: AbortSignal.timeout(30000)});
  const j = await r.json();
  if (!j.ok) throw new Error(`slack ${method}: ${j.error}`);
  return j;
}
async function discord(path, init = {}) {
  const r = await fetch('https://discord.com/api/v10' + path, {...init, headers: {Authorization: 'Bot ' + discordToken(), 'Content-Type': 'application/json'}, signal: AbortSignal.timeout(30000)});
  if (!r.ok) throw new Error(`discord ${path}: HTTP ${r.status}`);
  return r.json();
}
const out = [];
const push = m => { if (m.text || m.files) out.push(m); };
let failed = false;
for (const raw of sources) {
 const optional = raw.startsWith('?');
 const src = optional ? raw.slice(1) : raw;
 try {
  const [kind, id] = src.split(':');
  if (kind === 'slack' || kind === 'slack-dm') {
    const channel = kind === 'slack' ? id : (await slack('conversations.open', {users: id})).channel.id;
    const h = await slack('conversations.history', {channel, oldest: String(since / 1000), limit: String(Math.min(limit, 200))});
    for (const m of h.messages) {
      const row = x => ({source: src, ts: x.ts, iso: new Date(Number(x.ts) * 1000).toISOString(), user: x.user || x.bot_id, owner: slackOwners.has(x.user), bot: x.user === slackCfg.selfUserId, text: x.text, thread: x.thread_ts && x.thread_ts !== x.ts ? x.thread_ts : undefined, files: x.files?.length || undefined});
      push(row(m));
      if (m.reply_count) {
        const r = await slack('conversations.replies', {channel, ts: m.ts, oldest: String(since / 1000), limit: '100'});
        for (const x of r.messages.slice(1)) push(row(x));
      } else if (m.latest_reply && Number(m.latest_reply) * 1000 >= since) {
        const r = await slack('conversations.replies', {channel, ts: m.ts, limit: '100'});
        for (const x of r.messages.slice(1)) if (Number(x.ts) * 1000 >= since) push(row(x));
      }
    }
  } else if (kind === 'discord' || kind === 'discord-dm') {
    const channel = kind === 'discord' ? id : (await discord('/users/@me/channels', {method: 'POST', body: JSON.stringify({recipient_id: id})})).id;
    const msgs = await discord(`/channels/${channel}/messages?limit=${Math.min(limit, 100)}`);
    for (const m of msgs) {
      if (Date.parse(m.timestamp) < since) continue;
      push({source: src, ts: m.id, iso: m.timestamp, user: m.author?.username, owner: discordOwners.has(m.author?.id), bot: m.author?.id === discordCfg.selfUserId, text: m.content, files: m.attachments?.length || undefined});
    }
  } else throw new Error('unknown source ' + src);
 } catch (e) {
  if (!optional) failed = true;
  console.log(JSON.stringify({source: src, optional, error: e.message}));
 }
}
out.sort((a, b) => a.iso.localeCompare(b.iso));
if (markers) console.log(JSON.stringify(out.filter(m => m.owner).map(m => m.source + '/' + m.ts)));
else for (const m of out) console.log(JSON.stringify(m));
if (failed) process.exitCode = 1;
