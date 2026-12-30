// What each program records, built from the files it already writes. The hooks and workd's catch-up pass use the same
// builders, so an event found twice has the same key and body. Message text never goes in: only keys, times and fixed titles.
import {createHash} from 'node:crypto';
import {hostname} from 'node:os';

export const hash = (value, length = 16) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, length);
const iso = value => new Date(value).toISOString();
export const cut = (text, max) => Array.from(String(text).replaceAll('\0', '').replace(/\s+/g, ' ').trim()).slice(0, max).join('');
const event = (kind, subject, actor, at, body, nth = 1) => ({key: `${kind}:${subject}:${nth}`, kind, subject, actor, at: iso(at), body});
export const who = (cfg = {}) => ({actor: cfg.actor ?? 'iyen', receiver: cfg.receiver ?? 'receiver', node: cfg.node ?? hostname().toLowerCase()});

const SLACK = ['slack', 'slack-dat'];
const NAME_CALL = /(^|[^\p{L}\p{N}_])(?:이연이야|이연이|이연아|이연님|이연|iyeon)(?=$|[^\p{L}\p{N}_])/iu;
const DISCORD_EPOCH = 1420070400000n;

/** `msg:<where>` without the reader, or null when the item is not something a person or a bot wrote to the lead. */
function place(item) {
  if (item.qa) return null;
  if (SLACK.includes(item.source)) return item.channel && item.ts ? `msg:slack:${item.channel}/${item.ts}` : null;
  if (item.source === 'telegram') {
    const found = /^telegram-(-?\d+)-(\d+)$/.exec(item.id);
    return found && `msg:telegram:${found[1]}/${found[2]}`;
  }
  if (item.source === 'discord') return item.channel && item.messageId ? `msg:discord:${item.channel}/${item.messageId}` : null;
  return item.source === 'kakao' && item.kind !== 'approval_request' ? `msg:kakao:${item.id}` : null;
}
export const messageKey = (item, reader) => {
  const where = place(item);
  return where && `${where}#${reader}`;
};
// A channel guest with owner rights is not the owner: Slack marks the owner's own words with `principal`.
const fromOwner = item => SLACK.includes(item.source) ? item.principal === true : item.owner === true;
const called = item => item.source === 'telegram' || item.source === 'kakao' || item.mention === true || item.dm === true ||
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
  const reply = owner ? {title: `회장님 글에 답하기 (${app})`, due_in: '2 min'} : called(item) ? {title: `부른 글에 답하기 (${app})`, due_in: '30 min'} : null;
  return event('message.received', subject, receiver, item.receivedAt ?? item.at, {
    recipient: actor, sender: owner ? 'owner' : `${app}:${item.user ?? item.userKey ?? '?'}`, posted_at: iso(postedAt(item)), ...(reply ? {reply} : {}),
  });
}
export function handed(item, cfg) {
  const {actor} = who(cfg), subject = messageKey(item, actor), at = item.submittedAt ?? item.acceptedAt;
  return subject && at ? event('message.handed', subject, actor, at, {}) : null;
}
/** `sent` is what outbound.mjs kept for the item; `finish` its finish receipt, with `result` when the caller gave one. */
export function closed(item, finish, sent, cfg) {
  const {actor} = who(cfg), subject = messageKey(item, actor);
  if (!subject) return null;
  const {replied, noReply, carry, to, due} = finish.result ?? {}, delivered = sent.find(r => r.status === 'delivered');
  const ref = replied ?? (delivered && !noReply ? sentRef(item, delivered) : undefined);
  const next = carry && due ? [{kind: 'followup', title: cut(carry, 200), holder: to ?? actor, due_at: due}] : [];
  const body = ref ? {outcome: 'replied', ref: cut(ref, 300)} :
    next.length && !noReply ? {outcome: 'carried'} :
    {outcome: 'no_reply', reason: noReply ? cut(noReply, 200) : finish.settled ? '보고한 곳을 적고 닫음' : '보낸 기록 없이 닫음'};
  return event('message.closed', subject, actor, finish.at, {...body, ...(next.length ? {carry: next} : {})});
}
function sentRef(item, receipt) {
  if (receipt.ts) return `slack:${receipt.channel}/${receipt.ts}`;
  return `${item.source}:${receipt.chat ?? receipt.channel ?? item.id}/${receipt.attempt}`;
}

const EFFECT = {slack: 'slack_post', telegram: 'telegram', discord: 'discord_post', kakao: 'kakao'};
/** The post of one outbound() call. Sending the same text for the same event again is the same effect, tried again. */
export function effect({service, fields, digest, item}, cfg) {
  const {actor} = who(cfg), to = fields.channel ?? fields.chat ?? 'reply', message = item && messageKey(item, actor);
  const subject = `eff:${service}:${to}:${fields.eventId ?? 'none'}:${digest.slice(0, 16)}`;
  return {
    subject,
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
/** The fields of a lane record that workd needs. The brief and its path stay out. */
export const laneFields = ({key, title, task, thread, done, openedAt, closedAt, sessionRef, pane}) => ({key, title, task, thread, done, openedAt, closedAt, sessionRef, pane});
export function laneRun(lane, cfg) {
  const id = lane.sessionRef?.id ?? lane.pane;
  if (!id || !lane.openedAt) return null;
  const {node} = who(cfg), address = id.includes('/') ? id : `${node}/${id}`;
  return {address, run: `run:${address}:${iso(lane.openedAt)}`};
}
export const LANE_DUE = '4 hours';
export function laneOpened(lane, ob, cfg) {
  const {actor} = who(cfg), {address, run} = laneRun(lane, cfg), ticket = ticketOf(lane), thread = lane.thread && lane.thread !== 'none' ? cut(lane.thread, 300) : undefined;
  return {
    open: event('ob.open', ob, actor, lane.openedAt, {
      kind: 'deliver', title: cut(lane.title, 200) || lane.key, holder: actor, due_in: LANE_DUE,
      ...(ticket ? {ticket} : {}), ...(thread ? {source_ref: thread, report_to: thread} : {}),
    }),
    // Only hc can be asked whether a terminal still runs. Elsewhere the lane record is the only sign.
    started: event('run.started', run, actor, lane.openedAt, {kind: 'lane', address, ob_id: ob, ...(lane.sessionRef?.runtime === 'hc' ? {} : {max_silence: '30 days'})}),
  };
}
export const laneDone = (lane, ob, epoch, cfg) => event('ob.done', ob, who(cfg).actor, lane.closedAt, {
  evidence: cut(lane.done || `레인 ${lane.key} 닫음`, 300), terminal: '완료 조건을 확인하고 레인을 닫음', ...(epoch ? {epoch} : {}),
}, hash(laneRun(lane, cfg).run, 8));
/** A run that vanished may still get its real end later, so `lost` has a number of its own. */
export const runEnded = (run, actor, at, outcome, detail) =>
  event('run.ended', run, actor, at, {outcome, ...(detail ? {detail: cut(detail, 300)} : {})}, outcome === 'lost' ? 1 : 2);

const TURN = {replied: 'ok', silent: 'ok', ok: 'ok', failed: 'failed', capped: 'capped', timeout: 'timeout', killed: 'killed'};
/** One line of a role bridge's turns.jsonl. */
export function turnRun(turn, cfg) {
  if (!turn?.role || !Number.isFinite(turn.startedAt)) return null;
  const {node} = who(cfg), run = `run:${node}/${turn.role}:${iso(turn.startedAt)}`, channel = String(turn.key ?? '').split('/')[0];
  const message = channel && /^\d+\.\d+$/.test(turn.mention ?? '') ? `msg:slack:${channel}/${turn.mention}#${turn.role}` : null;
  return {
    run,
    started: event('run.started', run, turn.role, turn.startedAt, {kind: 'turn', address: `${node}/${turn.role}`, ...(message ? {ob_id: `ob:reply:${message}`} : {})}),
    ended: Number.isFinite(turn.endedAt) ? runEnded(run, turn.role, turn.endedAt, TURN[turn.outcome] ?? 'failed') : null,
  };
}
