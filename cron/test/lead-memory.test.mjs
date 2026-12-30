// The lead's memory jobs in the actual runner: when the extraction job fires, what a failed run leaves, and the schedule.
import {afterEach, expect, test} from 'bun:test';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {CONVERSATIONS, writeHome} from '../../runtime/pi-lead/fixtures/memory.ts';
import {periodSeconds} from '../../runtime/automation-health.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const node = Bun.which('node');
const cleanup = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, {recursive: true, force: true}); });
const MINUTE = 60_000;

function fixture(turns, minutesAgo) {
  const home = mkdtempSync(join(tmpdir(), 'dori-lead-memory-'));
  cleanup.push(home);
  const h = writeHome(home, turns, {endedAt: Date.now() - minutesAgo * MINUTE});
  const root = join(home, 'cron'), state = join(root, 'state');
  for (const dir of ['bin', 'state', 'jobs']) mkdirSync(join(root, dir), {recursive: true});
  symlinkSync(node, join(root, 'bin/node'));
  symlinkSync(join(repo, 'cron/lib'), join(root, 'lib'));
  for (const job of ['lead-memory-extract', 'lead-memory-nightly']) {
    symlinkSync(join(repo, 'cron/jobs', job), join(root, 'jobs', job));
    writeFileSync(join(state, `${job}.engine`), 'pi\n');
    writeFileSync(join(state, `${job}.alert`), '9999999999\n');
  }
  writeFileSync(join(home, 'pi'), `#!${node}
const args = process.argv.slice(2);
if (args.includes('--no-tools')) { console.log('DORI_MODEL_OK'); process.exit(); }
require('fs').appendFileSync(process.env.CALLS, JSON.stringify({args, merge: process.env.LEAD_MEMORY_MERGE}) + '\\n');
if (process.env.BREAK) { console.error('boom'); process.exit(1); }
console.log(process.env.ANSWER || '저장할 것 없음');
`, {mode: 0o755});
  const run = (job = 'lead-memory-extract', extra = {}) => spawnSync('/bin/bash', [join(repo, 'cron/bin/run-job'), job], {encoding: 'utf8', env: {...process.env, ...h.env,
    DORI_CRON_ROOT: root, DORI_PI_AGENT_BIN: join(home, 'pi'), CALLS: join(home, 'calls'), IYEN_PRIVATE_DIR: join(home, 'none'), ...extra}}).status;
  const json = path => (existsSync(join(state, path)) ? JSON.parse(readFileSync(join(state, path), 'utf8')) : null);
  const calls = () => (existsSync(join(home, 'calls')) ? readFileSync(join(home, 'calls'), 'utf8').trim().split('\n').map(JSON.parse) : []);
  return {...h, run, calls, position: () => json('lead-memory-extract.gate.json'), last: (job = 'lead-memory-extract') => json(`${job}.last.json`)};
}

test('a conversation is extracted once, after ten quiet minutes', () => {
  const talking = fixture(CONVERSATIONS.decided, 9);
  expect(talking.run()).toBe(0);
  expect(talking.last().status).toBe('skip');
  expect(talking.calls()).toEqual([]);

  const quiet = fixture(CONVERSATIONS.decided, 11);
  expect(quiet.run()).toBe(0);
  expect(quiet.last().status).toBe('ok');
  expect(quiet.calls()[0].args.at(-1)).toContain('새 대화 6개');
  expect(quiet.calls()[0].args).toContain('--no-builtin-tools');
  const {until} = quiet.position();
  expect(until > quiet.times.at(-1)).toBe(true);
  expect(quiet.run()).toBe(0);
  expect(quiet.last().status).toBe('skip');
  expect(quiet.calls()).toHaveLength(1);
  expect(quiet.position().until).toBe(until);
});

test('notices alone are not a conversation', () => {
  const f = fixture([{items: [{source: 'overdue', owner: true, text: '[OVERDUE] 봇'}], lead: '확인했어요'}], 30);
  expect(f.run()).toBe(0);
  expect(f.last().status).toBe('skip');
});

test.each([['a crash', {BREAK: '1'}], ['a reported failure', {ANSWER: 'JOB_FAILED: memory_change'}]])('%s keeps the position and the memory, and is recorded', (_name, extra) => {
  const f = fixture(CONVERSATIONS.decided, 11);
  const head = f.git('rev-parse', 'HEAD');
  expect(f.run(undefined, extra)).toBe(1);
  expect(f.position()).toBe(null);
  expect(f.last().status).toBe('fail');
  expect(f.git('rev-parse', 'HEAD')).toBe(head);
  rmSync(f.at('cron/state/pi'), {recursive: true, force: true}); // the runner's pause after a model failure
  expect(f.run()).toBe(0);
  const [first, second] = f.calls().map(({args}) => /새 대화.*까지/.exec(args.at(-1))[0].replace(/: \S+/, ''));
  expect(second).toBe(first);
  expect(f.position()).not.toBe(null);
});

test('the nightly job may merge, and the two never run at once', () => {
  const f = fixture(CONVERSATIONS.decided, 11);
  expect(f.run('lead-memory-nightly')).toBe(0);
  expect(f.calls()[0].merge).toBe('1');
  mkdirSync(f.at('cron/locks/lead-memory.lock'), {recursive: true});
  writeFileSync(f.at('cron/locks/lead-memory.lock/pid'), `${process.pid}\n`);
  expect(f.run()).toBe(0);
  expect(f.calls()).toHaveLength(1);
  expect(f.position()).toBe(null);
});

test('the schedule runs each job through run-job, within 30 minutes of a conversation and once a night', () => {
  const plist = name => {
    const text = readFileSync(join(repo, `runtime/launchd/com.iyen.dori.cron.${name}.plist`), 'utf8');
    expect(text).toContain(`<key>Label</key><string>com.iyen.dori.cron.${name}</string>`);
    const [, args] = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
    expect([...args.matchAll(/<string>(.*?)<\/string>/g)].map(match => match[1])).toEqual(['/bin/bash', '__HOME__/.dori/bin/work-job', name, '--', '/bin/bash', '__HOME__/.dori/cron/bin/run-job', name]);
    return text;
  };
  const interval = Number(/<key>StartInterval<\/key><integer>(\d+)</.exec(plist('lead-memory-extract'))[1]);
  const timeout = Number(/^TIMEOUT=(\d+)$/m.exec(readFileSync(join(repo, 'cron/jobs/lead-memory-extract/job.env'), 'utf8'))[1]);
  // ten quiet minutes, the wait for the next run, the check of the model, the run
  expect(600 + interval + 90 + timeout).toBeLessThanOrEqual(1800);
  const [, hour, minute] = /<key>StartCalendarInterval<\/key><dict><key>Hour<\/key><integer>(\d+)<\/integer><key>Minute<\/key><integer>(\d+)</.exec(plist('lead-memory-nightly'));
  expect(periodSeconds({StartCalendarInterval: {Hour: Number(hour), Minute: Number(minute)}})).toBe(86400);
});
