// Public aliases keyed by the actual pi login store, never by provider alone. No credential file is read.
import { homedir } from 'node:os';
import { resolve } from 'node:path';
export function agentDirectory(env = process.env, home = homedir(), argv = process.argv.slice(2)) {
  const index = argv.indexOf('--agent-dir');
  const inline = argv.find(arg => arg.startsWith('--agent-dir='));
  return resolve(index >= 0 ? argv[index + 1] : inline?.slice(12) || env.PI_CODING_AGENT_DIR || resolve(home, '.pi/agent'));
}
export function accountAlias(config, provider, directory) {
  const aliases = config.accounts?.[provider];
  return aliases && typeof aliases === 'object' ? aliases[directory] : undefined;
}
export function validAccounts(accounts) {
  return accounts && !Array.isArray(accounts) && typeof accounts === 'object' && Object.entries(accounts).every(([provider, stores]) =>
    ['claude-sdk', 'openai-codex'].includes(provider) && stores && typeof stores === 'object' && !Array.isArray(stores) &&
    Object.entries(stores).every(([directory, alias]) => directory.startsWith('/') && resolve(directory) === directory &&
      typeof alias === 'string' && /^[\w.-]{1,64}$/.test(alias)));
}
