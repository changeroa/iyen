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

// A role bot that hit its thread's turn limit says nothing more there until the lead acts.
export function cappedFindings(jsonl, now = Date.now()) {
 return jsonl.split('\n').flatMap(line => {
  let a;
  try { a = JSON.parse(line); } catch { return []; }
  return a?.to === 'iyen' && a.kind === 'capped' && now - a.ts < 6 * 3600e3
   ? [{key: `C${a.role}${a.key}`, line: `CAPPED ${a.role} ${a.key} 스레드 턴 상한에 걸려 그 봇이 더 답하지 않음`}] : [];
 });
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

// IYEN-476: every standing_alert (a refused caller, a standing window or worker that failed) has its own id, so each is
// delivered once. Lines written before `since`, the first run that read them, are left: they are not sent all at once.
export function standingFindings(jsonl, since) {
 return jsonl.split('\n').flatMap(line => {
  let a;
  try { a = JSON.parse(line); } catch { return []; }
  if (a?.to !== 'iyen' || a.kind !== 'standing_alert' || !(a.ts >= since)) return [];
  const where = a.key ? ` ${a.key}` : '';
  return [{key: `A${a.id}`, line: `STANDING_ALERT ${a.code} ${a.role}${where} ${String(a.reason).replace(/\s+/g, ' ').slice(0, 300)}`}];
 });
}

// The roles of oracle-1's roles.json that roles.mjs lacks, or null when the file could not be read or understood.
export function missingRoles({ok, stdout}) {
 let roles;
 try { roles = JSON.parse(stdout).roles; } catch { return null; }
 if (!ok || !roles || typeof roles !== 'object' || Array.isArray(roles)) return null;
 return Object.keys(roles).filter(role => !ROLES.includes(role));
}

/** always: what the new watch does not cover, so the switch does not silence it. record: true when it took the rest. */
export function deliverFindings({always, findings}, {record, config, dir}) {
 enqueueFindings(always, {config, dir});
 if (!record(findings.map(({key, line}) => ({key, text: line})))) enqueueFindings(findings, {config, dir});
}
