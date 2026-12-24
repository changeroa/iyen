// deliver.mjs <channel> <file> [thread_ts] -> prints Slack ts values (space separated)
// Posts through `dori send slack` (token from DORI_SLACK_TOKEN). Long text is split on
// line boundaries so no part exceeds Slack's comfortable message size.
// A line that is exactly <<<THREAD>>> splits the text: the part above is posted as the
// message, the part below as a reply in that message's thread (details out of the channel).
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {joinPoint} from '../../runtime/aspects/index.mjs';
import {assertLeadMay} from '../../runtime/lead-mode.mjs';
assertLeadMay('deliver');
const [channel, file, thread] = process.argv.slice(2);
if (!channel || !file) { console.error('usage: deliver.mjs <channel> <file> [thread]'); process.exit(64); }
// Slack mrkdwn safety net: agents tend to write GitHub markdown, which Slack shows literally.
// Outside code fences: **b**/__b__ -> *b*, # headings -> *heading*, [t](u) -> <u|t>, - / * bullets -> •.
function toMrkdwn(src) {
  let fence = false;
  return src.split('\n').map(line => {
    if (/^\s*```/.test(line)) { fence = !fence; return line; }
    if (fence) return line;
    return line
      .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/, (_, h) => `*${h.replace(/\*\*/g, '')}*`)
      .replace(/^(\s*)[-*+]\s+(?!\[[ xX]\])/, '$1• ')
      .replace(/\*\*(.+?)\*\*/g, '*$1*')
      .replace(/__(.+?)__/g, '*$1*')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<$2|$1>')
      .replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/, '');
  }).join('\n');
}
const raw = readFileSync(file, 'utf8');
const [mainSrc, detailSrc = ''] = raw.split(/^<<<THREAD>>>[ \t]*$/m);
const LIMIT = 11000;
function split(text) {
  const parts = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur && (cur.length + line.length + 1) > LIMIT) { parts.push(cur); cur = ''; }
    cur = cur ? cur + '\n' + line : line;
    while (cur.length > LIMIT) { parts.push(cur.slice(0, LIMIT)); cur = cur.slice(LIMIT); }
  }
  if (cur) parts.push(cur);
  return parts;
}
// The channel may be a role name ('@duty-room-channel'); the slack.send join point turns it into the ID.
const send = joinPoint('slack.send', (to, text, threadTs) => {
  const args = ['send', 'slack', '--to', to, '--text', text, ...(threadTs ? ['--thread', threadTs] : [])];
  const out = execFileSync('/Users/iyen/.bun/bin/dori', args, {encoding: 'utf8', timeout: 60000, env: process.env});
  const m = /SENT (\S+)/.exec(out);
  if (!m) throw new Error('dori send gave no ts: ' + out.slice(0, 200));
  return m[1];
});
const ts = [];
function post(parts, threadTs) {
  for (const [i, part] of parts.entries()) {
    const body = parts.length > 1 ? `${part}\n(${i + 1}/${parts.length})` : part;
    ts.push(send(channel, body, threadTs));
  }
}
post(split(toMrkdwn(mainSrc).trim()), thread);
const detail = toMrkdwn(detailSrc).trim();
if (detail) post(split(detail), thread || ts[0]);
console.log(ts.join(' '));
