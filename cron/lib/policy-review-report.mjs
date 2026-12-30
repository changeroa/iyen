import {readFile, writeFile} from 'node:fs/promises';
import {atomic, json} from '../../runtime/slack-common.mjs';
import {formatPolicyPrEvidence} from './policy-review-pr-evidence.mjs';

const line = value => value.replace(/\s+/g, ' ').trim().replace(/[&<>]/g,
  char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;'})[char]);

async function main([inputPath, draftPath, reportPath, outputPath, statePath, pendingPath, po]) {
  if ((await readFile(outputPath, 'utf8')).trim() !== 'NO_REPLY') throw new Error('unexpected_agent_output');
  const {targets, doneTickets, prEvidence} = await json(inputPath);
  const {items, notes: draftNotes} = await json(draftPath);
  if (!Array.isArray(items) || !Array.isArray(draftNotes) || !draftNotes.every(note => typeof note === 'string')) {
    throw new Error('invalid_policy_draft');
  }
  const ids = new Set();
  for (const item of items) {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(item.id ?? '') || typeof item.id !== 'string' || ids.has(item.id) ||
        !['A', 'B', 'C'].includes(item.kind) || ![item.title, item.proposal].every(text => typeof text === 'string' && text.trim()) ||
        !Array.isArray(item.evidence) || !item.evidence.length ||
        !item.evidence.every(ref => typeof ref === 'string' && ref.trim())) throw new Error('invalid_policy_item');
    ids.add(item.id);
  }
  for (const ticket of doneTickets) {
    if (!prEvidence.some(result => result.ticket === ticket)) {
      prEvidence.push({ticket, complete: false, scope: [], mergedPrs: [],
        unverified: [{range: ticket, reason: 'missing_pr_evidence'}]});
    }
  }
  const incomplete = prEvidence.some(result => result.complete !== true);
  const notes = [...draftNotes, ...prEvidence.map(result => formatPolicyPrEvidence(result).split('\n', 1)[0])];
  const now = new Date().toISOString();
  const prior = (await json(statePath, {})).posted ?? {};
  const fresh = items.filter(item => !Object.hasOwn(prior, item.id));
  if (fresh.length) {
    if (!/^[UW][A-Z0-9]+$/.test(po)) throw new Error('policy_po_unresolved');
    const heading = incomplete
      ? `확인된 제안 ${fresh.length}건 · 전체 후보 수 미확정`
      : `개선 후보 ${fresh.length}건`;
    const body = [`<@${po}> [정책 점검 · ${line(targets.join(', '))}] ${heading}`,
      ...fresh.map(item => `• (${item.kind}) ${line(item.title)} — ${line(item.proposal)} — ${item.evidence.map(line).join(' ')}`),
      'PO: 항목마다 Linear [개선후보] 티켓을 만들고, 회장님 결정이 필요한 것은 결정 대기 라벨을 붙여 주세요.',
    ].join('\n');
    if ([...body].length > 4000) throw new Error('policy_report_too_long');
    const pending = await json(pendingPath);
    await atomic(pendingPath, {...pending, posted: {...prior, ...Object.fromEntries(fresh.map(({id}) => [id, now]))}});
    await writeFile(outputPath, `${body}\n`);
  }
  await atomic(reportPath, {date: now, items, notes, prEvidence,
    reviewStatus: incomplete ? 'incomplete' : 'complete', candidateCount: incomplete ? null : items.length});
}

main(process.argv.slice(2)).catch(error => {
  console.error(`policy report: could not finalize output: ${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
});
