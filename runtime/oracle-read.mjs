import {execFile} from 'node:child_process';

const SSH = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', 'oracle-1'];

// A hung ssh once stopped the watch for 12 hours. A killed or failed read returns no output, never a cut-off line.
export function readBounded([file, ...args], timeoutMs = 60_000) {
 return new Promise(resolve => {
  execFile(file, args, {timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024}, (error, stdout, stderr) => {
   if (error) console.error('oracle-1 read failed:', error.killed ? 'timeout or output limit' : (stderr.trim() || `exit ${error.code}`));
   resolve(error ? {ok: false, stdout: ''} : {ok: true, stdout});
  });
 });
}

export const readOracle = command => readBounded([...SSH, command]);
