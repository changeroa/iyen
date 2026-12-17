// Removes sensitive details from text the DUI board shows (owner decision 2026-12-17: private-thread requests may be
// shown once secrets, personal information and customer-internal details are taken out). Every match becomes [가림].
// Customer-internal terms come from a local list so new names can be added without a code change.
import {readFile} from 'node:fs/promises';
import {joinPoint} from './aspects/index.mjs';

export const MASK = '[가림]';
export const TERMS_FILE = '/Users/iyen/.dori/state/dui-now/redact-terms.json';

const patterns = [
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b[a-f0-9]{32,}\b/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /\b\d{6}-[1-4]\d{6}\b/g,
  /\b\d{4}[- ]\d{4}[- ]\d{4}[- ]\d{4}\b/g,
  /(?:\+82[- ]?|\b0)1[016789][- ]?\d{3,4}[- ]?\d{4}\b/g,
  /\b0(?:2|[3-6][1-5])[- ]?\d{3,4}[- ]?\d{4}\b/g,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
];
// An account number is a dash-joined run of digit groups with at least ten digits, so dates (2026-12-17) stay.
const account = /\b\d{2,6}(?:-\d{2,8}){2,3}\b/g;
const secretParam = /([?&](?:token|key|secret|sig|signature|password|code|auth)=)[^&\s#]+/gi;

export async function loadTerms(file = TERMS_FILE) {
  const raw = await readFile(file, 'utf8').catch(error => error.code === 'ENOENT' ? '[]' : Promise.reject(error));
  const list = JSON.parse(raw);
  if (!Array.isArray(list) || list.some(t => typeof t !== 'string' || !t.trim())) throw new Error('redact_terms_invalid');
  return list.map(t => t.trim());
}

export const redact = joinPoint('redact', (text, terms = []) => maskText(text, terms));
function maskText(text, terms) {
  if (typeof text !== 'string') return text;
  let out = text.replace(secretParam, `$1${MASK}`);
  for (const p of patterns) out = out.replace(p, MASK);
  out = out.replace(account, m => m.replace(/\D/g, '').length >= 10 ? MASK : m);
  for (const term of terms) out = out.split(term).join(MASK);
  return out;
}

// Applies redact to every string in a board item except identifiers and links the board needs to work.
const keep = new Set(['kind', 'id', 'url', 'at', 'when', 'state', 'status', 'rec', 'chosen', 'key', 'src', 'private']);
export function redactDeep(value, terms = [], name = '') {
  if (typeof value === 'string') return keep.has(name) ? value : redact(value, terms);
  if (Array.isArray(value)) return value.map(v => redactDeep(v, terms, name));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, terms, k)]));
  return value;
}
