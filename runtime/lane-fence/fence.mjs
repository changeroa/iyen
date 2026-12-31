// Gives every lane window its own systemd scope with memory, swap and task limits, so that a lane that outgrows them
// ends alone (IYEN-297). hc starts all windows inside one hc-hold service; this moves the processes of lane windows out.
// On the hub it also tells the lead, once, about each window the limits ended.
import { execFile } from 'node:child_process';
import { appendFile, mkdir, readdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const PREFIX = 'iyen-lane-';

/** A window is a lane's when it, or a window it was opened from, carries the lane label. */
export function isLane(lanes, parents, address) {
  for (const seen = new Set(); address && !seen.has(address); address = parents.get(address)) {
    if (lanes.has(address)) return true;
    seen.add(address);
  }
  return false;
}

/** `root` and everything started from it. */
export function tree(processes, root) {
  const found = [root];
  for (let i = 0; i < found.length; i++) {
    for (const p of processes) if (p.ppid === found[i]) found.push(p.pid);
  }
  return found;
}

/** The first process of every hc window: the direct children of an hc holder. */
export function windowRoots(processes) {
  const holders = new Set(processes.filter((p) => /herdr-core$/.test(p.argv[0] ?? '') && p.argv[1] === 'hold').map((p) => p.pid));
  return processes.filter((p) => holders.has(p.ppid) && !holders.has(p.pid));
}

export async function readProcesses(proc = '/proc') {
  const found = await Promise.all((await readdir(proc)).filter((n) => /^\d+$/.test(n)).map(async (n) => {
    try {
      const stat = await readFile(`${proc}/${n}/stat`, 'utf8');
      const argv = (await readFile(`${proc}/${n}/cmdline`, 'utf8')).split('\0');
      return { pid: Number(n), ppid: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]), argv };
    } catch {
      return null; // gone meanwhile
    }
  }));
  return found.filter(Boolean);
}

const cgroupOf = (pid) => readFile(`/proc/${pid}/cgroup`, 'utf8').then((t) => t.trim().split('::')[1] ?? '', () => null);
const terminalOf = (pid) => readFile(`/proc/${pid}/environ`, 'utf8')
  .then((t) => t.split('\0').find((v) => v.startsWith('HC_TERMINAL_ID='))?.slice(15), () => undefined);

const manager = ['--user', 'call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager'];

export function scopeArgs(unit, pids, limits) {
  const properties = [
    ['PIDs', 'au', String(pids.length), ...pids.map(String)],
    ['Slice', 's', 'app-lanes.slice'],
    ['MemoryMax', 't', String(limits.memory)],
    ['MemorySwapMax', 't', String(limits.swap)],
    ['TasksMax', 't', String(limits.tasks)],
    // One process over the limit ends the whole window, so no half of a lane is left running.
    ['OOMPolicy', 's', 'kill'],
  ];
  return [...manager, 'StartTransientUnit', 'ssa(sv)a(sa(sv))', unit, 'fail',
    String(properties.length), ...properties.flat(), '0'];
}

/** Moves a window into its own scope, with everything it started before or during the move. */
async function move(unit, root, limits) {
  const from = await cgroupOf(root);
  if (from === null || from.includes(PREFIX)) return false;
  const stillThere = async () => {
    const pids = tree(await readProcesses(), root);
    const groups = await Promise.all(pids.map(cgroupOf));
    return pids.filter((_, i) => groups[i] === from);
  };
  await exec('busctl', scopeArgs(unit, await stillThere(), limits));
  for (let again = 0; again < 5; again++) {
    await new Promise((r) => setTimeout(r, 100));
    const late = await stillThere();
    if (!late.length) break;
    // A process may exit between the look and the call; the next look settles it.
    await exec('busctl', [...manager, 'AttachProcessesToUnit', 'ssau', unit, '', String(late.length), ...late.map(String)]).catch(() => {});
  }
  return true;
}

export function parseSize(text) {
  const [, number, unit = ''] = /^(\d+)([KMG]?)$/.exec(String(text).trim()) ?? [];
  if (number === undefined) throw new Error(`not a size: ${text}`);
  return Number(number) * 1024 ** ['', 'K', 'M', 'G'].indexOf(unit);
}

export function parseSettings(text) {
  const values = Object.fromEntries(text.split('\n').filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const tasks = Number(values.TASKS_MAX);
  if (!(tasks > 0)) throw new Error('TASKS_MAX is missing');
  return {
    machine: values.MACHINE || hostname(),
    limits: { memory: parseSize(values.MEMORY_MAX), swap: parseSize(values.SWAP_MAX), tasks },
    since: Number(values.SINCE || 0),
    watch: (values.WATCH || '').split(',').filter(Boolean),
    lead: values.LEAD || '',
  };
}

export const notice = ({ name, terminal, machine, at }) =>
  `[레인] ${name || terminal} 메모리 한도로 꺼짐 · ${machine} ${terminal} · ${at}`;

const lines = (text) => text.split('\n').filter(Boolean).flatMap((l) => {
  try {
    return [JSON.parse(l)];
  } catch {
    return [];
  }
});

/** Sends each record not sent before. One that cannot be sent is tried again on the next pass. */
export async function tell({ records, sent, send, remember }) {
  for (const record of records) {
    const id = `lane-fence-${record.machine}-${record.unit}`;
    if (sent.has(id)) continue;
    try {
      await send({ id, text: notice(record) });
    } catch (error) {
      console.error(`알림을 못 보냄 ${id}: ${error.message.split('\n')[0]}`);
      continue;
    }
    sent.add(id);
    await remember(id);
  }
}

// Runs on the lead's machine with the item on stdin: the same inbox the other monitors use.
const ENQUEUE = `d=$HOME/.dori; [ -f $HOME/.iyen/.home ] && d=$HOME/work/iyen-live; cd $d/runtime && /opt/homebrew/opt/node@24/bin/node --input-type=module -e "import {enqueue} from './inbox.mjs'; let s=''; for await (const c of process.stdin) s+=c; enqueue(JSON.parse(s))"`;

async function main() {
  const home = homedir(), state = join(home, '.local/state/lane-fence'), hc = join(home, '.local/bin/hc');
  const settings = parseSettings(await readFile(process.env.LANE_FENCE_ENV || join(home, '.config/iyen/lane-fence.env'), 'utf8'));
  await mkdir(join(state, 'units'), { recursive: true });
  const killed = join(state, 'killed.jsonl'), sentFile = join(state, 'sent');
  const sent = new Set((await readFile(sentFile, 'utf8').catch(() => '')).split('\n').filter(Boolean));
  const skipped = new Set();

  async function fence() {
    const processes = await readProcesses();
    const roots = [];
    for (const p of windowRoots(processes)) {
      const group = await cgroupOf(p.pid);
      if (!skipped.has(p.pid) && group !== null && !group.includes(PREFIX)) roots.push(p.pid);
    }
    for (const pid of skipped) if (!processes.some((p) => p.pid === pid)) skipped.delete(pid);
    if (!roots.length) return;
    // `ls` names no labels, so the lanes are asked for by label.
    const list = async (...filter) => JSON.parse((await exec(hc, ['ls', '--json', '--all', ...filter], { maxBuffer: 1 << 26 })).stdout)
      .terminals.filter((t) => !t.address.includes('/'));
    const all = await list(), parents = new Map(all.map((t) => [t.address, t.parent]));
    const lanes = new Set((await list('--label', 'dori.role=lane')).map((t) => t.address));
    for (const pid of roots) {
      const address = await terminalOf(pid);
      if (!parents.has(address)) continue; // not listed yet; look again on the next pass
      if (!isLane(lanes, parents, address)) {
        skipped.add(pid);
        continue;
      }
      const window = JSON.parse((await exec(hc, ['get', '--json', address])).stdout);
      if (window.created_ms < settings.since) {
        skipped.add(pid);
        continue;
      }
      const unit = `${PREFIX}${address}-${pid}-${window.created_ms}.scope`;
      await writeFile(join(state, 'units', unit), JSON.stringify({ terminal: address, name: window.name ?? '' }));
      try {
        if (await move(unit, pid, settings.limits)) console.log(`fenced ${address} ${window.name ?? ''} ${unit}`);
      } catch (error) {
        console.error(`못 옮김 ${address}: ${error.message.split('\n')[0]}`);
      }
    }
  }

  // A scope the kernel ended for memory stays listed as failed until it is reset.
  async function record() {
    const { stdout } = await exec('systemctl', ['--user', 'list-units', '--all', '--plain', '--no-legend', '--state=failed', `${PREFIX}*.scope`]);
    for (const unit of stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean)) {
      const result = (await exec('systemctl', ['--user', 'show', '-p', 'Result', '--value', unit])).stdout.trim();
      if (result === 'oom-kill') {
        const window = JSON.parse(await readFile(join(state, 'units', unit), 'utf8').catch(() => '{}'));
        await appendFile(killed, `${JSON.stringify({ unit, ...window, machine: settings.machine, at: new Date().toISOString() })}\n`);
      }
      await exec('systemctl', ['--user', 'reset-failed', unit]);
    }
  }

  async function report() {
    const records = [];
    for (const from of settings.watch) {
      try {
        records.push(...lines(from === 'local'
          ? await readFile(killed, 'utf8').catch(() => '')
          : (await exec(hc, ['exec', '--on', from, '--', 'bash', '-c', 'cat ~/.local/state/lane-fence/killed.jsonl 2>/dev/null || true'], { timeout: 70_000 })).stdout));
      } catch (error) {
        console.error(`${from} 기록을 못 읽음: ${error.message.split('\n')[0]}`);
      }
    }
    await tell({
      records,
      sent,
      send: ({ id, text }) => new Promise((resolve, reject) => {
        const now = Date.now();
        const child = execFile(hc, ['exec', '-i', '--on', settings.lead, '--', 'bash', '-c', ENQUEUE], { timeout: 70_000 },
          (error) => (error ? reject(error) : resolve()));
        child.stdin.end(JSON.stringify({ id, source: 'dori-watch', ts: String(now / 1000), receivedAt: new Date(now).toISOString(), text }));
      }),
      remember: (id) => appendFile(sentFile, `${id}\n`),
    });
  }

  const forever = async (work, every) => {
    for (;;) {
      try {
        await work();
      } catch (error) {
        console.error(error.message.split('\n')[0]);
      }
      await new Promise((r) => setTimeout(r, every));
    }
  };
  await Promise.all([forever(fence, 500), forever(record, 2000), ...(settings.lead ? [forever(report, 30_000)] : [])]);
}

if (process.argv[1] && (await readlink(process.argv[1]).catch(() => process.argv[1])) === new URL(import.meta.url).pathname) await main();
