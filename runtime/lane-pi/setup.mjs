import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, readFile, rename, writeFile, constants } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Installs this repository's lane-pi and this machine's settings, then registers the remote Skillar server where
// the installed wrapper reads it. No token is written: the header reads the read-only token file at connect time.
const host = process.argv[2];
const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const env = await readFile(here(`./hosts/${host}.env`), 'utf8').catch(() => {
  throw new Error('usage: lane-pi-setup <jomarchy|oracle-1|macmini>');
});

async function put(path, text, mode) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, text);
  await chmod(`${path}.tmp`, mode);
  // A running lane keeps the file it already read; the next lane gets the new one.
  await rename(`${path}.tmp`, path);
}

const wrapper = join(homedir(), '.local/bin/lane-pi');
await mkdir(dirname(wrapper), { recursive: true });
try {
  // Only the first install keeps a backup, so a second run cannot replace the original with ours.
  await copyFile(wrapper, `${wrapper}.before-iyen290`, constants.COPYFILE_EXCL);
} catch (error) {
  if (!['ENOENT', 'EEXIST'].includes(error.code)) throw error;
}
await put(join(homedir(), '.config/iyen/lane-pi.env'), env, 0o600);
await put(wrapper, await readFile(here('./lane-pi')), 0o755);

const agentDir = execFileSync(wrapper, ['--print-agent-dir'], { encoding: 'utf8' }).trim();
const path = join(agentDir, 'mcp.json');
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
    // direct: the tools are declared to the model, so no codemode or tool_search extension is needed.
    exposure: 'direct',
    description: 'Team skills. Before substantive work call search_skills, then read the returned SKILL.md.',
  },
};
await put(path, `${JSON.stringify(config, null, 2)}\n`, 0o600);
console.log(`installed ${wrapper}; skillar registered in ${path}`);
