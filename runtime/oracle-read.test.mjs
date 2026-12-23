import test from 'node:test';
import assert from 'node:assert/strict';
import {readBounded} from './oracle-read.mjs';

const node = script => [process.execPath, '-e', script];

test('a command that never exits is killed and its partial output dropped', {timeout: 10_000}, async () => {
 const hung = node('process.stdout.write("{\\"role\\":"); setInterval(() => {}, 1000)');
 assert.deepEqual(await readBounded(hung, 500), {ok: false, stdout: ''});
});

test('a finished command returns its output and a failed one returns none', async () => {
 assert.deepEqual(await readBounded(node('console.log("완료")')), {ok: true, stdout: '완료\n'});
 assert.deepEqual(await readBounded(node('console.log("partial"); process.exitCode = 3')), {ok: false, stdout: ''});
});
