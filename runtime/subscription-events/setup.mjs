// Install only when the operator explicitly runs this after merge. No authentication is read or copied.
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { local: { type: 'boolean' }, machine: { type: 'string' },
  node: { type: 'string' }, receiver: { type: 'string' }, accounts: { type: 'string' } } });
if ((!values.local && !values.machine) || values.local && values.machine || values.machine &&
    (!['mac-mini', 'oracle', 'jomarchy'].includes(values.machine) || !values.node?.startsWith('/') || !values.receiver?.startsWith('/')))
  throw new Error('use --local on the lead, or --machine NAME --node /absolute/node --receiver /absolute/receive.mjs');
const accounts = JSON.parse(values.accounts || '{}');
if (!accounts || Array.isArray(accounts) || Object.entries(accounts).some(([provider, alias]) =>
    !['claude-sdk', 'openai-codex'].includes(provider) || typeof alias !== 'string' || !/^[\w.-]{1,64}$/.test(alias)))
  throw new Error('accounts must contain public account aliases only');
const home = homedir(), configDir = join(home, '.config/iyen'), monitorDir = join(home, '.local/share/iyen-subscription');
await mkdir(configDir, { recursive: true, mode: 0o700 });
await mkdir(monitorDir, { recursive: true, mode: 0o700 });
async function put(file, text, mode = 0o600) {
  await writeFile(file + '.next', text, { mode });
  await chmod(file + '.next', mode);
  await rename(file + '.next', file);
}
await put(join(configDir, 'subscription-events.json'), JSON.stringify({ ...(values.local ? { local: true } :
  { machine: values.machine, node: values.node, receiver: values.receiver }), accounts }, null, 2) + '\n');
await put(join(monitorDir, 'monitor.mjs'), `export { default } from ${JSON.stringify(new URL('./monitor.mjs', import.meta.url).href)};\n`);
await put(join(monitorDir, 'report-error.mjs'), `#!${process.execPath}\nimport { main } from ${JSON.stringify(new URL('./emit.mjs', import.meta.url).href)}; await main();\n`, 0o755);
console.log('subscription observer installed; no models or logins changed');
