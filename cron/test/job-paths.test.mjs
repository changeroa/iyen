// The job definitions in the repository work wherever the state folder is (IYEN-383): they name no folder themselves.
import {afterEach, expect, test} from 'bun:test';
import {cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
const node = Bun.which('node');
const cleanup = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, {recursive: true, force: true}); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'job-paths-')); cleanup.push(dir); return dir; };

test('no job definition or lane setting is fixed to ~/.dori', () => {
  const jobs = join(repo, 'cron/jobs');
  const fixed = readdirSync(jobs, {recursive: true, withFileTypes: true}).filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name)).concat(join(repo, 'cron/lib/job-system.md')).filter(file => /(\/Users\/iyen|\$HOME|~)\/\.dori|'\.dori|\.\.\/\.\.\//.test(readFileSync(file, 'utf8')));
  expect(fixed).toEqual([]);
});

test('run-job names the state folder and the code to job.env and to prompts', () => {
  const state = temp(), job = join(state, 'cron/jobs/check');
  mkdirSync(job, {recursive: true});
  mkdirSync(join(state, 'cron/bin'));
  symlinkSync(node, join(state, 'cron/bin/node'));
  writeFileSync(join(job, 'job.env'), 'KIND=static\nTARGET=\nWORKDIR=$IYEN_DIR\n');
  writeFileSync(join(job, 'message.txt'), '{{state}}|{{code}}|{{@po:slack}}');
  const r = spawnSync('/bin/bash', [join(repo, 'cron/bin/run-job'), 'check'],
    {encoding: 'utf8', env: {...process.env, IYEN_HOME: state, IYEN_PRIVATE_DIR: join(state, 'none')}});
  expect(r.status).toBe(0);
  const out = readdirSync(join(state, 'cron/logs/check')).find(name => name.endsWith('.out'));
  expect(readFileSync(join(state, 'cron/logs/check', out), 'utf8')).toBe(`${state}|${repo}|{{@po:slack}}`);
});

test('a gate copied out of the repository still finds its code', () => {
  const state = temp();
  cpSync(join(repo, 'cron/jobs/disk-guard'), join(state, 'disk-guard'), {recursive: true});
  const r = spawnSync(join(state, 'disk-guard/gate'), [], {encoding: 'utf8',
    env: {...process.env, IYEN_CODE: repo, IYEN_NODE: node, GATE_STATE: join(state, 'gate.json'), GATE_PENDING: join(state, 'pending.json')}});
  expect(r.stderr).toBe('');
  expect(r.stdout).toContain('[disk-guard]');
});
