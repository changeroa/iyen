// Shared by what builds an event: a short hash for its key, a clean short text, and the names of this machine.
import {createHash} from 'node:crypto';
import {hostname} from 'node:os';
import {NAME_CALL} from '../slack-policy.mjs';

export const hash = (value, length = 16) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, length);
export const cut = (text, max) => Array.from(String(text).replaceAll('\0', '').replace(/\s+/g, ' ').trim()).slice(0, max).join('');
export const who = (cfg = {}) => ({actor: cfg.actor ?? 'iyen', receiver: cfg.receiver ?? 'receiver', node: cfg.node ?? hostname().toLowerCase()});

// What each program records, built from the files it already writes. The hooks and workd's own look at the files use the
// same builders, so an event found twice has the same key and body. Message text never goes in: only keys, times and
// fixed titles.
const iso = value => new Date(value).toISOString();
const event = (kind, subject, actor, at, body, nth = 1) => ({key: `${kind}:${subject}:${nth}`, kind, subject, actor, at: iso(at), body});

const SLACK = ['slack', 'slack-dat'], DISCORD_EPOCH = 1420070400000n;
/** `msg:<where>` without the reader, or null when the item is not something a person or a bot wrote to the lead. */
function place(item) {
  if (item.qa) return null;
  if (SLACK.includes(item.source)) return item.channel && item.ts ? `msg:slack:${item.channel}/${item.ts}` : null;
  if (item.source === 'telegram') {
    if (item.kind === 'pendant_call') return `msg:pendant:${item.id.replace(/^pendant-/, '')}`;
    const found = /^telegram-(-?\d+)-(\d+)$/.exec(item.id);
    return found && `msg:telegram:${found[1]}/${found[2]}`;
  }
  if (item.source === 'discord') return item.channel && item.messageId ? `msg:discord:${item.channel}/${item.messageId}` : null;
  if (item.source === 'dui') return item.message ? `msg:dui:${item.id}` : null;
  return item.source === 'kakao' && item.kind !== 'approval_request' ? `msg:kakao:${item.id}` : null;
}
export const messageKey = (item, reader) => {
  const where = place(item);
  return where && `${where}#${reader}`;
};
// A channel guest with owner rights is not the owner: Slack marks the owner's own words with `principal`.
const fromOwner = item => SLACK.includes(item.source) ? item.principal === true : item.owner === true;
const called = item => ['telegram', 'kakao'].includes(item.source) || item.mention === true || item.dm === true ||
  NAME_CALL.test(item.text ?? '') || (item.source === 'discord' && /<@[!&]?\d+>/.test(item.text ?? ''));
function postedAt(item) {
  if (SLACK.includes(item.source)) return Number(item.ts) * 1000;
  if (item.source === 'telegram') return item.sentAt ?? item.receivedAt;
  if (item.source === 'discord' && /^\d+$/.test(item.messageId)) return Number((BigInt(item.messageId) >> 22n) + DISCORD_EPOCH);
  return item.receivedAt;
}
export function received(item, cfg) {
  const {actor, receiver} = who(cfg), subject = messageKey(item, actor);
  if (!subject) return null;
  const owner = fromOwner(item), app = item.source.replace('slack-dat', 'slack');
  // What the owner writes on the board waits its turn in the queue; the messengers go to the lead at once.
  // The lead's time to answer the owner starts when the words reach it. `posted_at` keeps when they were said (IYEN-352).
  const reached = item.receivedAt ?? item.at;
  const reply = owner ? {title: `소유자 글에 답하기 (${app})`, due_at: iso(Date.parse(iso(reached)) + (app === 'dui' ? 30 : 2) * 60_000)} :
    called(item) ? {title: `부른 글에 답하기 (${app})`, due_in: '30 min'} : null;
  return event('message.received', subject, receiver, item.receivedAt ?? item.at, {
    recipient: actor, sender: owner ? 'owner' : `${app}:${item.user ?? item.userKey ?? '?'}`, posted_at: iso(postedAt(item)), ...(reply ? {reply} : {}),
  });
}
const handedAt = item => item.submittedAt ?? item.acceptedAt;
export function handed(item, cfg) {
  const {actor} = who(cfg), subject = messageKey(item, actor), at = handedAt(item);
  return subject && at ? event('message.handed', subject, actor, at, {}) : null;
}
/** Whether a post (what outbound.mjs sent or kept) went to where the item came from. */
function answers(item, post) {
  const to = post.channel ?? post.chat;
  return !post.edit && (!to || String(to) === String(item.channel ?? item.chat));
}
/** A post that also calls a role bot answers only where the owner spoke; elsewhere it is a hand-over. */
const inThread = (item, post) => post.threadTs ? String(post.threadTs) === String(item.threadTs ?? item.ts) : Boolean(item.dm);
/** `asked` on a post or a kept receipt: the role bots it called. */
const answersOwner = (item, post) => answers(item, post) && (!post.asked?.length || inThread(item, post));
/** An answer to the owner closes the message when it goes out, not when the item is finished. Null for any other post. */
export function answered(item, {service, post, at}, cfg) {
  const {actor} = who(cfg), subject = item && messageKey(item, actor);
  if (!subject || !fromOwner(item) || service !== item.source.replace('slack-dat', 'slack') || !answersOwner(item, post)) return null;
  return event('message.closed', subject, actor, at, {outcome: 'replied', ref: cut(sentRef(item, post), 300)});
}
/** `sent` is what outbound.mjs kept for the item; `finish` its finish receipt. */
function closed(item, finish, sent, cfg) {
  const {actor} = who(cfg), subject = messageKey(item, actor), out = sent.filter(r => r.status === 'delivered');
  // The same post `answered` closed the message with, if there was one: two records under one key must agree.
  const reply = out.find(r => fromOwner(item) ? answersOwner(item, r) : !r.asked && answers(item, r)) ?? out.find(r => !r.asked) ?? out[0];
  return event('message.closed', subject, actor, finish.at, reply ? {outcome: 'replied', ref: cut(sentRef(item, reply), 300)} :
    {outcome: 'no_reply', reason: item.source === 'dui' ? 'DUI 답은 보낸 기록이 남지 않음' : finish.settled ? '보고한 곳을 적고 닫음' : '보낸 기록 없이 닫음'});
}
const sentRef = (item, receipt) => receipt.ts ? `slack:${receipt.channel}/${receipt.ts}` : `${item.source}:${receipt.chat ?? receipt.channel ?? item.id}/${receipt.attempt}`;
/** An end that is not `lost` has one key, whoever sees it first. A run that vanished may still get its real end later. */
export const runEnded = (run, actor, at, outcome, detail) =>
  event('run.ended', run, actor, at, {outcome, ...(detail ? {detail: cut(detail, 300)} : {})}, outcome === 'lost' ? 1 : 2);
/**
 * All there is to say about an item once it is closed, in order. The lead's work on it is a run that is written when it is
 * over: `handed` when one of the posts called a role bot, and before the work changes hands or closes. The watch does not
 * count a change that comes before the end as somebody taking over. A finish without an accept or the dispatcher's mark
 * still shows the lead had the item: it is then handed over as it finishes.
 */
export function finished(item, finish, sent, cfg) {
  const got = received(item, cfg);
  if (!got) return [];
  const {actor, node} = who(cfg), at = handedAt(item) ?? finish.at, given = handed({...item, submittedAt: at}, cfg), run = `run:${node}/lead:${got.subject}`, on = sent.some(r => r.status === 'delivered' && r.asked?.length);
  return [got, ...(given ? [given] : []),
    ...(given && got.body.reply ? [event('run.started', run, actor, at, {kind: 'turn', address: `${node}/lead`, ob_id: `ob:reply:${got.subject}`}),
      runEnded(run, actor, finish.at, on ? 'handed' : 'ok')] : []),
    closed(item, finish, sent, cfg)];
}

const EFFECT = {slack: 'slack_post', telegram: 'telegram', discord: 'discord_post', kakao: 'kakao'};
/** The post of one outbound() call. Sending the same text for the same event again is the same effect, tried again. */
export function effect({service, fields, digest, item}, cfg) {
  const {actor} = who(cfg), to = fields.channel ?? fields.chat ?? 'reply', message = item && messageKey(item, actor);
  const subject = `eff:${service}:${to}:${fields.eventId ?? 'none'}:${digest.slice(0, 16)}`;
  return {
    intended: at => event('effect.intended', subject, actor, at, {
      kind: EFFECT[service] ?? service, target: `${service}:${to}${fields.threadTs ? `/${fields.threadTs}` : ''}`,
      ...(message ? {ob_id: `ob:reply:${message}`, ...(fromOwner(item) ? {recipient: 'owner'} : {})} : {}),
    }),
    settled: (attempt, at, result, ref) => event('effect.settled', subject, actor, at, {result, ...(ref ? {ref: cut(ref, 300)} : {})}, attempt),
  };
}
/** Work a mention opens for a role bot, under the key its own bridge uses for the same message. */
export function asked({channel, ts, role}, cfg, at) {
  const message = `msg:slack:${channel}/${ts}#${role}`;
  return event('ob.open', `ob:reply:${message}`, who(cfg).actor, at, {
    kind: 'reply', title: '이연이가 부른 글에 답하기', holder: role, due_in: '1 hour', start_within: '10 min', source_ref: message, from_sender: true,
  }, 'asked');
}

const TICKET = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/;
const ticketOf = lane => TICKET.exec(lane.title ?? '')?.[1] ?? TICKET.exec((lane.key ?? '').toUpperCase())?.[1];
/** What a lane is for: the ticket and the kind of work when known, so a second lane for the same work is seen. */
export const laneOb = lane => {
  const ticket = ticketOf(lane);
  return ticket && lane.task ? `ob:${ticket}/${lane.task}` : `ob:lane/${lane.key}`;
};
/** The run of a lane. Only of an `hc` one: nobody can be asked whether another kind still runs, and guessing raises alarms. */
export function laneRun(lane, cfg) {
  const {runtime, id} = lane.sessionRef ?? {};
  if (runtime !== 'hc' || !id || !lane.openedAt) return null;
  const address = id.includes('/') ? id : `${who(cfg).node}/${id}`;
  return {address, run: `run:${address}:${iso(lane.openedAt)}`};
}
export function laneOpened(lane, ob, cfg) {
  const {actor} = who(cfg), {address, run} = laneRun(lane, cfg), ticket = ticketOf(lane), thread = lane.thread && lane.thread !== 'none' ? cut(lane.thread, 300) : undefined;
  return {
    open: event('ob.open', ob, actor, lane.openedAt, {
      kind: 'deliver', title: cut(lane.title ?? '', 200) || lane.key, holder: actor, due_in: '4 hours',
      ...(ticket ? {ticket} : {}), ...(thread ? {source_ref: thread, report_to: thread} : {}),
    }),
    started: event('run.started', run, actor, lane.openedAt, {kind: 'lane', address, ob_id: ob}),
  };
}
export const laneCancelled = (lane, ob, cfg) => event('ob.cancelled', ob, who(cfg).actor, lane.closedAt,
  {why: cut(lane.cancelled.reason, 300)}, hash(laneRun(lane, cfg).run, 8));
export const laneDone = (lane, ob, epoch, cfg) => event('ob.done', ob, who(cfg).actor, lane.closedAt, {
  evidence: cut(lane.done || `레인 ${lane.key} 닫음`, 300), terminal: '완료 조건을 확인하고 레인을 닫음', ...(epoch ? {epoch} : {}),
}, hash(laneRun(lane, cfg).run, 8));
