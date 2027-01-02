import {createHash} from 'node:crypto';
import {enqueue} from './inbox.mjs';
import {ROLES} from './roles.mjs';

// The id comes from the findings: a run stopped before it saved them as seen repeats the event, and the inbox refuses it.
export function enqueueFindings(findings, {config, dir} = {}) {
 if (!findings.length) return null;
 const id = createHash('sha256').update(findings.map(({key}) => key).sort().join('\n')).digest('hex').slice(0, 16);
 enqueue({source: 'overdue', id, owner: true, config, text: '[OVERDUE] 봇 확인 필요\n' + findings.map(({line}) => line).join('\n')}, dir);
 return id;
}

// IYEN-459: oracle-1's policy sync writes a line to alerts.jsonl after an hour without installing, and again every three
// hours. Each line has its own id, so each one is delivered once.
export function policySyncFindings(jsonl, now = Date.now()) {
 return jsonl.split('\n').flatMap(line => {
  let a;
  try { a = JSON.parse(line); } catch { return []; }
  return a?.to === 'iyen' && a.kind === 'policy_sync' && now - a.ts < 6 * 3600e3 ? [{key: `P${a.id}`, line: `POLICY_SYNC ${a.reason}`}] : [];
 });
}

// The roles of oracle-1's roles.json that roles.mjs lacks, or null when the file could not be read or understood.
export function missingRoles({ok, stdout}) {
 let roles;
 try { roles = JSON.parse(stdout).roles; } catch { return null; }
 if (!ok || !roles || typeof roles !== 'object' || Array.isArray(roles)) return null;
 return Object.keys(roles).filter(role => !ROLES.includes(role));
}
