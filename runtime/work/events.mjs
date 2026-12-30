// Shared by what builds an event: a short hash for its key, a clean short text, and the names of this machine.
import {createHash} from 'node:crypto';
import {hostname} from 'node:os';

export const hash = (value, length = 16) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, length);
export const cut = (text, max) => Array.from(String(text).replaceAll('\0', '').replace(/\s+/g, ' ').trim()).slice(0, max).join('');
export const who = (cfg = {}) => ({actor: cfg.actor ?? 'iyen', receiver: cfg.receiver ?? 'receiver', node: cfg.node ?? hostname().toLowerCase()});
