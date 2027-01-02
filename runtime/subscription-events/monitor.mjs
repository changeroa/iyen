// Shared pi observer for role bots, workers, lanes and cron. It never stores raw provider data or error text.
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { atomic } from '../slack-common.mjs';
import { failureKind, safeEvent } from './events.mjs';
import { report, routing } from './report.mjs';
import { accountAlias, agentDirectory } from './accounts.mjs';
import { missingAuth, resetTime } from './provider-status.mjs';

const canonical = (model) => model?.replace(/^anthropic-subscription\//, 'claude-sdk/');
// A provider may answer a short name with its dated full name (claude-haiku-4-5-20251001): the same model.
const sameModel = (specified, other) => canonical(other) === canonical(specified) || canonical(other)?.replace(/-\d{8}$/, '') === canonical(specified);
const modelOf = (ctx) => ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
const content = (message) => message.content?.some((part) => part.type === 'toolCall' || part.text?.length || part.thinking?.length);
export function wireModel(data) {
  // event.model is the requested model, not proof of the model the server used.
  const value = data?.response?.model ?? data?.message?.model;
  return typeof value === 'string' && /^[\w.-]{1,120}$/.test(value) ? value : undefined;
}

export function observe(pi, {
  env = process.env, home = homedir(), device = hostname(), now = Date.now,
  deliver = report, route = routing, persist = atomic, argv = process.argv.slice(2),
} = {}) {
  const loginDirectory = agentDirectory(env, home, argv);
  const account = provider => accountAlias(config, provider, loginDirectory);
  const runId = env.IYEN_SUBSCRIPTION_RUN_ID || randomUUID();
  const file = join(home, '.local/state/iyen-subscription', runId + '.json');
  let sequence = 0, config, state, timer, queue = Promise.resolve(), started = false, response = false, failed = false, recovering = env.IYEN_SUBSCRIPTION_RESUMING === '1';
  let failureReceipt;
  const tools = new Set(), uncertain = new Set();
  const pending = new Set();
  function publish(type, fields = {}) {
    const at = new Date(now()).toISOString();
    state = safeEvent({ ...state, runId, sequence: ++sequence, type, observedAt: at, device,
      scope: env.IYEN_SUBSCRIPTION_SCOPE || (env.ROLE_SESSION ? 'worker' : env.ROLE ? 'role' : 'lane'),
      uncertainEffects: tools.size > 0 || uncertain.size > 0, ...fields });
    const event = state;
    queue = queue.then(async () => {
      await mkdir(join(home, '.local/state/iyen-subscription'), { recursive: true, mode: 0o700 });
      await persist(file, event);
    });
    // Network deliveries do not serialize: a stalled normal status must not hold an error behind it.
    const task = queue.then(async () => {
      let receipt;
      try {
        receipt = { receipt: await deliver(event, config) };
        if (event.type === 'failure') failureReceipt = receipt.receipt;
      }
      catch {
        receipt = { delivery: 'unconfirmed' };
        console.error('subscription event final delivery unconfirmed');
      }
      queue = queue.then(async () => { if (event.sequence === sequence) await persist(file, { ...event, ...receipt, ...(failureReceipt ? { failureReceipt } : {}) }); });
      await queue;
    });
    pending.add(task);
    void task.finally(() => pending.delete(task)).catch(() => {});
    return task;
  }
  function failure(kind, fields = {}) {
    if (failed && state?.errorKind === kind && !(fields.resetAt && fields.resetAt !== state.resetAt)) return queue;
    failed = true; failureReceipt = undefined;
    clearTimeout(timer); timer = undefined;
    return publish('failure', { errorKind: kind, resumedAt: null, resumeReason: null, resume: tools.size || uncertain.size ? '확인 필요' : '미재개', ...fields });
  }
  function firstResponse(message) {
    if (message.role !== 'assistant' || !content(message) || message.stopReason === 'error' || message.stopReason === 'aborted') return;
    if (response && !recovering) return;
    response = true; clearTimeout(timer); timer = undefined;
    const at = new Date(now()).toISOString();
    const mismatch = state?.errorKind === 'model_mismatch';
    const resumed = recovering && !mismatch;
    recovering = false; failed = mismatch;
    return publish(mismatch ? 'failure' : resumed ? 'resumed' : 'response', { responseAt: at, errorKind: mismatch ? 'model_mismatch' : null,
      ...(mismatch ? { resumedAt: null, resume: '미재개' } : resumed ? { resumedAt: at, resume: '재개', resumeReason: null, resetAt: null } : {}) });
  }
  pi.on('session_start', async (_event, ctx) => {
    config = await route();
    started = true; response = false;
    const selectedModel = modelOf(ctx);
    await publish(recovering ? 'resuming' : 'started', { sessionId: ctx.sessionManager.getSessionId(), account: account(ctx.model?.provider),
      specifiedModel: canonical(env.IYEN_SUBSCRIPTION_MODEL) || selectedModel, selectedModel, ...(recovering ? { resume: '재개 중' } : {}) });
    if (!sameModel(state.specifiedModel, selectedModel)) await failure('model_mismatch');
    if (await missingAuth(ctx)) await failure('auth');
  });
  pi.on('before_agent_start', () => {
    // A new request is a new failure episode, even when the previous request failed identically.
    failed = false;
    state = { ...state, resetAt: null };
    // Waiting at an empty editor is not a startup timeout. The clock starts with the first requested model response.
    if (!started || response || timer) return;
    const configured = Number(env.IYEN_SUBSCRIPTION_STARTUP_MS ?? 180_000);
    const wait = Number.isFinite(configured) && configured >= 0 ? configured : 180_000;
    timer = setTimeout(() => { void failure('startup'); }, wait);
    timer.unref?.();
  });
  pi.on('provider_stream_event', async (event) => {
    const wire = wireModel(event.data);
    if (!wire) return;
    const actualModel = `${event.provider}/${wire}`;
    if (state?.actualModel === actualModel) return;
    const fields = { actualModel, actualModelSource: 'provider_stream_event' };
    if (!sameModel(state.specifiedModel, actualModel)) {
      state = { ...state, ...fields };
      if (state.errorKind !== 'model_mismatch') await failure('model_mismatch');
    } else await publish(state.type, fields);
  });
  pi.on('after_provider_response', async (event) => {
    if ([401, 403].includes(event.status)) await failure('auth');
    else if (event.status === 429) {
      const raw = event.headers?.['retry-after'];
      const reset = /^\d+(?:\.\d+)?$/.test(raw ?? '') ? now() + Number(raw) * 1000 : Date.parse(raw);
      await failure('text_quota', { resetAt: Number.isFinite(reset) && Math.abs(reset) <= 8.64e15 ? new Date(reset).toISOString() : null });
    }
  });
  pi.on('message_update', ({ message }) => firstResponse(message));
  pi.on('message_end', ({ message }) => {
    if (message.role !== 'assistant') return;
    if (message.stopReason !== 'error') return firstResponse(message);
    const kind = failureKind(message.errorMessage ?? '');
    return failure(kind, { resetAt: /_quota$/.test(kind) ? resetTime(message.errorMessage, now()) ?? state?.resetAt : null });
  });
  pi.on('tool_execution_start', ({ toolCallId }) => { tools.add(toolCallId); });
  pi.on('tool_execution_end', async ({ toolCallId, toolName, isError, result }) => {
    tools.delete(toolCallId);
    if (isError || result?.isError) uncertain.add(toolCallId);
    if (!(isError || result?.isError) || !/image|audiogen/i.test(toolName ?? '')) return;
    const text = result?.content?.filter((part) => part.type === 'text').map((part) => part.text).join('\n') ?? '';
    if (failureKind(text) !== 'image_quota') return;
    // A failed image tool is not a failed text-model request, nor proof that it shares the text subscription account.
    const image = safeEvent({ ...state, runId: randomUUID(), sequence: 1, type: 'failure', observedAt: new Date(now()).toISOString(),
      scope: `${state.scope}:image`, errorKind: 'image_quota', account: undefined, specifiedModel: undefined,
      selectedModel: undefined, actualModel: undefined, actualModelSource: undefined, responseAt: null, resumedAt: null,
      resetAt: resetTime(text, now()), resume: '미재개', uncertainEffects: false });
    const task = (async () => {
      await persist(join(home, '.local/state/iyen-subscription', image.runId + '.json'), image);
      try { await deliver(image, config); } catch { console.error('subscription image failure final delivery unconfirmed'); }
    })();
    pending.add(task);
    try { await task; } finally { pending.delete(task); }
  });
  pi.on('session_shutdown', async () => { clearTimeout(timer); if (started) await publish('finished'); await Promise.all([...pending]); await queue; });
  pi.registerCommand('subscription-resume', {
    description: 'Resume the saved conversation on an explicitly selected subscription model; reconcile uncertain effects first.',
    handler: async (args, ctx) => {
      const [selector, checked, ...extra] = args.trim().split(/\s+/);
      const [provider, ...parts] = (selector ?? '').split('/');
      const id = parts.join('/');
      if (!failed || !['claude-sdk', 'openai-codex'].includes(provider) || !id || extra.length || checked && checked !== '--effects-checked')
        throw new Error('use subscription-resume claude-sdk/MODEL|openai-codex/MODEL [--effects-checked] after a failure');
      if (!ctx.isIdle()) throw new Error('wait for the current run to settle before resuming');
      if ((tools.size || uncertain.size) && checked !== '--effects-checked') throw new Error('reconcile uncertain external effects before resuming');
      // Open a new episode before trying model selection, including an unavailable-model attempt.
      failed = false; failureReceipt = undefined;
      const model = ctx.modelRegistry.find(provider, id);
      let selected = false;
      try { selected = !!model && await pi.setModel(model); } catch { /* Do not expose auth resolver errors. */ }
      if (!selected) {
        await failure(state.errorKind ?? 'startup', { resume: '미재개', resumeReason: 'allowed_model_unavailable' });
        throw new Error('allowed subscription model unavailable; no fallback started');
      }
      if (checked === '--effects-checked') { tools.clear(); uncertain.clear(); }
      recovering = true; response = false;
      state = { ...state, specifiedModel: selector, selectedModel: selector, actualModel: undefined, actualModelSource: undefined,
        account: account(provider) };
      await publish('resuming', { resume: '재개 중', errorKind: null, resumeReason: null, resetAt: null });
      pi.sendUserMessage('기존 지시·대화·산출물과 진행 위치를 유지하여 이어가세요. 이미 끝난 외부 효과는 반복하지 말고, 실행 결과가 불분명하면 먼저 실제 상태를 확인하세요.');
    },
  });
  return { runId, flush: async () => { await Promise.all([...pending]); await queue; }, getState: () => state };
}
export default observe;
