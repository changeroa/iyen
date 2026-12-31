import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

const script = join(import.meta.dirname, 'pendant-reply.mjs');

async function receiver(t, status, tokens = {spdy: 'test-token'}) {
  const home = mkdtempSync(join(tmpdir(), 'pr-'));
  for (const [dir, token] of Object.entries(tokens)) {
    mkdirSync(join(home, '.config', dir), {recursive: true});
    writeFileSync(join(home, '.config', dir, 'calls.token'), token + '\n');
  }
  writeFileSync(join(home, 'telegram.json'), '{}');
  const got = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => { got.push([req.method, req.url, req.headers.authorization, JSON.parse(body)]); res.writeHead(status).end('{}'); });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.close(); rmSync(home, {recursive: true, force: true}); });
  const send = (...args) => new Promise(resolve => execFile(process.execPath, [script, ...args],
    {env: {...process.env, HOME: home, DORI_TELEGRAM_CONFIG: join(home, 'telegram.json'), PENDANT_BASE: `http://127.0.0.1:${server.address().port}`}},
    (error, stdout) => resolve({code: error?.code ?? 0, stdout})));
  return {got, send};
}

test('the words go to the call once, with the token that answers calls', async t => {
  const {got, send} = await receiver(t, 200);
  assert.deepEqual(await send('call-1', '일곱 시에 회의가 있어요'), {code: 0, stdout: 'SENT call-1\n'});
  assert.deepEqual(got, [['POST', '/v1/calls/reply', 'Bearer test-token', {id: 'call-1', text: '일곱 시에 회의가 있어요'}]]);
});

test('the token is read from the old folder until the new one exists, and the new one wins', async t => {
  for (const [tokens, used] of [[{memoryown: 'old'}, 'old'], [{memoryown: 'old', spdy: 'new'}, 'new']]) {
    const {got, send} = await receiver(t, 200, tokens);
    assert.equal((await send('call-1', '답')).code, 0);
    assert.equal(got[0][2], `Bearer ${used}`);
  }
});

test('a refusal says why and is not sent again', async t => {
  const {got, send} = await receiver(t, 410);
  assert.deepEqual(await send('call-1', '늦은 답'), {code: 1, stdout: 'NOT_SENT 부름에서 5분이 지남\n'});
  assert.equal(got.length, 1);
});

test('without words nothing is sent', async t => {
  const {got, send} = await receiver(t, 200);
  assert.equal((await send('call-1')).code, 1);
  assert.equal(got.length, 0);
});
