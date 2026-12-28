import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Registers the remote Skillar server for this account's pi. The file holds a command that reads the read-only
// token at connect time, never the token; without the token file only that connection fails and pi still runs.
const path = join(homedir(), '.pi', 'agent', 'mcp.json');
let config = {};
try {
  config = JSON.parse(await readFile(path, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw new Error(`Cannot read ${path}; left unchanged`);
}
config.mcpServers = {
  ...config.mcpServers,
  skillar: {
    url: 'https://skillar.sh/mcp',
    headers: { Authorization: '!echo Bearer $(cat ~/.config/iyen/pi-worker-skillar.token)' },
    description: 'Team skills. Before substantive work call search_skills, then read the returned SKILL.md.',
  },
};
await mkdir(dirname(path), { recursive: true });
await writeFile(`${path}.tmp`, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
await rename(`${path}.tmp`, path);
console.log(`skillar registered in ${path}`);
