// Shared helpers for job gates (see bin/run-job for the contract).
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
export const prev = existsSync(process.env.GATE_STATE ?? '') ? JSON.parse(readFileSync(process.env.GATE_STATE, 'utf8')) : {};
const save = state => { if (process.env.GATE_PENDING) writeFileSync(process.env.GATE_PENDING, JSON.stringify(state) + '\n'); };
export function skip(state = prev) { save(state); process.exit(10); }
export function fire(message, state = prev) { save(state); console.log(message); process.exit(0); }
export function run(cmd, args, timeout = 60000) {
  try { const stdout = execFileSync(cmd, args, {encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe']}); return {ok: true, out: stdout, stdout}; }
  catch (e) { return {ok: false, stdout: String(e.stdout ?? ''), out: String(e.stdout ?? '') + String(e.stderr ?? '') + e.message}; }
}
