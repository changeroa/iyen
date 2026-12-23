import { isDeepStrictEqual } from 'node:util';
import { validText } from './request.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const repository = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_.-]{0,99}$/;
const document = /^(?:docs\/(?:[A-Za-z0-9_-]+\/)*)?[A-Za-z0-9_-]+\.md$/;

const denialReasons = Object.freeze({
  invalid_request: 'Invalid document write request fields.',
  unsupported_operation: 'Unsupported operation: only document edits are allowed.',
  repository_out_of_scope: 'Repository is outside the allowed write scope.',
  branch_out_of_scope: 'Branch is outside the allowed write scope.',
  files_out_of_scope: 'Files are outside the allowed document scope.',
  approval_missing: 'No explicit approval for this task.',
  approval_mismatch: 'The request does not match its explicit approval.',
  write_configuration: 'The local write configuration or approval could not be verified.',
});

export class WriteDenial extends Error {
  constructor(code) {
    super(denialReasons[code]);
    this.code = code;
  }
}

function hasOnlyKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function parseWriteRequest(value) {
  if (!hasOnlyKeys(value, ['id', 'operation', 'repo', 'base', 'baseCommit', 'branch', 'files', 'instruction'])) {
    throw new WriteDenial('invalid_request');
  }
  const { id, operation, repo, base, baseCommit, branch, files, instruction } = value;
  if (operation !== 'edit-documents') throw new WriteDenial('unsupported_operation');
  if (typeof id !== 'string' || !uuid.test(id) || !validText(instruction, 2000) || instruction.includes('\0')) {
    throw new WriteDenial('invalid_request');
  }
  if (typeof repo !== 'string' || !repository.test(repo)) throw new WriteDenial('repository_out_of_scope');
  if (typeof base !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(base) ||
      typeof baseCommit !== 'string' || !/^[0-9a-f]{40}$/.test(baseCommit) || branch !== `iyen-pi/${id}`) {
    throw new WriteDenial('branch_out_of_scope');
  }
  if (!Array.isArray(files) || files.length < 1 || files.length > 8 ||
      ![...files].every((file) => typeof file === 'string' && file.length <= 240 && document.test(file)) ||
      new Set(files.map((file) => file.toLowerCase())).size !== files.length) throw new WriteDenial('files_out_of_scope');
  return { id, operation, repo, base, baseCommit, branch, files: [...files].sort(), instruction };
}

// Only compare against approval and policy loaded separately from trusted local state.
export function authorizeWrite(request, approvedRequest, policy) {
  const scope = parseWriteRequest(request);
  if (!(policy instanceof Map)) throw new WriteDenial('write_configuration');
  if (!policy.has(scope.repo)) throw new WriteDenial('repository_out_of_scope');
  if (policy.get(scope.repo) !== scope.base) throw new WriteDenial('branch_out_of_scope');
  if (approvedRequest == null) throw new WriteDenial('approval_missing');
  let approved;
  try { approved = parseWriteRequest(approvedRequest); }
  catch { throw new WriteDenial('write_configuration'); }
  if (!isDeepStrictEqual(scope, approved)) throw new WriteDenial('approval_mismatch');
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
