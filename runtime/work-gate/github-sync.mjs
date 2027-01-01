// Copies what GitHub holds about pull requests into the work database (IYEN-353): head commit, CI result, merged, closed.
//   node github-sync.mjs [--repo <owner/repo>]...     without --repo, every repository the database has a policy for
// Run it every five minutes on one machine whose actor is a program or the lead. A repository that cannot be read is left
// as it was and the exit code is 1.
import {spawnSync} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {workCommand} from './work.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// How long a commit may show no check at all before that is taken to mean that none applies to it.
export const NO_CHECKS_AFTER_MS = 10 * 60_000;
const PASSED = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
const SKIP_MARK = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks:\s*true\s*$/im;

/** The checks of one commit, the latest of each name: success, failure, pending, or null when there is none at all. */
export function checked(rollup) {
  if (!rollup?.length) return null;
  const latest = new Map();
  for (const check of rollup) {
    const name = check.context ?? `${check.workflowName ?? ''}/${check.name}`, held = latest.get(name);
    if (!held || String(check.startedAt ?? '') >= String(held.startedAt ?? '')) latest.set(name, check);
  }
  const states = [...latest.values()].map(c => c.state ?? (c.status === 'COMPLETED' ? c.conclusion : 'PENDING'));
  if (states.some(s => !PASSED.includes(s) && !['PENDING', 'EXPECTED'].includes(s))) return 'failure';
  return states.every(s => PASSED.includes(s)) ? 'success' : 'pending';
}

/** Who made the pull request, when that can be told: a `Made-by: <name>` line, else the branch the team uses for it. */
export function maker({body, headRefName}) {
  const said = /^Made-by:\s*([a-z][\w:-]*)\s*$/im.exec(body ?? '')?.[1];
  if (said) return said.toLowerCase();
  if (headRefName?.startsWith('role-agents/')) return 'dev';
  return headRefName?.startsWith('policy/') ? 'iyen' : undefined;
}

const gh = (...args) => {
  const run = spawnSync('gh', args, {encoding: 'utf8', timeout: 60_000, maxBuffer: 32 << 20});
  if (run.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${String(run.stderr || run.error?.message).trim().slice(0, 200)}`);
  return JSON.parse(run.stdout);
};

/**
 * The CI state to record. A commit without any check is either one no workflow applies to or one whose checks have not
 * started. Only the first is `none`: the pull request can be merged by GitHub (a conflict holds workflows back), the
 * commit does not ask for CI to be skipped, no Actions run exists for it, and ten minutes have passed since it was seen.
 */
function ciOf(repo, pr, known, now) {
  const state = checked(pr.statusCheckRollup);
  if (state) return state;
  const same = known?.head_sha === pr.headRefOid;
  if (pr.mergeable !== 'MERGEABLE') return same && known.ci === 'none' ? 'none' : 'pending';
  if (gh('api', `repos/${repo}/actions/runs?head_sha=${pr.headRefOid}&per_page=1`).total_count > 0) return 'pending';
  if (same && known.ci === 'none') return 'none';
  if (!same || now - Date.parse(known.head_at) < NO_CHECKS_AFTER_MS) return 'pending';
  return SKIP_MARK.test(gh('api', `repos/${repo}/commits/${pr.headRefOid}`).commit.message) ? 'pending' : 'none';
}

export function sync({work, repos, now = Date.now(), say = console.error}) {
  const held = work('changes');
  if (held.error) throw new Error(`work changes: ${held.error} ${held.text}`);
  const open = new Map(held.open.map(row => [row.change_id, row]));
  const renamed = new Set(held.repos.filter(r => r.renamed_to).map(r => r.repo));
  let failures = 0, wrote = 0;
  const record = (kind, subject, body) => {
    const answer = work('record', kind, subject, '--body', JSON.stringify(body), '--key', `${kind}:${subject}:${now}`);
    if (answer.error) throw new Error(`${kind} ${subject}: ${answer.error} ${answer.text}`);
    if (/^(conflict|invalid|refused)/.test(answer.result ?? '')) throw new Error(`${kind} ${subject}: ${answer.result}`);
    wrote++;
  };
  const one = (name, act) => { try { act(); } catch (error) { failures++; say(`github-sync ${name}: ${error.message}`); } };
  for (const repo of repos?.length ? repos : held.repos.map(r => r.repo)) one(repo, () => {
    // A renamed repository takes no new pull request; the ones already held are still followed until merged or closed.
    const listed = renamed.has(repo) ? [] : gh('pr', 'list', '--repo', repo, '--state', 'open', '--limit', '500', '--json', 'number,headRefName,headRefOid,body,mergeable,statusCheckRollup');
    for (const pr of listed) one(`${repo}#${pr.number}`, () => {
      const subject = `pr:${repo}#${pr.number}`, known = open.get(subject);
      const ci = ciOf(repo, pr, known, now), author = maker(pr);
      if (known && known.head_sha === pr.headRefOid && known.ci === ci && known.ci_sha === pr.headRefOid && (known.author ?? undefined) === (author ?? known.author ?? undefined)) return;
      const ticket = /\b(IYEN-\d+)\b/.exec(`${pr.headRefName}\n${String(pr.body ?? '').split('\n')[0]}`)?.[1];
      record('change.seen', subject, {repo, head_sha: pr.headRefOid, ci, ci_sha: pr.headRefOid, ...(ticket ? {ticket} : {}), ...(author ? {author} : {})});
    });
    // What the database holds as open and GitHub no longer lists was merged or closed somewhere else.
    const still = new Set(listed.map(pr => `pr:${repo}#${pr.number}`));
    for (const row of held.open.filter(r => r.repo === repo && !still.has(r.change_id))) one(row.change_id, () => {
      const number = row.change_id.slice(row.change_id.lastIndexOf('#') + 1);
      const pr = gh('pr', 'view', number, '--repo', repo, '--json', 'state,mergeCommit');
      if (pr.state === 'MERGED' && pr.mergeCommit?.oid) record('change.merged', row.change_id, {sha: pr.mergeCommit.oid});
      else if (pr.state === 'CLOSED') record('change.closed', row.change_id, {});
    });
  });
  return {wrote, failures};
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), repos = args.filter((_, i) => args[i - 1] === '--repo');
  try {
    const {wrote, failures} = sync({work: workCommand(process.env.WORK_BIN || join(HERE, '../../bin/work'), 30_000), repos});
    console.log(JSON.stringify({wrote, failures}));
    process.exitCode = failures ? 1 : 0;
  } catch (error) { console.error(`github-sync: ${error.message}`); process.exitCode = 1; }
}
