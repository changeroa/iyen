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
  const states = rollup.map(c => c.status ? (c.status === 'COMPLETED' ? c.conclusion : 'PENDING') : c.state ?? 'PENDING');
  if (states.some(s => !['SUCCESS', 'NEUTRAL', 'SKIPPED', 'PENDING', 'EXPECTED'].includes(s))) return 'failure';
  return states.every(s => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(s)) ? 'success' : 'pending';
}

export const noCiGate = pr => `no-ci:${pr.baseRefName}:${pr.baseRefOid}`;
export function ciOf(repo, pr, acknowledgements = [], read = gh, policy) {
  // Read every page; a successful front job does not imply its needs-dependent jobs or workflow have finished.
  const pages = read('api', `repos/${repo}/actions/runs?head_sha=${pr.headRefOid}&per_page=100`, '--paginate', '--slurp');
  if (!Array.isArray(pages) || pages.some(p => !Array.isArray(p.workflow_runs))) return 'pending';
  const runs = pages.flatMap(p => p.workflow_runs), latest = new Map();
  if (!pages.length || pages.some(p => !Number.isSafeInteger(p.total_count) || p.total_count !== runs.length)) return 'pending';
  if (new Set(runs.map(r => r.id)).size !== runs.length) return 'pending';
  const keyOf = r => JSON.stringify([r.workflow_id, r.event, r.head_branch]);
  for (const r of runs) {
    if (r.head_sha !== pr.headRefOid || typeof r.event !== 'string' || !r.event || typeof r.head_branch !== 'string' || !r.head_branch || ![r.workflow_id, r.id, r.run_number, r.run_attempt].every(n => Number.isSafeInteger(n) && n > 0)) return 'pending';
    const key = keyOf(r);
    const held = latest.get(key);
    if (!held || r.run_number > held.run_number || (r.run_number === held.run_number && r.run_attempt > held.run_attempt)) latest.set(key, r);
    else if (r.run_number === held.run_number && r.run_attempt === held.run_attempt && r.id !== held.id) return 'pending';
  }
  const current = [...latest.values()];
  if (current.some(r => r.status !== 'completed')) return 'pending';
  if (current.some(r => r.conclusion !== 'success')) return 'failure';
  if (!Array.isArray(pr.statusCheckRollup)) return 'pending';
  const visible = [];
  for (const check of pr.statusCheckRollup ?? []) {
    const match = /\/actions\/runs\/(\d+)(?:\/|$)/.exec(check.detailsUrl ?? '');
    if (match) {
      const run = runs.find(r => String(r.id) === match[1]);
      if (!run) return 'pending'; // a visible Actions check is evidence of a run, even if the API omitted it
      const newest = latest.get(keyOf(run));
      // Ignore an older check only with proof that the same workflow/event/branch has a newer successful run.
      if (newest.id !== run.id && newest.run_number > run.run_number) continue;
    } else if ((check.status || check.__typename === 'CheckRun') && !current.length) return 'pending';
    visible.push(check);
  }
  const checks = checked(visible);
  if (checks) return checks;
  if (runs.length || pr.mergeable !== 'MERGEABLE') return 'pending';
  // Registered repo policy is already explicit no-CI evidence, only for genuinely empty checks and runs.
  if (policy?.repo === repo && policy.ci_required === false) return 'none';
  // CI-required path-filtered PRs need an independent reviewer acknowledgement scoped to exact head and base.
  if (!pr.baseRefName || !/^[a-f0-9]{40}$/.test(pr.baseRefOid ?? '')) return 'pending';
  return acknowledgements.some(a => a.change_id === `pr:${repo}#${pr.number}` && a.head_sha === pr.headRefOid && a.gate === noCiGate(pr)) ? 'none' : 'pending';
}

export function beforeMerge(job, work) {
  const pr = gh('pr', 'view', job.pr, '--repo', job.repo, '--json', 'number,state,headRefOid,baseRefName,baseRefOid,mergeable,statusCheckRollup');
  if (pr.state !== 'OPEN' || pr.headRefOid !== job.sha || pr.mergeable !== 'MERGEABLE') throw new Error('CI: PR state/head/base is not mergeable');
  const held = work('changes');
  if (held.error) throw new Error(`CI: ${held.error}`);
  const ci = ciOf(job.repo, pr, held.no_ci, gh, held.repos?.find(r => r.repo === job.repo));
  if (!['success', 'none'].includes(ci)) throw new Error(`CI: ${ci}`);
}
