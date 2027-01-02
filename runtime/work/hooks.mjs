// The calls the existing programs make. Each is a no-op unless recording is on, and none of them throws, prints, refuses or
// changes what the program does. What a later stage would refuse is only written to ~/.work/refusals.jsonl.
import {appendFileSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {roleOf} from '../aspects/personal.mjs';
import {SHADOW_COPY} from '../lead-mode.mjs';
import {ROLES} from '../roles.mjs';
import {promiseIn} from '../work-ledger/outcome.mjs';
import {call, keep, recording, workConfig, workDir} from './client.mjs';
import {answered, asked, effect, finished, handed, received} from './events.mjs';
import {withAccept} from './scan.mjs';

// workd answers in a few milliseconds. When it did not once, the next records go to files at once for a while.
const HOOK_MS = 100, REST_MS = 30_000;
const resting = new Map();
const now = () => new Date().toISOString();
const line = (file, record) => appendFileSync(join(workDir(), file), JSON.stringify({at: now(), ...record}) + '\n', {mode: 0o600});

async function safely(record) {
  try { if (recording()) await record(workConfig()); }
  catch (error) { try { line('workd-alerts.jsonl', {code: 'HOOK_FAILED', detail: error.message}); } catch {} }
}
async function send(events) {
  const dir = workDir();
  if (!events.length) return;
  if (!(resting.get(dir) > Date.now())) {
    try {
      const answer = await call({op: 'write', events}, {dir, timeout: HOOK_MS});
      if (answer.refused) throw new TypeError(answer.refused);
      if (!answer.error) return;
    } catch (error) {
      if (error instanceof TypeError) throw error;
      if (error.message === 'workd_timeout') resting.set(dir, Date.now() + REST_MS);
    }
  }
  keep({events}, dir);
}
const live = inbox => !existsSync(join(inbox, SHADOW_COPY));

/** Right after the message is saved in the inbox. Not awaited: the saved file is the source, and workd reads it again. */
export const noteReceived = (item, inbox) => safely(cfg => {
  const event = live(inbox) && received(item, cfg);
  return event && send([event]);
});
/** Once the lead's session holds the items. */
export const noteHanded = (items, inbox) => safely(cfg => live(inbox) && send(items.filter(item => item.status === 'submitted').map(item => handed(item, cfg)).filter(Boolean)));
/** After the accept receipt: the lead has the item, whether or not the dispatcher ever saw it in the session. */
export const noteAccepted = (item, at, inbox) => safely(cfg => {
  const got = live(inbox) && received(item, cfg);
  return got && send([{...got, backfill: true}, handed({...item, acceptedAt: at}, cfg)]);
});
/** After the finish receipt. The whole item goes along, in case the machine started recording after it came. */
export const noteClosed = (item, finish, sentFor, inbox) => safely(cfg => {
  if (!live(inbox) || !received(item, cfg)) return;
  const taken = withAccept(inbox, item), sent = sentFor(), events = finished(taken, finish, sent, cfg);
  // With no earlier mark of the hand-over, the finish is its first record and this hook's own.
  const repeated = ['message.received', ...(taken.submittedAt || taken.acceptedAt ? ['message.handed'] : [])];
  if (sent.some(r => promiseIn(r.text))) line('refusals.jsonl', {code: 'PROMISE_UNREGISTERED', subject: events.at(-1).subject});
  return send(events.map(e => repeated.includes(e.kind) ? {...e, backfill: true} : e));
});

/** The role bots a Slack post calls. They take over what it asks for. */
function rolesIn(text) {
  try { return [...new Set([...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map(([, id]) => /^@bot-(.+)$/.exec(roleOf(id, 'slack') ?? '')?.[1]))].filter(role => ROLES.includes(role)); }
  catch { return []; }
}
/** Around one post: `intended` when it starts, then how it ended. An error that is not a clear refusal leaves that unknown. */
export function noteSend({service, fields, digest, item, text, earlier = () => []}, attempt) {
  const about = cfg => effect({service, fields, digest, item}, cfg);
  const roles = service === 'slack' && !fields.edit && recording() ? rolesIn(text) : [];
  return {
    roles,
    intended: () => safely(cfg => send([about(cfg).intended(now())])),
    sent: result => safely(cfg => {
      const at = now(), ref = result.ts ? `slack:${result.channel}/${result.ts}` : `${service}:${attempt}`;
      // Only the first answer closes: a second record under the same key would disagree with it.
      const first = item && !earlier().some(r => r.attempt !== attempt && r.status === 'delivered' && answered(item, {service, post: r, at}, cfg));
      const answer = first && answered(item, {service, post: {attempt, ...fields, ...result, asked: roles}, at}, cfg);
      return send([
        about(cfg).settled(attempt, at, 'confirmed', ref),
        ...(result.ts ? roles.map(role => asked({channel: result.channel, ts: result.ts, role}, cfg, at)) : []),
        ...(answer ? [answer] : []),
      ]);
    }),
    failed: error => safely(cfg => error?.slackRejected ? send([about(cfg).settled(attempt, now(), 'failed')]) : undefined),
  };
}
