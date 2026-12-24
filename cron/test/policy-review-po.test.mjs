// The job names the PO bot by role. A role table made for this test proves the lookup without the machine's own table.
import {expect, test} from 'bun:test';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const render = roles => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-po-'));
  try {
    mkdirSync(join(dir, 'identity'));
    writeFileSync(join(dir, 'identity/people.json'), JSON.stringify({roles}));
    const file = join(import.meta.dir, '../jobs/policy-review-daily/job.env');
    const {stdout} = Bun.spawnSync(['node', join(import.meta.dir, '../lib/jobs.mjs'), 'render', file], {env: {...process.env, IYEN_PRIVATE_DIR: dir}});
    return stdout.toString().match(/^POLICY_REVIEW_PO='(.*)'$/m)[1];
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
};

test('@po becomes the PO bot of the role table in use', () => {
  expect(render({po: {slack: 'U0FIXTUREPO'}, 'bot-pm': {slack: 'U0OTHER'}})).toBe('U0FIXTUREPO');
});
test('without a po role the name stays visible instead of turning into someone else', () => {
  expect(render({'bot-pm': {slack: 'U0OTHER'}})).toBe('{{@po:slack}}');
});
