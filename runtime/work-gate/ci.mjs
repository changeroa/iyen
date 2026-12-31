// Shared GitHub evidence for sync and the last step before a guarded merge. Never infer no-CI from elapsed time.
import {spawnSync} from 'node:child_process';

export function gh(...args) {
  const run = spawnSync('gh', args, {encoding: 'utf8', timeout: 20_000, maxBuffer: 32 << 20});
  if (run.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${String(run.stderr || run.error?.message).trim().slice(0, 200)}`);
  return JSON.parse(run.stdout);
}

// A name is not an identity: different workflows/events and queued reruns may share it. Keep every visible check.
export function checked(rollup) {
  if (!Array.isArray(rollup) || !rollup.length) return null;
  const states = rollup.map(c => c.state ?? (c.status === 'COMPLETED' ? c.conclusion : 'PENDING'));
  if (states.some(s => !['SUCCESS', 'NEUTRAL', 'SKIPPED', 'PENDING', 'EXPECTED'].includes(s))) return 'failure';
  return states.every(s => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(s)) ? 'success' : 'pending';
}

export const noCiGate = pr => `no-ci:${pr.baseRefName}:${pr.baseRefOid}`;
export function ciOf(repo, pr, acknowledgements = [], read = gh) {
  // Read every page; a successful front job does not imply its needs-dependent jobs or workflow have finished.
  const pages = read('api', `repos/${repo}/actions/runs?head_sha=${pr.headRefOid}&per_page=100`, '--paginate', '--slurp');
  if (!Array.isArray(pages) || pages.some(p => !Array.isArray(p.workflow_runs))) return 'pending';
  const runs = pages.flatMap(p => p.workflow_runs), latest = new Map();
  for (const r of runs) {
    if (r.head_sha !== pr.headRefOid || !r.workflow_id || !r.event || !r.head_branch || !Number.isSafeInteger(r.id) || !Number.isSafeInteger(r.run_number) || !Number.isSafeInteger(r.run_attempt)) return 'pending';
    const key = JSON.stringify([r.workflow_id, r.event, r.head_branch]);
    const held = latest.get(key);
    if (!held || r.run_number > held.run_number || (r.run_number === held.run_number && r.run_attempt > held.run_attempt)) latest.set(key, r);
    else if (r.run_number === held.run_number && r.run_attempt === held.run_attempt && r.id !== held.id) return 'pending';
  }
  const current = [...latest.values()];
  if (current.some(r => r.status !== 'completed')) return 'pending';
  if (current.some(r => r.conclusion !== 'success')) return 'failure';
  const checks = checked(pr.statusCheckRollup);
  if (checks) return checks;
  // A path-filtered PR needs a registered independent reviewer's scoped acknowledgement, even with no Actions runs.
  if (runs.length || pr.mergeable !== 'MERGEABLE' || !pr.baseRefName || !/^[a-f0-9]{40}$/.test(pr.baseRefOid ?? '')) return 'pending';
  return acknowledgements.some(a => a.change_id === `pr:${repo}#${pr.number}` && a.head_sha === pr.headRefOid && a.gate === noCiGate(pr)) ? 'none' : 'pending';
}

export function beforeMerge(job, work) {
  const pr = gh('pr', 'view', job.pr, '--repo', job.repo, '--json', 'number,state,headRefOid,baseRefName,baseRefOid,mergeable,statusCheckRollup');
  if (pr.state !== 'OPEN' || pr.headRefOid !== job.sha || pr.mergeable !== 'MERGEABLE') throw new Error('CI: PR state/head/base is not mergeable');
  const held = work('changes');
  if (held.error) throw new Error(`CI: ${held.error}`);
  const ci = ciOf(job.repo, pr, held.no_ci);
  if (!['success', 'none'].includes(ci)) throw new Error(`CI: ${ci}`);
}
