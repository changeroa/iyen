import {expect, test} from 'bun:test';
import {mkdtemp, mkdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const cron = fileURLToPath(new URL('../', import.meta.url));

test('run-job reports JOB_FAILED on lost Slack response, then recovers ts without replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'policy-review-runner-'));
  const job = 'policy';
  const dir = join(root, 'jobs', job);
  const state = join(root, 'state');
  const status = join(state, `${job}.last.json`);
  const message = join(root, 'message.json');
  const ts = '1797672882.904879';
  try {
    await Promise.all([dir, state, join(root, 'bin')].map(d => mkdir(d, {recursive: true})));
    await symlink(join(cron, 'lib'), join(root, 'lib'));
    await writeFile(join(root, 'bin/node'), `#!/bin/bash\nexec ${JSON.stringify(process.execPath)} --bun "$@"\n`, {mode: 0o755});
    await writeFile(join(dir, 'job.env'), 'KIND=static\nTARGET=C0TEST\nCONFIRM_SLACK=1\n');
    await writeFile(join(dir, 'message.txt'), 'Policy report');
    await writeFile(join(dir, 'gate'), `#!/bin/bash
[ -f "$GATE_STATE" ] && exit 10
printf '%s\\n' '{"posted":{"item":"2026-12-19T10:00:00Z"}}' > "$GATE_PENDING"
`, {mode: 0o755});
    await writeFile(join(state, `${job}.alert`), '9999999999\n');
    await writeFile(join(root, 'token'), 'fake-token');
    await writeFile(join(root, 'config.json'), JSON.stringify({tokenFiles: {userSecret: join(root, 'token')}}));
    await writeFile(join(root, 'slack.mjs'), `
import {readFile,writeFile} from 'node:fs/promises';
globalThis.fetch=async (url, opts)=>{
  switch(new URL(url).pathname){
    case '/api/chat.postMessage':
      await writeFile(${JSON.stringify(message)},JSON.stringify({ts:'${ts}',metadata:JSON.parse(opts.body).metadata}),{flag:'wx'});
      throw new Error('simulated lost response');
    case '/api/conversations.history':
      if (process.env.TEST_HISTORY === 'error') throw new Error('simulated history failure');
      return Response.json({ok:true,messages:process.env.TEST_HISTORY === 'empty' ? [] : [JSON.parse(await readFile(${JSON.stringify(message)},'utf8'))]});
    default: throw new Error('unexpected call');
  }
};`);
    const run = async (history = 'found') => {
      const env = {...process.env, TEST_HISTORY: history, DORI_CRON_ROOT: root, DORI_SLACK_CONFIG: join(root, 'config.json'),
        IYEN_PRIVATE_DIR: join(root, 'absent'), BUN_OPTIONS: `--preload ${join(root, 'slack.mjs')}`};
      const child = Bun.spawn(['/bin/bash', join(cron, 'bin/run-job'), job], {env, stderr: 'inherit'});
      return {code: await child.exited, last: JSON.parse(await readFile(status, 'utf8'))};
    };
    for (const history of ['found', 'error', 'empty']) {
      expect(await run(history)).toMatchObject({code: 1, last: {status: 'fail', detail: 'JOB_FAILED: delivery_unknown', reason: 'delivery_unknown'}});
      await expect(readFile(join(state, `${job}.gate.json`))).rejects.toThrow();
    }
    const recovered = await run();
    expect(recovered).toMatchObject({code: 0, last: {status: 'ok', ts: [ts]}});
    expect(recovered.last).not.toHaveProperty('reason');
    const gate = JSON.parse(await readFile(join(state, `${job}.gate.json`), 'utf8'));
    expect(gate.posted.item.ts).toBe(ts);
    expect(await run()).toMatchObject({code: 0, last: {status: 'skip'}});
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
