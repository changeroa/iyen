// Installs the lane fence on this machine as a systemd user service. Windows already open are left as they are.
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const host = process.argv[2];
const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const code = join(homedir(), '.local/share/iyen/lane-fence.mjs');
const settings = join(homedir(), '.config/iyen/lane-fence.env');
const unit = join(homedir(), '.config/systemd/user/lane-fence.service');
const systemctl = (...args) => execFileSync('systemctl', ['--user', ...args], { stdio: 'inherit' });

if (host === 'remove') {
  systemctl('disable', '--now', 'lane-fence.service');
  await Promise.all([code, settings, unit].map((path) => rm(path, { force: true })));
  systemctl('daemon-reload');
} else {
  const env = await readFile(here(`./hosts/${host}.env`), 'utf8').catch(() => {
    throw new Error('usage: lane-fence-setup <jomarchy|oracle-1|remove>');
  });
  // A second install keeps the first install time, so windows it fenced stay covered after an update.
  const since = /^SINCE=\d+$/m.exec(await readFile(settings, 'utf8').catch(() => ''))?.[0] ?? `SINCE=${Date.now()}`;
  for (const path of [code, settings, unit]) await mkdir(join(path, '..'), { recursive: true });
  await copyFile(here('./fence.mjs'), code);
  await writeFile(settings, `${env}${since}\n`);
  await writeFile(unit, `[Unit]
Description=A memory limit for every lane window (IYEN-297)

[Service]
ExecStart=${process.execPath} ${code}
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`);
  systemctl('daemon-reload');
  systemctl('enable', 'lane-fence.service');
  systemctl('restart', 'lane-fence.service');
}
