// Rehearses the rollback in docs/LIVE-ROLLOUT.md in a home of its own: a scheduled run comes between every two steps.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const GATE = join(import.meta.dirname, '../bin/board-gate');
const NOW = 'com.iyen.dori.cron.dui-now', DECISIONS = 'com.iyen.dori.cron.dui-decisions-daily';
const SCRIPT = {[NOW]: 'dui-now-sync.mjs', [DECISIONS]: 'dui-decisions-sync.mjs'};
const CODE = [...Object.values(SCRIPT), 'dui-redact.mjs', 'home.mjs'];
const NAME = '홍길동전';
const LAUNCHCTL = `#!/bin/sh
s="$HOME/launchd"; l="\${2##*/}"
case "$1" in
 print) [ -e "$s/loaded/$l" ];;
 bootout) rm "$s/loaded/$l";;
 disable) touch "$s/disabled/$l";;
 enable) rm -f "$s/disabled/$l";;
 bootstrap) [ "$(cat "$s/broken" 2>/dev/null)" = "$3" ] && exit 5; l=$(basename "$3" .plist); [ -e "$3" ] && [ ! -e "$s/disabled/$l" ] && touch "$s/loaded/$l";;
esac
`;
// The two generations of the sync, reduced to what they do with the list.
const sync = mask => `import {readFileSync, appendFileSync, writeFileSync} from 'node:fs';
const home = process.env.HOME, text = readFileSync(home + '/private.txt', 'utf8');
let list; try { list = JSON.parse(readFileSync(home + '/list.json', 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const body = JSON.stringify({items: [${mask}].filter(Boolean)}), at = process.argv.indexOf('--dump');
if (at > 0) writeFileSync(process.argv[at + 1], body); else appendFileSync(home + '/posts', body + '\\n');
`;
const NEW = sync(`list && !Array.isArray(list) && Object.entries(list).reduce((t, [from, to]) => t.replaceAll(from, to), text).slice(0, 200)`);
const OLD = sync(`(() => { if (list && !Array.isArray(list)) throw new Error('redact_terms_invalid'); return (list ?? []).reduce((t, x) => t.replaceAll(x, '[가림]'), text.slice(0, 200)); })()`);

async function setup(t, text = `${NAME}이 부탁한 일`) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'board-gate-')));
  t.after(() => rm(home, {recursive: true, force: true}));
  const at = name => join(home, name);
  for (const dir of ['bin', 'launchd/loaded', 'launchd/disabled', 'Library/LaunchAgents', '.dori/runtime', 'checkout/bin', 'checkout/runtime']) await mkdir(at(dir), {recursive: true});
  await writeFile(at('bin/launchctl'), LAUNCHCTL);
  await chmod(at('bin/launchctl'), 0o755);
  await writeFile(at('private.txt'), text);
  await writeFile(at('posts'), '');
  await writeFile(at('list.json'), JSON.stringify({[NAME]: '@dev'}));
  for (const label of Object.keys(SCRIPT)) {
    await writeFile(at(`Library/LaunchAgents/${label}.plist`), '');
    await writeFile(at(`launchd/loaded/${label}`), '');
  }
  const env = {HOME: home, PATH: [at('bin'), process.env.PATH].join(delimiter)};
  const put = async (code, dir = '.dori/runtime/') => { for (const name of CODE) await writeFile(at(dir + name), code); };
  await cp(GATE, at('checkout/bin/board-gate'));
  await put(NEW, 'checkout/runtime/');
  await put(NEW);
  const run = async labels => {
    await writeFile(at('posts'), '');
    // A sync that stops with an error has sent nothing.
    for (const label of labels) await exec('bun', [at('.dori/runtime/' + SCRIPT[label])], {env}).catch(() => {});
    return readFile(at('posts'), 'utf8');
  };
  return {
    at, put,
    on: async () => (await readdir(at('launchd/loaded'))).sort(),
    disabled: async () => (await readdir(at('launchd/disabled'))).sort(),
    gate: (...args) => exec('bun', [at('checkout/bin/board-gate'), ...args], {env, timeout: 60_000}).then(r => r.stdout.trim(), e => e.stderr.trim()),
    /** launchd reaches the next run time: every job that is loaded runs. Returns what was sent. */
    scheduled: async () => run(await readdir(at('launchd/loaded'))),
    byHand: () => run(Object.keys(SCRIPT)),
  };
}

test('during the rollback nothing is sent, and a run by hand never shows a name', async t => {
  const h = await setup(t);
  assert.match(await h.scheduled(), /@dev이 부탁한 일/);

  assert.equal(await h.gate('stop'), 'STOPPED');
  assert.deepEqual([await h.on(), await h.disabled()], [[], [DECISIONS, NOW]]);
  const quiet = async step => {
    assert.equal(await h.scheduled(), '', step);
    assert.equal((await h.byHand()).includes(NAME), false, step);
  };
  await quiet('stopped');
  assert.equal(await h.gate('old-list', h.at('list.json')), 'OLD_LIST');
  assert.deepEqual(JSON.parse(await readFile(h.at('list.approved.json'), 'utf8')), {[NAME]: '@dev'});
  await quiet('list in the old form');
  await h.put(OLD);
  await quiet('old code back');

  // The boards are clean at this moment, but the old code cannot promise the next one.
  assert.equal(await h.gate('resume', '--terms', h.at('list.approved.json')), 'old_code: dui-now-sync.mjs, the board stays off');
  await quiet('refused');

  await h.put(NEW);
  await quiet('new code again');
  await rename(h.at('list.approved.json'), h.at('list.json'));
  await quiet('approved list again');
  assert.equal(await h.gate('resume', '--terms', h.at('list.json')), 'RESUMED');
  assert.deepEqual([await h.on(), await h.disabled()], [[DECISIONS, NOW], []]);
  assert.match(await h.scheduled(), /@dev이 부탁한 일/);
});

test('a board that still holds a listed phrase stays off, and the message says where but not what', async t => {
  const h = await setup(t);
  await h.gate('stop');
  await writeFile(h.at('approved.json'), JSON.stringify({[NAME]: '@dev'}));
  await writeFile(h.at('list.json'), JSON.stringify({다른말: '일반'}));
  assert.equal(await h.gate('resume', '--terms', h.at('approved.json')), 'not_masked: dui-now-sync.mjs, 1 texts, first at items.0');
  assert.equal(await h.scheduled(), '');
});

test('if one board job does not start, the other does not stay on', async t => {
  const h = await setup(t);
  await h.gate('stop');
  await writeFile(h.at('launchd/broken'), h.at(`Library/LaunchAgents/${DECISIONS}.plist`));
  assert.match(await h.gate('resume', '--terms', h.at('list.json')), /^not_started, both are off again/);
  assert.deepEqual([await h.on(), await h.disabled()], [[], [DECISIONS, NOW]]);
});

test('the list is not touched while the board is on', async t => {
  const h = await setup(t);
  assert.match(await h.gate('old-list', h.at('list.json')), /^stop_first/);
  assert.deepEqual(JSON.parse(await readFile(h.at('list.json'), 'utf8')), {[NAME]: '@dev'});
});

test('without the stop, a run between the steps would send the name', async t => {
  const h = await setup(t);
  await h.put(OLD);
  await rm(h.at('list.json'));
  assert.match(await h.scheduled(), new RegExp(NAME));
});

test('the board stays off without a usable approved list or a board to look at', async t => {
  const h = await setup(t);
  assert.match(await h.gate('resume', '--terms', h.at('list.json')), /^stop_first/);
  await h.gate('stop');
  for (const [name, text] of Object.entries({empty: '{}', array: JSON.stringify([NAME]), broken: `{"${NAME}`, unquoted: '{"x": acmesecret}', nullList: 'null'})) {
    await writeFile(h.at(name), text);
    const said = await h.gate('resume', '--terms', h.at(name));
    assert.notEqual(said, 'RESUMED', name);
    assert.equal(said.includes(NAME) || said.includes('acmesecret'), false, name);
  }
  assert.equal(await h.gate('resume', '--terms', h.at('nothing')), 'terms_unreadable');
  for (const dir of ['.dori/runtime/', 'checkout/runtime/']) await h.put('process.exit(1)', dir);
  assert.match(await h.gate('resume', '--terms', h.at('list.json')), /^board_not_built/);
  assert.deepEqual(await h.on(), []);
});

test('a copy that lies beside the live code cannot vouch for it', async t => {
  const h = await setup(t);
  await h.gate('stop');
  await h.put(OLD);
  await writeFile(h.at('list.json'), JSON.stringify([NAME]));
  await writeFile(h.at('approved.json'), JSON.stringify({[NAME]: '@dev'}));
  await cp(GATE, h.at('.dori/bin/board-gate'));
  const env = {HOME: h.at('.'), PATH: [h.at('bin'), process.env.PATH].join(delimiter)};
  const said = await exec('bun', [h.at('.dori/bin/board-gate'), 'resume', '--terms', h.at('approved.json')], {env}).then(r => r.stdout, e => e.stderr);
  assert.match(said, /^not_a_checkout/);
  assert.deepEqual(await h.on(), []);
});
