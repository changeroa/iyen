// The calls the existing programs make. Each is a no-op unless recording is on, and none of them throws, refuses or changes
// what the program does. What a later stage would refuse is only written to ~/.work/refusals.jsonl.
import {appendFileSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {SHADOW_COPY} from '../lead-mode.mjs';
import {post, recording, workConfig, workDir} from './client.mjs';
import {asked, closed, effect, handed, laneFields, received} from './events.mjs';

const PROMISE = /까지|할게요|하겠습니다|되면|\d+\s*분/;
const now = () => new Date().toISOString();
async function safely(record) {
  try { if (recording()) return await record(workConfig()); } catch (error) { console.error('work_record_failed ' + error.message); }
}
const live = inbox => !existsSync(join(inbox, SHADOW_COPY));
const send = events => events.some(Boolean) ? post({events: events.filter(Boolean)}) : undefined;
const wouldRefuse = record => appendFileSync(join(workDir(), 'refusals.jsonl'), JSON.stringify({at: now(), ...record}) + '\n', {mode: 0o600});

/** Right after the message is saved in the inbox. Not awaited: the saved file is the source, and workd reads it again. */
export const noteReceived = (item, inbox) => safely(cfg => live(inbox) && send([received(item, cfg)]));
/** Once the lead's session holds the items. */
export const noteHanded = (items, inbox) => safely(cfg => live(inbox) && send(items.filter(item => item.status === 'submitted').map(item => handed(item, cfg))));
/** After the finish receipt. The message goes along, in case the machine started recording after it came. */
export const noteClosed = (item, finish, sent, inbox) => safely(async cfg => {
  const event = live(inbox) && closed(item, finish, sent(), cfg);
  if (!event) return;
  const {carry, due, noPromise, replied, noReply} = finish.result ?? {}, codes = [];
  if (!replied && !noReply && !carry) codes.push('OUTCOME_REQUIRED');
  const promise = !carry && !noPromise && sent().map(r => PROMISE.exec(r.text ?? '')?.[0]).find(Boolean);
  if (promise) codes.push('PROMISE_UNREGISTERED');
  if (carry && !due) codes.push('DUE_REQUIRED');
  if (codes.length) wouldRefuse({codes, subject: event.subject, ...(promise ? {word: promise} : {})});
  await send([received(item, cfg), handed(item, cfg), event]);
});

/** Around one post: `intended` before it, then `settled`. An error that is not a clear refusal leaves the result unknown. */
export function noteSend({service, fields, digest, item, text = '', ask = [], fyi = []}, attempt) {
  const about = cfg => effect({service, fields, digest, item}, cfg);
  return {
    intended: () => safely(cfg => send([about(cfg).intended(now())])),
    sent: result => safely(cfg => {
      const ref = result.ts ? `slack:${result.channel}/${result.ts}` : `${service}:${attempt}`;
      const roles = service === 'slack' && result.ts && !fields.edit ?
        new Set([...ask, ...Object.entries(cfg.roles ?? {}).filter(([id]) => text.includes(`<@${id}>`)).map(([, role]) => role)].filter(role => !fyi.includes(role))) : [];
      return send([about(cfg).settled(attempt, now(), 'confirmed', ref), ...[...roles].map(role => asked({channel: result.channel, ts: result.ts, role}, cfg, now()))]);
    }),
    failed: error => safely(cfg => error?.slackRejected ? send([about(cfg).settled(attempt, now(), 'failed')]) : undefined),
  };
}
/** When a lane's session exists. workd names the work, opens it and claims it. */
export const noteLane = lane => safely(() => post({lane: laneFields(lane)}));
