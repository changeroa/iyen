import { isDeepStrictEqual } from 'node:util';
import { validText } from './request.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const repository = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_.-]{0,99}$/;
const document = /^(?:docs\/(?:[A-Za-z0-9_-]+\/)*)?[A-Za-z0-9_-]+\.md$/;

function hasOnlyKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function parseWriteRequest(value) {
  if (!hasOnlyKeys(value, ['id', 'operation', 'repo', 'base', 'baseCommit', 'branch', 'files', 'instruction'])) {
    throw new Error('Invalid write request fields');
  }
  const { id, operation, repo, base, baseCommit, branch, files, instruction } = value;
  if (typeof id !== 'string' || !uuid.test(id) || operation !== 'edit-documents' ||
      typeof repo !== 'string' || !repository.test(repo) ||
      typeof base !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(base) ||
      typeof baseCommit !== 'string' || !/^[0-9a-f]{40}$/.test(baseCommit) || branch !== `iyen-pi/${id}` ||
      !Array.isArray(files) || files.length < 1 || files.length > 8 ||
      ![...files].every((file) => typeof file === 'string' && file.length <= 240 && document.test(file)) ||
      new Set(files.map((file) => file.toLowerCase())).size !== files.length ||
      !validText(instruction, 2000) || instruction.includes('\0')) {
    throw new Error('Invalid document write scope');
  }
  return { id, operation, repo, base, baseCommit, branch, files: [...files].sort(), instruction };
}

// Only compare against approval and policy loaded separately from trusted local state.
export function authorizeWrite(request, approvedRequest, policy) {
  const scope = parseWriteRequest(request);
  if (!approvedRequest || !isDeepStrictEqual(scope, parseWriteRequest(approvedRequest))) {
    throw new Error('Write was not explicitly approved for this task ID and scope');
  }
  if (!(policy instanceof Map) || policy.get(scope.repo) !== scope.base) {
    throw new Error('Repository and base branch are not enabled for document writes');
  }
  return scope;
}

export function parseDocumentEdits(value, allowedFiles) {
  if (!hasOnlyKeys(value, ['edits']) || !Array.isArray(value.edits) ||
      !value.edits.length || value.edits.length > allowedFiles.length) {
    throw new Error('Invalid document edits');
  }
  let bytes = 0;
  const edits = new Map();
  for (const edit of value.edits) {
    if (!hasOnlyKeys(edit, ['file', 'text']) || !allowedFiles.includes(edit.file) || edits.has(edit.file) ||
        typeof edit.text !== 'string' || edit.text.includes('\0')) {
      throw new Error('Edit is outside the approved document scope');
    }
    bytes += Buffer.byteLength(edit.text);
    if (bytes > 48 * 1024) throw new Error('Document edits exceed the byte limit');
    edits.set(edit.file, edit.text);
  }
  return edits;
}
