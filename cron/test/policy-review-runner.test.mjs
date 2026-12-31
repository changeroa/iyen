import {expect, test} from 'bun:test';
import {mkdtemp, mkdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const cron = fileURLToPath(new URL('../', import.meta.url));

test.each([['delayed', 'omo', 'verified'], ['rejected', 'omo', 'verified'], ['missing token', 'omo', 'verified'],
  ['rejected', 'pi', 'verified'], ['missing token', 'pi', 'verified'],
  ['rejected', 'pi', 'unknown'], ['missing token', 'pi', 'unknown']])('run-job confirms exactly one Slack post after %s on %s with %s probe', async (scenario, engine, availability) => {
  const root = await mkdtemp(join(tmpdir(), 'policy-review-runner-'));
  const job = 'policy';
  const dir = join(root, 'jobs', job);
  const state = join(root, 'state');
  const status = join(state, `${job}.last.json`);
  const message = join(root, 'message.json');
  const outbox = join(state, `${job}.slack-outbox.json`);
  const tokenFile = join(root, 'token');
  const apiCalls = join(root, 'api-calls');
  const startedAt = Date.now() - 10_800_000;
  const ts = ((startedAt + 10_800_000 - 1000) / 1000).toFixed(6);
  const boundary = (Number(ts) + 0.1).toFixed(6);
  const canary = 'never-log-private-data';
  const report = 'Policy report with a private body marker';
  const model = 'chatgpt-subscription/gpt-6.1-sol';
  try {
    await Promise.all([dir, state, join(root, 'bin')].map(d => mkdir(d, {recursive: true})));
    await symlink(join(cron, 'lib'), join(root, 'lib'));
    await writeFile(join(root, 'bin/node'), `#!/bin/bash\nexec ${JSON.stringify(process.execPath)} --bun "$@"\n`, {mode: 0o755});
    const kind = scenario === 'delayed' ? 'static' : 'agent';
    await writeFile(join(dir, 'job.env'), `KIND=${kind}\nTARGET=C0TEST\nCONFIRM_SLACK=1\nMODEL=${model}\n`);
    await writeFile(join(dir, 'message.txt'), `${report}\n`);
    await writeFile(join(dir, 'prompt.md'), 'Generate the policy report.');
    await mkdir(join(state, 'pi'));
    await writeFile(join(state, `${job}.engine`), engine);
    const selectedModel = engine === 'pi' ? model.replace('chatgpt-subscription/', 'openai-codex/') : model;
    const selectionFile = join(state, engine === 'pi' ? 'pi/model-selection.json' : 'model-selection.json');
    await writeFile(selectionFile, JSON.stringify({verified: availability === 'verified' ? {[selectedModel]: Date.now()} : {}, blocks: {}}));
    await writeFile(join(root, engine), `#!/bin/bash\nprintf '%s\\n' ${JSON.stringify(report)}\n`, {mode: 0o755});
    await writeFile(join(dir, 'gate'), `#!/bin/bash
[ -f "$GATE_STATE" ] && exit 10
printf '%s\\n' '{"posted":{"item":"2026-12-19T10:00:00Z"}}' > "$GATE_PENDING"
`, {mode: 0o755});
    if (scenario !== 'missing token') {
      await writeFile(join(state, `${job}.alert`), '9999999999\n');
      await writeFile(tokenFile, `fake-token-${canary}`);
    }
    await writeFile(join(root, 'config.json'), JSON.stringify({userSecret: 'policy-token', tokenFiles: {'policy-token': tokenFile}}));
    await writeFile(join(root, 'slack.mjs'), `
import {appendFile,readFile,writeFile} from 'node:fs/promises';
if (process.env.TEST_MODE === 'lost') Date.now = () => ${startedAt};
const message = ${JSON.stringify(message)};
globalThis.fetch=async (url, opts)=>{
  const {pathname, searchParams} = new URL(url);
  await appendFile(${JSON.stringify(apiCalls)}, pathname + '\\n');
  if (opts.headers.Authorization !== ${JSON.stringify(`Bearer fake-token-${canary}`)}) throw new Error('unexpected token');
  switch(pathname){
    case '/api/chat.postMessage': {
      if (JSON.parse(opts.body).text !== ${JSON.stringify(report)}) throw new Error('unexpected report text');
      if (process.env.TEST_MODE === 'reject') return Response.json({ok:false,error:'not_in_channel',detail:opts.body});
      await writeFile(message,JSON.stringify({ts:'${ts}',metadata:JSON.parse(opts.body).metadata}),{flag:'wx'});
      if (process.env.TEST_MODE === 'lost') return new Response(opts.body, {status:502});
      return Response.json({ok:true,channel:'C0TEST',ts:'${ts}'});
    }
    case '/api/conversations.history': {
      if (process.env.TEST_MODE === 'error') return Response.json({ok:false,error:'${canary}'}, {status:503});
      if (process.env.TEST_MODE === 'empty') return Response.json({ok:true,messages:[]});
      if (process.env.TEST_MODE !== 'found') throw new Error('unexpected history read');
      const posted = JSON.parse(await readFile(message,'utf8'));
      const oldest = Number(searchParams.get('oldest'));
      const latest = Number(searchParams.get('latest'));
      if (!(oldest < Number(posted.ts) && Number(posted.ts) < latest) || searchParams.get('include_all_metadata') !== 'true') {
        return Response.json({ok:true,messages:[]});
      }
      if (latest !== Number('${boundary}')) return Response.json({ok:true,has_more:true,messages:[{ts:'${boundary}'}]});
      return Response.json({ok:true,messages:[posted]});
    }
    default: throw new Error('unexpected call');
  }
};`);
    const run = async (mode = 'found') => {
      const env = {...process.env, TEST_MODE: mode, DORI_CRON_ROOT: root, DORI_OMO_BIN: join(root, 'omo'), DORI_PI_AGENT_BIN: join(root, 'pi'), DORI_SLACK_CONFIG: join(root, 'config.json'),
        IYEN_PRIVATE_DIR: join(root, 'absent'), BUN_OPTIONS: `--preload ${join(root, 'slack.mjs')}`};
      const child = Bun.spawn(['/bin/bash', join(cron, 'bin/run-job'), job], {env, stderr: 'inherit'});
      return {code: await child.exited, last: JSON.parse(await readFile(status, 'utf8'))};
    };
    if (scenario === 'delayed') {
      for (const [mode, diagnostic] of [['lost', 'chat.postMessage http_status=502'],
        ['error', 'conversations.history http_status=503'], ['empty', null]]) {
        const failed = await run(mode);
        expect(failed).toMatchObject({code: 1, last: {status: 'fail', detail: 'JOB_FAILED: delivery_unknown', reason: 'delivery_unknown'}});
        const log = await readFile(failed.last.log, 'utf8');
        if (diagnostic) expect(log).toContain(diagnostic);
        expect(log).not.toContain(canary);
        expect(log).not.toContain(report);
        await expect(readFile(join(state, `${job}.gate.json`))).rejects.toThrow();
      }
    } else if (scenario === 'rejected') {
      const failed = await run('reject');
      expect(failed).toMatchObject({code: 1, last: {status: 'fail'}});
      expect(failed.last).not.toHaveProperty('reason');
      const log = await readFile(failed.last.log, 'utf8');
      expect(log).toContain('chat.postMessage http_status=200 slack_error=not_in_channel');
      expect(log).not.toContain(canary);
      expect(log).not.toContain(report);
      await expect(readFile(message)).rejects.toThrow();
    } else {
      const failed = await run();
      expect(failed).toMatchObject({code: 1, last: {status: 'fail', detail: 'JOB_FAILED: secret_unavailable', reason: 'secret_unavailable', ts: []}});
      const log = await readFile(failed.last.log, 'utf8');
      expect(log).toContain('JOB_FAILED: secret_unavailable');
      expect(log).not.toContain('delivery_unknown');
      expect(log).not.toContain(report);
      expect(log).not.toContain(canary);
      for (const file of [apiCalls, outbox, message, join(state, `${job}.gate.json`)]) {
        await expect(readFile(file)).rejects.toMatchObject({code: 'ENOENT'});
      }
      expect(await Array.fromAsync(new Bun.Glob('*.alert').scan({cwd: join(root, 'logs', job)}))).toEqual([]);
      await writeFile(tokenFile, `fake-token-${canary}`);
    }
    if (availability === 'unknown') {
      const selection = JSON.parse(await readFile(selectionFile, 'utf8'));
      expect(selection.blocks).toEqual({});
      expect(selection.verified[selectedModel]).toBeUndefined();
      expect(selection.probeUnknown[selectedModel].cause).toBe('probe_failed');
      expect(JSON.stringify(selection)).not.toContain(report);
    }
    const recovered = await run(scenario === 'delayed' ? 'found' : 'retry');
    expect(recovered).toMatchObject({code: 0, last: {status: 'ok', ts: [ts]}});
    expect(recovered.last).not.toHaveProperty('reason');
    const gate = JSON.parse(await readFile(join(state, `${job}.gate.json`), 'utf8'));
    expect(gate.posted.item.ts).toBe(ts);
    expect(await run()).toMatchObject({code: 0, last: {status: 'skip'}});
    if (scenario === 'missing token') expect(await readFile(apiCalls, 'utf8')).toBe('/api/chat.postMessage\n');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
