import {expect, test} from 'bun:test';
import {mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const cron = fileURLToPath(new URL('../', import.meta.url));
const job = 'policy-review-daily';
const ticket = 'IYEN-128';
const model = 'chatgpt-subscription/gpt-6.1-sol';
const partial = {ticket, complete: false, scope: ['IYENTeam/skillar'],
  unverified: [{range: 'IYENTeam/skillar merged PRs page 2', reason: 'permission_denied'}],
  mergedPrs: [{url: 'https://github.com/IYENTeam/skillar/pull/248', mergedAt: '2026-12-22T09:04:42Z',
    evidence: ['Linked GitHub issue https://github.com/IYENTeam/skillar/issues/247']}],
};
const item = {id: 'B-fixture', kind: 'B', title: 'Fixture', proposal: 'Proposed change', evidence: [partial.mergedPrs[0].url]};

test.each([
  {name: 'incomplete with a new proposal', evidence: [partial], items: [item], posts: true, status: 'incomplete', count: null},
  {name: 'incomplete without proposals', evidence: [partial], items: [], status: 'incomplete', count: null},
  {name: 'incomplete with only an already-posted proposal', evidence: [partial], items: [item], alreadyPosted: true, status: 'incomplete', count: null},
  {name: 'missing Done evidence', evidence: [], items: [], status: 'incomplete', count: null},
  {name: 'complete with zero proposals', evidence: [{...partial, complete: true, unverified: [], mergedPrs: []}], items: [], status: 'complete', count: 0},
])('run-job finalizes the report: $name', async ({evidence, items, posts, alreadyPosted, status, count}) => {
  const root = await mkdtemp(join(tmpdir(), 'policy-report-'));
  const dir = join(root, 'jobs', job);
  const state = join(root, 'state');
  const reportDir = join(root, 'reports');
  const gateState = join(state, `${job}.gate.json`);
  const message = join(root, 'message.json');
  const oldPosted = alreadyPosted ? {[item.id]: {ts: '100.123456'}} : {};
  const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
  try {
    await Promise.all([dir, state, join(root, 'bin')].map(d => mkdir(d, {recursive: true})));
    await symlink(join(cron, 'lib'), join(root, 'lib'));
    await writeFile(join(root, 'bin/node'), `#!/bin/bash\nexec ${JSON.stringify(process.execPath)} --bun "$@"\n`, {mode: 0o755});
    await writeFile(join(dir, 'job.env'), `TARGET=C0TEST\nCONFIRM_SLACK=1\nMODEL=${model}\nPOLICY_REVIEW_PO=U0TEST\n`);
    await writeFile(join(dir, 'prompt.md'), await readFile(join(cron, 'jobs', job, 'prompt.md')));
    await writeFile(gateState, JSON.stringify({posted: oldPosted}));
    await writeFile(join(dir, 'gate'), `#!/bin/bash
printf '%s\\n' '${JSON.stringify({targets: [ticket], doneTickets: [ticket], prEvidence: evidence})}' > "$POLICY_REVIEW_INPUT"
printf '%s\\n' '${JSON.stringify({seen: {done: true}, posted: oldPosted})}' > "$GATE_PENDING"
`, {mode: 0o755});
    await writeFile(join(root, 'omo'), `#!/bin/bash
printf '%s\\n' '${JSON.stringify({items, notes: []})}' > "$POLICY_REVIEW_DRAFT"
printf 'NO_REPLY\\n'
`, {mode: 0o755});
    await writeFile(join(state, 'model-selection.json'), JSON.stringify({verified: {[model]: Date.now()}, blocks: {}}));
    await writeFile(join(state, `${job}.alert`), '9999999999\n');
    const token = join(root, 'token');
    await writeFile(token, 'fake-token');
    await writeFile(join(root, 'config.json'), JSON.stringify({userSecret: 'policy-token', tokenFiles: {'policy-token': token}}));
    const preload = join(root, 'slack.mjs');
    await writeFile(preload, `
import {writeFile} from 'node:fs/promises';
globalThis.fetch = async (url, opts) => {
  if (new URL(url).pathname !== '/api/chat.postMessage') throw new Error('unexpected Slack call');
  await writeFile(${JSON.stringify(message)}, opts.body, {flag: 'wx'});
  return Response.json({ok: true, channel: 'C0TEST', ts: '123.456789'});
};`);
    const env = {...process.env, DORI_CRON_ROOT: root, DORI_OMO_BIN: join(root, 'omo'), POLICY_REVIEW_REPORT_DIR: reportDir,
      DORI_SLACK_CONFIG: join(root, 'config.json'), IYEN_PRIVATE_DIR: join(root, 'absent'), BUN_OPTIONS: `--preload ${preload}`};
    const child = Bun.spawn(['/bin/bash', join(cron, 'bin/run-job'), job], {env, stderr: 'inherit'});
    const code = await child.exited;
    expect(await readJson(join(state, `${job}.last.json`))).toMatchObject({status: 'ok', ts: posts ? ['123.456789'] : []});
    expect(code).toBe(0);
    const files = await readdir(reportDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{4}\.json$/);
    const report = await readJson(join(reportDir, files[0]));
    expect(report).toMatchObject({reviewStatus: status, candidateCount: count, items});
    expect(report.prEvidence).toEqual(evidence.length ? evidence : [{ticket, complete: false, scope: [], mergedPrs: [],
      unverified: [{range: ticket, reason: 'missing_pr_evidence'}]}]);
    expect(report.notes).toEqual([status === 'incomplete' ? 'IYEN-128: 조회 불완전' : 'IYEN-128: 조회 완료 · 병합 PR 0건']);
    const checkpoint = await readJson(gateState);
    expect(checkpoint.seen.done).toBe(true);
    if (posts) {
      const {text} = await readJson(message);
      expect(text.split('\n')[0]).toBe('<@U0TEST> [정책 점검 · IYEN-128] 확인된 제안 1건 · 전체 후보 수 미확정');
      expect(text).toContain(item.evidence[0]);
      expect(checkpoint.posted[item.id].ts).toBe('123.456789');
    } else {
      await expect(readFile(message)).rejects.toMatchObject({code: 'ENOENT'});
      expect(checkpoint.posted).toEqual(oldPosted);
    }
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
