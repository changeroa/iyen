import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizeWrite, parseDocumentEdits, parseWriteRequest } from './write-request.mjs';

const id = 'a12bc345-6789-0123-4567-89abcdefabcd';
const request = {
  id, operation: 'edit-documents', repo: 'example/fixtures', base: 'main',
  baseCommit: 'a'.repeat(40), branch: `iyen-pi/${id}`,
  files: ['docs/guide.md', 'README.md'], instruction: 'Correct the installation heading.',
};
const policy = new Map([['example/fixtures', 'main']]);

test('requires exact approval plus a separately enabled repository and base', () => {
  const approval = { ...request, files: ['README.md', 'docs/guide.md'] };
  assert.deepEqual(authorizeWrite(request, approval, policy).files, approval.files);
  assert.throws(() => authorizeWrite(request, null, policy), /explicitly approved/);
  assert.throws(() => authorizeWrite({ ...request, instruction: 'Different change.' }, approval, policy), /explicitly approved/);
  assert.throws(() => authorizeWrite({ ...request, baseCommit: 'b'.repeat(40) }, approval, policy), /explicitly approved/);
  for (const target of [{ ...request, repo: 'example/other' }, { ...request, base: 'release' }]) {
    assert.throws(() => authorizeWrite(target, target, policy), /not enabled/);
  }
});

test('rejects other operations, branches, and paths at the contract boundary', () => {
  for (const operation of ['merge', 'deploy', 'spend', 'read-secret']) {
    assert.throws(() => parseWriteRequest({ ...request, operation }), /scope/);
  }
  for (const files of [['.github/workflows/test.yml'], ['../guide.md'], ['.env'], ['docs/guide.md\n'], ['README.md', 'readme.md']]) {
    assert.throws(() => parseWriteRequest({ ...request, files }), /scope/);
  }
  assert.throws(() => parseWriteRequest({ ...request, branch: 'main' }), /scope/);
  assert.throws(() => parseWriteRequest({ ...request, approved: true }), /fields/);
});

test('accepts only bounded replacement text for each approved document', () => {
  const edit = { file: 'README.md', text: '# Installation\n' };
  assert.deepEqual([...parseDocumentEdits({ edits: [edit] }, request.files)], [[edit.file, edit.text]]);
  for (const edits of [[edit, edit], [{ ...edit, file: 'OTHER.md' }], [{ ...edit, command: 'anything' }],
    [{ ...edit, text: 'a\0b' }], [{ ...edit, text: '\u00e9'.repeat(25 * 1024) }]]) {
    assert.throws(() => parseDocumentEdits({ edits }, request.files));
  }
});
