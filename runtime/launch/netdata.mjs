import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Route through the same hc hub used for spawning. An absent hcName denotes the hub itself.
export function makeResourceProbes({ hc, routes, run = execFileAsync }) {
  function route(machine) {
    if (!Object.hasOwn(routes, machine)) throw new Error('Unknown hc route');
    return routes[machine].hcName;
  }

  async function query(args) {
    const { stdout } = await run(hc, args, { timeout: 8000, maxBuffer: 1024 ** 2 });
    return JSON.parse(stdout);
  }

  return {
    readChart(machine, chart) {
      const name = route(machine);
      return query(['exec', '--timeout', '6', ...(name ? ['--on', name] : []), '--',
        'curl', '--noproxy', '*', '-fsS', '--max-time', '5', '--get', '--data-urlencode', `chart=${chart}`,
        '--data', 'after=-90&points=90&group=average&options=jsonwrap', 'http://127.0.0.1:19999/api/v1/data']);
    },
    async countSessions(machine) {
      const name = route(machine);
      // Only worker lanes count (HcRuntime labels each one dori.role=lane); role bots and the owner's own terminals on
      // the same machine do not.
      const { machines, terminals } = await query(['ls', '--json', '--label', 'dori.role=lane']);
      if (!Array.isArray(terminals) || !Array.isArray(machines) ||
          (name && !machines.some(item => item?.name === name && item.state === 'connected'))) {
        throw new Error('Incomplete hc session inventory');
      }
      return terminals.filter(terminal => {
        const address = terminal?.address;
        if (typeof address !== 'string' || typeof terminal.state !== 'string') throw new Error('Invalid hc terminal');
        if (terminal.state !== 'live') throw new Error('Unexpected terminal state in live inventory');
        return name ? address.startsWith(`${name}/`) : !address.includes('/');
      }).length;
    },
  };
}
