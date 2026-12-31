// Copies what GitHub holds about pull requests into the work database (IYEN-353): head commit, CI result, merged, closed.
//   node github-sync.mjs [--repo <owner/repo>]...     without --repo, every repository the database has a policy for
// Run it every five minutes on one machine whose actor is a program or the lead. A repository that cannot be read is left
// as it was and the exit code is 1.
import {realpathSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {workCommand} from './work.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
import {gh, ciOf} from './ci.mjs';
export {checked} from './ci.mjs';

/** Who made the pull request, when that can be told: a `Made-by: <name>` line, else the branch the team uses for it. */
export function maker({body, headRefName}) {
  const said = /^Made-by:\s*([a-z][\w:-]*)\s*$/im.exec(body ?? '')?.[1];
  if (said) return said.toLowerCase();
  if (headRefName?.startsWith('role-agents/')) return 'dev';
  return headRefName?.startsWith('policy/') ? 'iyen' : undefined;
}

export function sync({work, repos, now = Date.now(), say = console.error}) {
  const held = work('changes');
  if (held.error) throw new Error(`work changes: ${held.error} ${held.text}`);
  const open = new Map(held.open.map(row => [row.change_id, row]));
  let failures = 0, wrote = 0;
  const record = (kind, subject, body) => {
    const answer = work('record', kind, subject, '--body', JSON.stringify(body), '--key', `${kind}:${subject}:${now}`);
    if (answer.error) throw new Error(`${kind} ${subject}: ${answer.error} ${answer.text}`);
    if (/^(conflict|invalid|refused)/.test(answer.result ?? '')) throw new Error(`${kind} ${subject}: ${answer.result}`);
    wrote++;
  };
  const one = (name, act) => { try { act(); } catch (error) { failures++; say(`github-sync ${name}: ${error.message}`); } };
  for (const repo of repos?.length ? repos : held.repos.map(r => r.repo)) one(repo, () => {
    const listed = gh('pr', 'list', '--repo', repo, '--state', 'open', '--limit', '500', '--json', 'number,headRefName,headRefOid,body,baseRefName,baseRefOid,mergeable,statusCheckRollup');
    for (const pr of listed) one(`${repo}#${pr.number}`, () => {
      const subject = `pr:${repo}#${pr.number}`, known = open.get(subject);
      const ci = ciOf(repo, pr, held.no_ci, gh, held.repos?.find(r => r.repo === repo)), author = maker(pr);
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
