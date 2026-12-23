import {createHash} from 'node:crypto';
import {enqueue} from './inbox.mjs';

// The id comes from the findings: a run stopped before it saved them as seen repeats the event, and the inbox refuses it.
export function enqueueFindings(findings, {config, dir} = {}) {
 if (!findings.length) return null;
 const id = createHash('sha256').update(findings.map(({key}) => key).sort().join('\n')).digest('hex').slice(0, 16);
 enqueue({source: 'overdue', id, owner: true, config, text: '[OVERDUE] 봇 확인 필요\n' + findings.map(({line}) => line).join('\n')}, dir);
 return id;
}
