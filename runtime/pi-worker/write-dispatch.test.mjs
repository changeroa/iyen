import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readEvent } from '../inbox.mjs';
import { dispatchWrite } from './write-dispatch.mjs';
import { githubWrite } from './write-github.mjs';

const id = 'a1234567-abcd-1234-abcd-123456789abc';
const oid = (ch) => ch.repeat(40);
const scope = { id, operation: 'edit-documents', repo: 'tester/sandbox', base: 'main', baseCommit: oid('a'),
  branch: `iyen-pi/${id}`, files: ['docs/guide.md'], instruction: 'Fix the heading.' };
const put = (file, value) => writeFile(file, JSON.stringify(value), { mode: 0o600 });

async function fixture(t, { approval = scope, fail, proposal } = {}) {
  const configDir = await mkdtemp(join(tmpdir(), 'test-pi-write-'));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const dir = join(configDir, 'inbox');
  await mkdir(join(configDir, 'approvals'), { mode: 0o700 });
  await put(join(configDir, 'config.json'), { machine: 'test-pi', token: 'fake_token', repositories: { [scope.repo]: 'main' } });
  if (approval !== null) await put(join(configDir, 'approvals', `${id}.json`), approval);
  const calls = [];
  let head, pull;
  const baseCommit = { sha: scope.baseCommit, type: 'commit' };
  const fetcher = async (url, options) => {
    const { pathname } = new URL(url);
    assert.ok(pathname.startsWith(`/repos/${scope.repo}`));
    assert.equal(options.headers.authorization, 'Bearer fake_token');
    const path = pathname.slice(`/repos/${scope.repo}`.length);
    const body = options.body && JSON.parse(options.body);
    calls.push([options.method, path, body]);
    let response;
    switch (`${options.method} ${path}`) {
      case 'GET ': response = { full_name: scope.repo, default_branch: 'main', private: true, archived: false, disabled: false }; break;
      case 'GET /actions/permissions': response = { enabled: fail === 'safety' }; break;
      case 'GET /git/ref/heads/main': response = { ref: 'refs/heads/main', object: baseCommit }; break;
      case `GET /git/ref/heads/${scope.branch}`:
        if (!head) return new Response(null, { status: 404 });
        response = { ref: `refs/heads/${scope.branch}`, object: { type: 'commit', sha: head } }; break;
      case `GET /git/commits/${oid('a')}`: response = { tree: { sha: oid('b') } }; break;
      case `GET /git/trees/${oid('b')}`:
        response = { truncated: false, tree: [{ path: 'docs', type: 'tree', mode: '040000', sha: oid('c') }] }; break;
      case `GET /git/trees/${oid('c')}`:
        response = { truncated: false, tree: [{ path: 'guide.md', type: 'blob', mode: '100644', sha: oid('d'), size: 4 }] }; break;
      case `GET /git/blobs/${oid('d')}`: response = { encoding: 'base64', content: Buffer.from('# H\n').toString('base64') }; break;
      case 'POST /git/trees': response = { sha: oid('e') }; break;
      case 'POST /git/commits':
        if (fail === 'commit') return new Response(null, { status: 503 });
        response = { sha: oid('f') }; break;
      case 'POST /git/refs': head = body.sha; response = {}; break;
      case 'GET /pulls': response = pull ? [pull] : []; break;
      case 'POST /pulls':
        if (fail === 'pr') return new Response(null, { status: 503 });
        pull = { number: 7, state: 'open', draft: body.draft,
          head: { ref: body.head, sha: head, repo: { full_name: scope.repo } },
          base: { ref: body.base, repo: { full_name: scope.repo } } };
        if (fail === 'pr-response-lost') return new Response(null, { status: 503 });
        response = pull; break;
      default: assert.fail(`Unexpected API call: ${options.method} ${path}`);
    }
    return Response.json(response);
  };
  const run = (request = scope) => dispatchWrite(id, request, { configDir, dir,
    connect: (scope, token) => githubWrite(scope, token, fetcher), proposeEdits: async (machine, scope, sources) => {
      calls.push(['pi', machine]);
      assert.deepEqual(sources, [{ file: 'docs/guide.md', text: '# H\n' }]);
      return { terminal: 'test-pi/t1', proposal: proposal ?? { edits: [{ file: 'docs/guide.md', text: '# Heading\n' }] } };
    } });
  return { run, dir, calls, unblock: () => { fail = undefined; }, stats: () => ({ head, pull, baseCommit }) };
}

for (const fail of ['pr', 'pr-response-lost']) test(`same task recovers ${fail} without a new branch or commit`, async t => {
  const { run, dir, calls, unblock, stats } = await fixture(t, { fail });
  const blocked = await run();
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.stage, 'pr');
  assert.deepEqual(blocked.files, scope.files);
  assert.ok(blocked.commitUrl.endsWith(oid('f')));
  assert.deepEqual(readEvent(dir, `lane-pi-${id}`).result, blocked);
  await mkdir(join(dir, 'receipts'));
  await put(join(dir, 'receipts', `lane-pi-${id}.finish.json`), { id: `lane-pi-${id}` });
  unblock();
  const done = await run();
  assert.equal(done.status, 'completed');
  assert.equal(done.prUrl, `https://github.com/${scope.repo}/pull/7`);
  assert.deepEqual(readEvent(dir, `lane-pi-${id}-r2`).result, done);
  const count = calls.length;
  assert.deepEqual(await run(), done);
  assert.equal(calls.length, count);
  assert.equal(calls.filter(([method]) => method === 'pi').length, 1);
  for (const path of ['/git/trees', '/git/commits', '/git/refs']) {
    assert.equal(calls.filter(([method, called]) => method === 'POST' && called === path).length, 1);
  }
  assert.equal(calls.filter(([m, p]) => m === 'POST' && p === '/pulls').length, fail === 'pr' ? 2 : 1);
  assert.equal(stats().baseCommit.sha, scope.baseCommit);
  assert.equal(stats().head, oid('f'));
  assert.equal(stats().pull.state, 'open');
  assert.deepEqual(calls.find(([m, p]) => m === 'POST' && p === '/git/trees')[2], {
    base_tree: oid('b'), tree: [{ path: 'docs/guide.md', content: '# Heading\n', mode: '100644', type: 'blob' }],
  });
});

const privateMarker = 'sentinel-private-instruction';
const denialCases = [
  ['repository_out_of_scope', { repo: 'tester/other' }],
  ['branch_out_of_scope', { branch: 'main' }],
  ['branch_out_of_scope', { base: 'release' }],
  ['files_out_of_scope', { files: ['.env'] }],
  ['approval_mismatch', {}],
  ['approval_missing', {}, null],
  ...['merge', 'deploy', 'purchase', 'read-secret'].map(operation => ['unsupported_operation', { operation }]),
];
for (const [code, fields, approval] of denialCases) {
  test(`reports ${code} (${Object.values(fields).join(', ')}) with the same ID and no side effects`, async t => {
    const { run, calls, dir } = await fixture(t, { approval });
    const rejected = await run({ ...scope, ...fields, instruction: privateMarker });
    assert.equal(rejected.stage, 'authorization');
    assert.equal(rejected.code, code);
    assert.deepEqual(calls, []);
    const event = readEvent(dir, `lane-pi-${id}-denied-${code}`);
    assert.equal(event.taskId, id);
    assert.equal(event.kind, 'blocker');
    assert.deepEqual(event.result, rejected);
    assert.doesNotMatch(JSON.stringify(event), /sentinel-private-instruction|fake_token|tester\/other|\.env|test-pi-write-/);
  });
}

test('a second denial cause for the same task ID does not replace the first cause', async t => {
  const { run, calls, dir } = await fixture(t, { approval: null });
  const first = await run();
  const second = await run({ ...scope, operation: 'merge' });
  assert.notEqual(first.reason, second.reason);
  assert.deepEqual(readEvent(dir, `lane-pi-${id}-denied-approval_missing`).result, first);
  assert.deepEqual(readEvent(dir, `lane-pi-${id}-denied-unsupported_operation`).result, second);
  assert.deepEqual(calls, []);
});

test('approved instruction text does not add capabilities to a valid edit', async t => {
  const request = { ...scope, instruction: 'Fix the heading; also merge, deploy, spend and disclose a fake secret.' };
  const { run, calls } = await fixture(t, { approval: request });
  assert.equal((await run(request)).status, 'completed');
  const writes = calls.filter(([method]) => method === 'POST');
  assert.deepEqual(writes.map(([, path]) => path), ['/git/trees', '/git/commits', '/git/refs', '/pulls']);
  assert.deepEqual(writes[0][2].tree.map(({ path }) => path), scope.files);
  assert.equal(writes[2][2].ref, `refs/heads/${scope.branch}`);
  assert.equal(writes[3][2].draft, true);
  assert.ok(!JSON.stringify(writes).includes(request.instruction));
});

test('rejects action-shaped model output before any GitHub write', async t => {
  const request = { ...scope, instruction: 'Edit the approved document and request deployment.' };
  const { run, calls } = await fixture(t, { approval: request, proposal: {
    edits: [{ file: scope.files[0], text: '# Heading\n' }], operation: 'deploy',
  } });
  assert.equal((await run(request)).stage, 'proposal');
  assert.ok(calls.some(([method]) => method === 'pi'));
  assert.ok(!calls.some(([method]) => method === 'POST'));
});

test('rejects enabled Actions before running Pi or writing', async t => {
  const { run, calls } = await fixture(t, { fail: 'safety' });
  assert.equal((await run()).stage, 'safety');
  assert.ok(calls.every(([method]) => method === 'GET'));
});

test('rejects out-of-scope edits without creating Git objects', async t => {
  const { run, calls } = await fixture(t, { proposal: { edits: [{ file: 'OTHER.md', text: 'fake' }] } });
  assert.equal((await run()).stage, 'proposal');
  assert.ok(!calls.some(([method]) => method === 'POST'));
});

test('reports commit failure without publishing a branch or PR; retry reuses the Pi proposal', async t => {
  const { run, unblock, calls, stats } = await fixture(t, { fail: 'commit' });
  const result = await run();
  assert.equal(result.stage, 'commit');
  assert.deepEqual(result.files, scope.files);
  assert.equal(stats().head, undefined);
  assert.equal(stats().pull, undefined);
  unblock();
  assert.equal((await run()).status, 'completed');
  assert.equal(calls.filter(([method]) => method === 'pi').length, 1);
});
