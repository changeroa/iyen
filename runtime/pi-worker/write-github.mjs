import { parseDocumentEdits, parseWriteRequest } from './write-request.mjs';

const sha = /^[0-9a-f]{40}$/;
const checkedSha = (value) => {
  if (typeof value !== 'string' || !sha.test(value)) throw new Error('Invalid GitHub object');
  return value;
};
const safeText = (text) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);

export function githubWrite(approvedScope, token, fetcher = fetch) {
  // Bind credentialed operations to a validated snapshot, not caller-owned mutable data.
  const scope = parseWriteRequest(approvedScope);
  const { repo, base, baseCommit, branch } = scope;
  const url = `https://github.com/${repo}`;
  async function api(path, body, { missing = false } = {}) {
    const response = await fetcher(`https://api.github.com/repos/${repo}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
        'content-type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (missing && response.status === 404) return null;
    if (!response.ok) throw new Error('GitHub operation failed');
    return response.json();
  }
  async function ref(name, missing = false) {
    const result = await api(`/git/ref/heads/${name}`, undefined, { missing });
    if (result === null) return null;
    if (result.ref !== `refs/heads/${name}` || result.object?.type !== 'commit') throw new Error('Invalid branch ref');
    return checkedSha(result.object.sha);
  }
  async function findPull(commit) {
    const head = `${repo.split('/')[0]}:${branch}`;
    const pulls = await api(`/pulls?state=all&head=${encodeURIComponent(head)}&per_page=2`);
    if (!Array.isArray(pulls) || pulls.length > 1) throw new Error('Ambiguous pull request');
    if (!pulls.length) return null;
    const [pr] = pulls;
    if (!Number.isSafeInteger(pr.number) || pr.number < 1 || pr.state !== 'open' || pr.draft !== true ||
        pr.head?.ref !== branch || pr.head?.sha !== commit || pr.head?.repo?.full_name?.toLowerCase() !== repo ||
        pr.base?.ref !== base || pr.base?.repo?.full_name?.toLowerCase() !== repo) throw new Error('Unexpected pull request');
    return `${url}/pull/${pr.number}`;
  }
  return {
    commitUrl: (commit) => `${url}/commit/${checkedSha(commit)}`,
    async assertSafe() {
      const metadata = await api('');
      // Require an isolated private target with Actions disabled, not a production repository.
      if (metadata.full_name?.toLowerCase() !== repo || metadata.default_branch !== base ||
          metadata.private !== true || metadata.archived !== false || metadata.disabled !== false ||
          (await api('/actions/permissions')).enabled !== false) throw new Error('Repository safety checks failed');
    },
    branchHead: () => ref(branch, true),
    async sources() {
      if (await ref(base) !== baseCommit) throw new Error('Approved base moved');
      const root = checkedSha((await api(`/git/commits/${baseCommit}`)).tree?.sha);
      const trees = new Map();
      const entries = async (tree) => {
        if (!trees.has(tree)) {
          const result = await api(`/git/trees/${tree}`);
          if (result.truncated !== false || !Array.isArray(result.tree)) throw new Error('Invalid GitHub tree');
          trees.set(tree, result.tree);
        }
        return trees.get(tree);
      };
      const sources = [];
      let bytes = 0;
      for (const file of scope.files) {
        let tree = root, entry;
        const parts = file.split('/');
        for (const [index, part] of parts.entries()) {
          entry = (await entries(tree)).find(entry => entry.path === part);
          if (index === parts.length - 1) break;
          if (entry?.type !== 'tree' || entry.mode !== '040000') throw new Error('Expected document directory');
          tree = checkedSha(entry.sha);
        }
        if (entry?.type !== 'blob' || entry.mode !== '100644' || !Number.isSafeInteger(entry.size) ||
            entry.size < 0 || (bytes += entry.size) > 32 * 1024) throw new Error('Expected bounded regular document');
        const blob = await api(`/git/blobs/${checkedSha(entry.sha)}`);
        if (blob.encoding !== 'base64' || typeof blob.content !== 'string' || blob.content.length > 50 * 1024) throw new Error('Invalid blob');
        const buffer = Buffer.from(blob.content, 'base64');
        if (buffer.length !== entry.size) throw new Error('Invalid blob size');
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
        if (!safeText(text)) throw new Error('Expected document text');
        sources.push({ file, text });
      }
      return { root, sources };
    },
    async prepareCommit(root, proposal, date) {
      if (await ref(base) !== baseCommit) throw new Error('Approved base moved');
      const edits = parseDocumentEdits(proposal, scope.files);
      const tree = checkedSha((await api('/git/trees', {
        base_tree: checkedSha(root), tree: [...edits].map(([path, content]) => ({ path, content, mode: '100644', type: 'blob' })),
      })).sha);
      if (tree === root) throw new Error('No document changes');
      const identity = { name: 'Iyen Pi Worker', email: 'iyen-pi-worker@users.noreply.github.com', date };
      return checkedSha((await api('/git/commits', {
        message: `Update approved documents (Pi task ${scope.id})`, tree, parents: [baseCommit],
        author: identity, committer: identity,
      })).sha);
    },
    async push(commit) {
      const head = await ref(branch, true);
      if (head === commit) return;
      if (head !== null || await ref(base) !== baseCommit) throw new Error('Unexpected branch state');
      await api('/git/refs', { ref: `refs/heads/${branch}`, sha: checkedSha(commit) });
      if (await ref(branch) !== commit) throw new Error('Branch write unconfirmed');
    },
    async openPull(commit) {
      if (await ref(branch) !== commit) throw new Error('Unexpected branch head');
      const existing = await findPull(commit);
      if (existing) return existing;
      await api('/pulls', { head: branch, base, draft: true,
        title: 'Update approved documents', body: `Pi task ${scope.id}. Review the diff before taking any further action.` });
      const created = await findPull(commit);
      if (!created) throw new Error('Pull request creation unconfirmed');
      return created;
    },
  };
}
