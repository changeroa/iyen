import {randomUUID} from 'node:crypto';
import {readFile, unlink} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {api, atomic, config, json, locked, secret} from '../../runtime/slack-common.mjs';
import {joinPoint} from '../../runtime/aspects/index.mjs';

const validTs = ts => typeof ts === 'string' && /^\d+\.\d+$/.test(ts);
const eventType = 'dori_policy_review';
// Only explicit pre-delivery rejections permit another send. Timeouts, 5xx and generic errors do not.
const rejected = new Set(['channel_not_found', 'not_in_channel', 'is_archived', 'missing_scope', 'invalid_auth', 'not_authed', 'no_permission', 'msg_too_long']);

// Only fixed, known codes go into logs; Slack response fields can contain arbitrary text.
const diagnosticCodes = new Set([...rejected, 'account_inactive', 'token_revoked', 'invalid_arguments',
  'invalid_metadata', 'ratelimited', 'rate_limited', 'internal_error', 'fatal_error',
  'service_unavailable', 'request_timeout', 'restricted_action']);

function logSlackFailure(method, error) {
  const {httpStatus, slackError} = error ?? {};
  const status = Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599;
  const fields = [method];
  if (status) fields.push(`http_status=${httpStatus}`);
  if (diagnosticCodes.has(slackError)) fields.push(`slack_error=${slackError}`);
  if (fields.length === 1) fields.push('no_usable_response');
  console.error(`policy Slack: ${fields.join(' ')}`);
}

class DeliveryUnknown extends Error {
  constructor(cause) { super('policy_post_unconfirmed', {cause}); }
}

export async function publish({file, result, channel, call, commit, readPosted = async () => ({}), save = atomic, now = Date.now}) {
  return locked(file, async () => {
    let attempt = await json(file, null);
    if (!attempt) {
      if (!result) return;
      if (!/^C[A-Z0-9]+$/.test(channel)) throw new Error('policy_target_unresolved');
      const text = result.text.trim();
      if (!text || [...text].length > 4000 || /^<<<THREAD>>>\s*$/m.test(text)) throw new Error('policy_report_requires_one_message');
      const previous = await readPosted();
      const itemIds = Object.keys(result.gate.posted ?? {}).filter(id => !Object.hasOwn(previous, id));
      if (!itemIds.length) throw new Error('policy_report_has_no_new_item_ids');
      attempt = {id: randomUUID(), channel, text, gate: result.gate, itemIds, createdAt: now(), status: 'retryable'};
    }
    if (attempt.status === 'retryable') {
      attempt.status = 'uncertain';
      await save(file, attempt); // Never send unless the ambiguous outcome can survive this process.
      try {
        const reply = await call('chat.postMessage', {channel: attempt.channel, text: attempt.text,
          unfurl_links: false, unfurl_media: false, metadata: {event_type: eventType, event_payload: {id: attempt.id}}});
        if (reply?.channel === attempt.channel && validTs(reply.ts)) attempt.ts = reply.ts;
        else console.error('policy Slack: chat.postMessage invalid_confirmation');
      } catch (e) {
        logSlackFailure('chat.postMessage', e);
        if (e?.slackRejected === true && rejected.has(e.slackError)) {
          attempt.status = 'retryable';
          await save(file, attempt);
          throw new Error('policy_slack_rejected');
        }
        throw new DeliveryUnknown(e);
      }
    } else if (attempt.status === 'uncertain' && !attempt.ts) {
      // Only a positive match is evidence. Absence can be caused by lag, permissions or retention.
      const cursors = new Set();
      let cursor;
      let latest = String(now() / 1000);
      const oldest = String((attempt.createdAt - 300_000) / 1000);
      for (let page = 0; page < 20; page++) {
        let history;
        try {
          history = await call('conversations.history', {channel: attempt.channel, cursor, limit: 15,
            oldest, latest, include_all_metadata: true});
        } catch (error) {
          logSlackFailure('conversations.history', error);
          throw new DeliveryUnknown(error);
        }
        if (!Array.isArray(history?.messages)) {
          console.error('policy Slack: conversations.history invalid_response');
          throw new DeliveryUnknown();
        }
        const match = history.messages.find(m => m?.metadata?.event_type === eventType &&
          m.metadata.event_payload?.id === attempt.id && validTs(m.ts));
        if (match) { attempt.ts = match.ts; break; }
        cursor = history.response_metadata?.next_cursor;
        if (cursor) {
          if (cursors.has(cursor)) break;
          cursors.add(cursor);
        } else {
          // Slack returns newest first and excludes the time bounds by default.
          const boundary = history.messages.at(-1)?.ts;
          if (!history.has_more || !validTs(boundary) || Number(boundary) >= Number(latest) ||
              Number(boundary) <= Number(oldest)) break;
          latest = boundary;
          cursors.clear();
        }
      }
    }
    if (!validTs(attempt.ts)) throw new DeliveryUnknown();
    const needsConfirmation = attempt.status !== 'confirmed';
    attempt.status = 'confirmed';
    try {
      await save(file, attempt);
    } catch (error) {
      // On restart, the durable attempt may still have no ts.
      if (needsConfirmation) throw new DeliveryUnknown(error);
      throw error;
    }
    await commit(attempt);
    await unlink(file);
    return attempt.ts;
  });
}

async function main() {
  const [file, state, last, job, log, target, report, pending] = process.argv.slice(2);
  let token;
  try {
    const cfg = await config();
    if (typeof cfg.userSecret !== 'string' || !cfg.userSecret.trim()) throw new Error('secret_unavailable');
    token = await secret(cfg, cfg.userSecret);
  } catch {
    console.error('JOB_FAILED: secret_unavailable');
    process.exitCode = 3;
    return;
  }
  const send = joinPoint('slack.send', channel => channel);
  const ts = await publish({
    file, channel: send(target),
    result: report ? {text: await readFile(report, 'utf8'), gate: JSON.parse(await readFile(pending, 'utf8'))} : null,
    call: (method, params) => api(token, method, params),
    readPosted: async () => (await json(state, {})).posted ?? {},
    commit: async attempt => {
      const posted = {...attempt.gate.posted};
      for (const id of attempt.itemIds) {
        posted[id] = {at: new Date(attempt.createdAt).toISOString(), ts: attempt.ts};
      }
      await atomic(state, {...attempt.gate, posted});
      await atomic(last, {job, at: new Date().toISOString(), status: 'ok', detail: `to ${attempt.channel}`, ts: [attempt.ts], log});
    },
  });
  if (ts) console.log(ts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('JOB_FAILED: policy Slack publication not confirmed or not persisted');
    process.exitCode = error instanceof DeliveryUnknown ? 2 : 1;
  });
}
