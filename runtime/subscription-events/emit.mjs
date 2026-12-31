// Parent-process failures (billing check, missing executable, exit before pi can load its observer).
import { randomUUID } from 'node:crypto';
import { hostname, homedir } from 'node:os';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomic } from '../slack-common.mjs';
import { report, routing } from './report.mjs';
import { kinds, safeEvent } from './events.mjs';
import { accountAlias, agentDirectory } from './accounts.mjs';

export async function emitFailure(errorKind = 'startup', { model, scope, sessionId, env = process.env } = {}) {
  const config = await routing(), home = homedir();
  const selector = model || env.IYEN_SUBSCRIPTION_MODEL;
  const provider = selector?.split('/')[0];
  const runId = /^[a-f0-9-]{36}$/.test(env.IYEN_SUBSCRIPTION_RUN_ID ?? '') ? env.IYEN_SUBSCRIPTION_RUN_ID : randomUUID();
  const dir = join(home, '.local/state/iyen-subscription'), file = join(dir, runId + '.json');
  let prior;
  try { prior = JSON.parse(await readFile(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  // A delayed launcher timeout must not replace the machine observer's successful first response.
  if (errorKind === 'startup' && prior?.runId === runId && prior.responseAt && !prior.errorKind)
    return { runId, skipped: 'response_already_observed' };
  // A provider failure already acknowledged by the final lead inbox must not be announced a second time by its parent.
  if (prior?.runId === runId && prior.errorKind && (prior.receipt?.eventId || prior.failureReceipt?.eventId)) return prior.failureReceipt || prior.receipt;
  const event = safeEvent({ ...prior, runId, sequence: (prior?.sequence ?? 0) + 1, type: 'failure',
    observedAt: prior?.errorKind ? prior.observedAt : new Date().toISOString(), device: hostname(),
    scope: scope || env.IYEN_SUBSCRIPTION_SCOPE || 'startup', sessionId: prior?.sessionId || sessionId,
    specifiedModel: selector, selectedModel: prior?.selectedModel, actualModel: prior?.actualModel,
    account: prior?.account || accountAlias(config, provider, agentDirectory(env, home, [])),
    errorKind: prior?.errorKind || (kinds.has(errorKind) ? errorKind : 'startup'),
    // If it died before any observer record, it may still have executed work. Treat the outcome as uncertain.
    uncertainEffects: prior?.errorKind ? prior.uncertainEffects : true,
  });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await atomic(file, event);
  const receipt = await report(event, config);
  await atomic(file, { ...event, receipt });
  return receipt;
}
export async function main() {
  const [kind, model, scope] = process.argv.slice(2);
  try { console.log(JSON.stringify(await emitFailure(kind, { model, scope }))); }
  catch { console.error('subscription parent failure final delivery unconfirmed'); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
