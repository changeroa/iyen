import { execFile } from 'node:child_process';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';

const exec = promisify(execFile);
const provider = 'anthropic-subscription';
const version = '2.1.337';
const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const modelId = 'sonnet';
const config = join(homedir(), '.config', 'iyen', 'claude-subscription');
const errors = {
  gate: 'Confirm the active plan and turn off extra usage before enabling the local Claude subscription gate.',
  version: `Install Claude Code ${version} in the Iyen subscription directory.`,
  login: 'Sign in to an active Claude subscription on this device with claude auth login.',
  expired: 'Claude subscription login expired. Sign in again on this device.',
  quota: 'Claude subscription allowance exhausted or extra usage requested. Check Claude Usage before trying again.',
  input: 'This Claude subscription adapter accepts text only, with no Pi tools enabled.',
  failed: 'Claude subscription request stopped. Check local Claude status and Usage before trying again.',
};

function classify(text) {
  if (/extra usage|extra credits|usage limit|hit your limit|rate limit|out of credits|quota exceeded/i.test(text)) return errors.quota;
  if (/expired|token_expired/i.test(text)) return errors.expired;
  if (/not logged in|please (?:run \/login|log in)|authentication|unauthorized/i.test(text)) return errors.login;
  return undefined;
}

async function call(claude, args, { env, cwd, signal, timeout, input = '' }) {
  const pending = exec(claude, args, { env, cwd, signal, timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 });
  pending.child.stdin.on('error', () => {});
  pending.child.stdin.end(input);
  return pending;
}

async function request(messages, signal) {
  // The local control plane, not a remote task payload, enables subscription use.
  try {
    const gate = await lstat(join(config, 'extra-usage-off'));
    const age = Date.now() - gate.mtimeMs;
    if (!gate.isFile() || gate.uid !== process.getuid() || (gate.mode & 0o777) !== 0o600 ||
        age < 0 || age > 24 * 60 * 60 * 1000) throw new Error();
  } catch { throw new Error(errors.gate); }
  const input = renderConversation(messages);
  // Managed settings can override routing and enable hooks even in restricted mode.
  const managedDir = process.platform === 'linux' ? '/etc/claude-code' :
    process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : null;
  if (!managedDir || !await absent(managedDir)) throw new Error(errors.failed);
  const cwd = await mkdtemp(join(tmpdir(), 'iyen-claude-'));
  const claude = join(config, 'node_modules', '.bin', 'claude');
  // Do not inherit API keys, token overrides, endpoint routing, proxy or project configuration.
  const env = { HOME: homedir(), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', CLAUDE_CONFIG_DIR: join(config, 'login'),
    CLAUDE_CODE_MAX_RETRIES: '0', CLAUDE_CODE_DISABLE_REFUSAL_RETRY: '1',
    CLAUDE_CODE_MAX_TURNS: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  const run = (args, timeout, input) => call(claude, args, { env, cwd, signal, timeout, input });
  const isolate = ['--restricted', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands',
    '--settings', '{"disableAllHooks":true}'];
  try {
    try {
      const { stdout } = await run(['--version'], 4000);
      if (stdout.trim() !== `${version} (Claude Code)`) throw new Error();
    } catch { throw new Error(errors.version); }
    let status;
    try {
      const { stdout } = await run([...isolate, 'auth', 'status', '--json'], 6000);
      status = JSON.parse(stdout);
    } catch { throw new Error(errors.login); }
    if (status.loggedIn !== true || status.authMethod !== 'claude.ai' || status.apiProvider !== 'firstParty' ||
      status.apiKeySource || !['pro', 'max', 'team', 'enterprise'].includes(status.subscriptionType)) {
      throw new Error(errors.login);
    }
    if (status.loginExpiresAt != null && !(Date.parse(status.loginExpiresAt) > Date.now() + 60_000)) {
      throw new Error(errors.expired);
    }
    let reply;
    try {
      const { stdout, stderr } = await run([...isolate, '--print', '--output-format', 'json', '--no-session-persistence',
        '--tools', '', '--model', modelId, '--system-prompt', getCurrentSystemPrompt(messages) || 'Respond to the conversation.'],
      76000, input);
      const warning = classify(stderr);
      if (warning) throw new Error(warning);
      reply = JSON.parse(stdout);
    } catch (error) {
      throw new Error(classify(`${error.stderr ?? ''}\n${error.stdout ?? ''}`) ??
        (Object.values(errors).includes(error.message) ? error.message : errors.failed));
    }
    if (reply?.type !== 'result' || reply.subtype !== 'success' || reply.is_error !== false ||
        typeof reply.result !== 'string' || !reply.result.trim()) {
      throw new Error(classify(JSON.stringify(reply)) ?? errors.failed);
    }
    return reply;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function absent(path) {
  try { await lstat(path); return false; }
  catch (error) { return error.code === 'ENOENT'; }
}

function renderConversation(messages) {
  return JSON.stringify(messages.filter((message) => message.role !== 'system').map(({ role, content }) => {
    if (role !== 'user' && role !== 'assistant') throw new Error(errors.input);
    if (typeof content === 'string') return { role, content };
    if (content.some(({ type }) => type !== 'text' && type !== 'thinking')) throw new Error(errors.input);
    return { role, content: content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n') };
  }));
}

export default function extension(pi) {
  pi.registerProvider(provider, {
    baseUrl: 'https://invalid.invalid', apiKey: 'local-claude-login', api: 'iyen-claude-subscription',
    models: [{ id: modelId, name: 'Claude Sonnet (subscription)', input: ['text'], reasoning: false,
      contextWindow: 200000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, { messages }, options) {
      const stream = createAssistantMessageEventStream();
      const output = { role: 'assistant', api: model.api, provider, model: model.id, timestamp: Date.now(),
        content: [], stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      void (async () => {
        try {
          if (getCurrentTools(messages).length) throw new Error(errors.input);
          const reply = await request(messages, options?.signal);
          if (typeof reply.session_id === 'string' && sessionId.test(reply.session_id) && !process.stderr.isTTY) {
            process.stderr.write(`IYEN_CLAUDE_SESSION ${version} ${reply.session_id}\n`);
          }
          output.content = [{ type: 'text', text: reply.result }];
          const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = reply.usage ?? {};
          const counts = [input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens]
            .map((count) => Number.isSafeInteger(count) && count >= 0 ? count : 0);
          [output.usage.input, output.usage.output, output.usage.cacheRead, output.usage.cacheWrite] = counts;
          output.usage.totalTokens = counts.reduce((sum, count) => sum + count, 0);
          stream.push({ type: 'done', reason: 'stop', message: output });
        } catch (error) {
          output.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
          output.errorMessage = Object.values(errors).includes(error.message) ? error.message : errors.failed;
          stream.push({ type: 'error', reason: output.stopReason, error: output });
        } finally { stream.end(); }
      })();
      return stream;
    },
  });
}
