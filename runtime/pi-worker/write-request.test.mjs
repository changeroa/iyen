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
  assert.throws(() => authorizeWrite(request, null, policy), { code: 'approval_missing' });
  assert.throws(() => authorizeWrite({ ...request, instruction: 'Different change.' }, approval, policy), { code: 'approval_mismatch' });
  assert.throws(() => authorizeWrite({ ...request, baseCommit: 'b'.repeat(40) }, approval, policy), { code: 'approval_mismatch' });
  assert.throws(() => authorizeWrite({ ...request, repo: 'example/other' }, request, policy), { code: 'repository_out_of_scope' });
  assert.throws(() => authorizeWrite({ ...request, base: 'release' }, request, policy), { code: 'branch_out_of_scope' });
});

test('rejects other operations, branches, and paths at the contract boundary', () => {
  for (const operation of ['merge', 'deploy', 'spend', 'read-secret']) {
    assert.throws(() => parseWriteRequest({ ...request, operation }), { code: 'unsupported_operation' });
  }
  for (const files of [['.github/workflows/test.yml'], ['../guide.md'], ['.env'], ['docs/guide.md\n'], ['README.md', 'readme.md']]) {
    assert.throws(() => parseWriteRequest({ ...request, files }), { code: 'files_out_of_scope' });
  }
  assert.throws(() => parseWriteRequest({ ...request, branch: 'main' }), { code: 'branch_out_of_scope' });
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
