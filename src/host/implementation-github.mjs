import { contractPublicationError } from './contract-publication-causes.mjs';
import { parseGitTree, readContractsTree } from './github-app.mjs';
import { readApprovedContract } from './contract-publication.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';

const sha = /^[a-f0-9]{40}$/;
const repoName = /^[\w.-]+\/[\w.-]+$/;
const locks = new Map();
const tempBranch = /^refs\/heads\/(polyforge-merge-[0-9a-f-]{36})$/;
const encodePath = path => path.split('/').map(encodeURIComponent).join('/');
const compareFileCap = 300;
const pullFileCap = 3000;
const pullFilePage = 100;
const dependencyPath = /(?:^|\/)(?:[^/]+\.lock(?:b|\.yaml)?|[^/]+-lock\.ya?ml|requirements[^/]*\.txt|pyproject\.toml|Pipfile|Gemfile|Cargo\.toml|go\.(?:mod|sum)|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|[^/]+\.csproj|package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-workspace\.yaml)$/i;
const configPath = /(?:^|\/)(?:\.github\/|\.gitlab-ci|Dockerfile|docker-compose|Makefile|tsconfig[^/]*\.json|[^/]+\.config\.[cm]?[jt]s|\.env|\.polyforge|\.npmrc|\.nvmrc)/i;
const migrationPath = /(?:^|\/)(?:migrations?|db\/migrate)\/|\.sql$/i;

// A typed failure lets hosts react to the cause instead of matching message text.
export function githubSyncError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

async function serialized(repository, operation) {
  const key = repository.toLowerCase();
  const previous = locks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  locks.set(key, current);
  try {
    return await current;
  } finally {
    if (locks.get(key) === current) locks.delete(key);
  }
}

export function createImplementationGitHubAdapter({ fetch, getInstallationToken, installedValidator, receipts, mergeActorLogin, readBlobResponse }) {
  const fetchImpl = fetch === undefined ? globalThis.fetch : fetch;

  async function request(repository, path, { method = 'GET', body, raw } = {}) {
    if (!repoName.test(repository)) throw new Error('Invalid GitHub repository');
    const send = token => fetchImpl('https://api.github.com/repos/' + repository + (path ? '/' + path : ''), {
      method, redirect: 'error',
      headers: {
        authorization: 'Bearer ' + token,
        accept: raw && !readBlobResponse ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const response = await send(await getInstallationToken(repository));
    if (!response.ok) {
      const error = new Error('GitHub ' + method + ' failed with HTTP ' + response.status);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return;
    if (raw && readBlobResponse) return readBlobResponse(response, raw);
    if (raw) return Buffer.from(await response.arrayBuffer());
    return response.json();
  }

  async function getRef({ repository, ref }) {
    const result = await request(repository, 'git/' + encodePath(ref.replace(/^refs\//, 'ref/')));
    const commit = result?.object?.sha;
    return commit;
  }

  async function pinnedTree(repository, ref) {
    if (!sha.test(ref)) throw new Error('GitHub file reads must be pinned');
    const tree = await request(repository, 'git/trees/' + ref + '?recursive=1');
    if (tree.truncated) {
      throw new Error('Cannot verify file modes in truncated Git tree');
    }
    return new Map(tree.tree.map(entry => [entry.path, entry]));
  }

  async function readFile(repository, path, ref, blobSha) {
    if (readBlobResponse) {
      if (!blobSha) blobSha = (await pinnedTree(repository, ref)).get(path)?.sha;
      if (!sha.test(blobSha)) throw new Error('Missing pinned blob');
      return request(repository, 'git/blobs/' + blobSha, { raw: blobSha });
    }
    return request(repository, 'contents/' + encodePath(path) + '?ref=' + ref, { raw: true });
  }

  function contractReader(repository, root) {
    const snapshots = new Map();
    return async (path, ref) => {
      if (!sha.test(ref)) throw new Error('GitHub file reads must be pinned');
      if (!snapshots.has(ref)) snapshots.set(ref, readContractsTree(ref, root, async (treeRef, recursive) =>
        parseGitTree(await request(repository, 'git/trees/' + treeRef + (recursive ? '?recursive=1' : '')))));
      let entries;
      try { entries = await snapshots.get(ref); }
      catch (error) {
        if (error.publicationCause === 'contract-proposal-differs') throw contractPublicationError('contract-drift');
        throw error;
      }
      const entry = entries.get(path);
      if (!entry) return null;
      if (entry.type !== 'blob' || entry.mode !== '100644') throw contractPublicationError('contract-drift');
      return readFile(repository, path, ref, entry.sha);
    };
  }

  // The compare endpoint lists at most 300 files and is pinned to exact commits. A larger change
  // set can only be read from the paginated pull request files, which GitHub resolves against
  // the pull request's live refs: every page is therefore bound afterwards to the exact head and
  // base (see verifyPaginatedFiles) before any path is trusted.
  async function completePullFiles(repository, pullNumber, comparison, changedFiles) {
    const inline = comparison.files;
    if (Array.isArray(inline) && inline.length < compareFileCap && inline.length === changedFiles) return { files: inline, paginated: false };
    if (!Number.isSafeInteger(changedFiles) || changedFiles < 1 || changedFiles >= pullFileCap ||
      (Array.isArray(inline) && inline.length < compareFileCap)) {
      throw githubSyncError('diff-incomplete', 'Cannot verify complete pull request changes against main');
    }
    const files = [];
    for (let page = 1; page <= pullFileCap / pullFilePage; page++) {
      const batch = await request(repository, 'pulls/' + pullNumber + '/files?per_page=' + pullFilePage + '&page=' + page);
      if (!Array.isArray(batch)) throw githubSyncError('diff-incomplete', 'Invalid pull request file page');
      files.push(...batch);
      if (batch.length < pullFilePage) break;
    }
    if (files.length !== changedFiles || new Set(files.map(file => file.filename)).size !== files.length ||
      files.some(file => typeof file.filename !== 'string' || !file.filename)) {
      throw githubSyncError('diff-incomplete', 'Cannot verify complete pull request changes against main');
    }
    return { files, paginated: true };
  }

  // Bind a paginated file list to the pinned commits. The pull request must not have moved while
  // the pages were read, and the listed paths must equal the exact tree difference between the
  // approved base and head (a rename accounts for both of its paths), so a list taken from other
  // refs can never be attributed to the approved head even when its length is unchanged.
  async function verifyPaginatedFiles(repository, pullNumber, { baseSha, headSha, changedFiles }, files, paths) {
    const incomplete = details => githubSyncError('diff-incomplete', 'Pull request moved while its changed files were read', details);
    const after = await request(repository, 'pulls/' + pullNumber);
    if (after.head?.sha !== headSha || after.base?.sha !== baseSha || after.changed_files !== changedFiles ||
      after.base?.ref !== 'main' || after.base?.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
      after.state !== 'open' || after.merged || after.draft) {
      throw incomplete({ observedHeadSha: after.head?.sha, expectedBaseSha: baseSha, headSha });
    }
    const actual = new Set(paths);
    const listed = new Set();
    for (const file of files) {
      listed.add(file.filename);
      if (file.status === 'renamed') {
        if (typeof file.previous_filename !== 'string' || !file.previous_filename) {
          throw githubSyncError('diff-incomplete', 'Renamed file has no previous path');
        }
        listed.add(file.previous_filename);
      }
    }
    if (listed.size !== actual.size || [...listed].some(path => !actual.has(path))) {
      throw githubSyncError('diff-incomplete', 'Pull request files do not match the approved base and head', { expectedBaseSha: baseSha, headSha });
    }
  }

  async function getPullSnapshot({ repository, pullNumber, baseSha }) {
    if (!sha.test(baseSha) || !Number.isSafeInteger(pullNumber) || pullNumber < 1) {
      throw new Error('Invalid pull snapshot request');
    }
    const pr = await request(repository, 'pulls/' + pullNumber);
    const headSha = pr.head.sha;
    const open = sha.test(headSha) && !pr.merged && pr.state === 'open' && !pr.draft &&
      pr.base.ref === 'main' && pr.base.repo.full_name.toLowerCase() === repository.toLowerCase();
    if (!open) throw githubSyncError('pull-unavailable', 'Pull request must be open and current against main');
    // The caller just read main, which may already have advanced beyond the
    // approved base. Only the comparison proves the original merge base.
    const comparison = await request(repository, 'compare/' + baseSha + '...' + headSha);
    const mergeBaseSha = comparison.merge_base_commit?.sha;
    if (!sha.test(mergeBaseSha)) throw githubSyncError('diff-incomplete', 'Missing pull request merge base');
    if (pr.base.sha !== baseSha || mergeBaseSha !== baseSha) {
      throw githubSyncError('base-drift', 'Pull request must be open and current against main',
        { observedBaseSha: pr.base.sha !== baseSha ? pr.base.sha : mergeBaseSha, expectedBaseSha: baseSha, mergeBaseSha, headSha });
    }
    const { files, paginated } = await completePullFiles(repository, pullNumber, comparison, pr.changed_files);
    let entries;
    if (paginated) {
      const { paths, right } = await treeDifference(repository, baseSha, headSha);
      await verifyPaginatedFiles(repository, pullNumber, { baseSha, headSha, changedFiles: pr.changed_files }, files, paths);
      entries = right;
    } else entries = await pinnedTree(repository, headSha);
    const changes = [];
    for (const file of files) {
      const entry = entries.get(file.filename);
      if (!entry && file.status !== 'removed') throw new Error('Changed path is missing from head tree');
      if (entry && file.status === 'removed') throw githubSyncError('diff-incomplete', 'Removed path is present in head tree');
      changes.push({
        path: file.filename, previousPath: file.previous_filename, status: file.status, mode: entry?.mode,
        bytes: !readBlobResponse && entry?.type === 'blob' && entry.mode !== '120000'
          ? await readFile(repository, file.filename, headSha, entry.sha) : undefined,
      });
    }
    return { headSha, baseSha, baseRef: pr.base.ref, author: pr.user.login, body: pr.body ?? '', changes };
  }

  async function getDependencyChanges({ repository, baseSha, headSha, changes }) {
    if (![baseSha, headSha].every(ref => sha.test(ref))) throw new Error('Dependency reads must be pinned');
    if (installedValidator.getDependencyChanges) {
      return installedValidator.getDependencyChanges({ repository, baseSha, headSha, changes }, {
        readFile: (path, ref) => {
          if (ref !== baseSha && ref !== headSha) throw new Error('Dependency read pin changed');
          return readFile(repository, path, ref);
        },
      });
    }
    const result = [];
    for (const { path, previousPath, status } of changes) {
      const filename = path.split('/').at(-1);
      if ([path, previousPath].some(name => name && /(?:^|\/)(?:[^/]+\.lock(?:b|\.yaml)?|[^/]+-lock\.ya?ml|requirements[^/]*\.txt|pyproject\.toml|Pipfile|Gemfile|Cargo\.toml|go\.(?:mod|sum)|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|[^/]+\.csproj)$/i.test(name))) {
        return null;
      }
      const npmFile = /(?:^|\/)(?:package(-lock)?|npm-shrinkwrap)\.json$/;
      if (!npmFile.test(path) && !npmFile.test(previousPath ?? '')) continue;
      if (previousPath || !['added', 'removed', 'modified'].includes(status)) return null;
      async function versions(ref, absent) {
        if (absent) return {};
        const data = JSON.parse(await readFile(repository, path, ref));
        if (filename === 'package.json') {
          return Object.fromEntries(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
            .flatMap(group => Object.entries(data[group] ?? {}).map(([name, version]) => [group + ':' + name, version])));
        }
        if (!data.packages) throw new Error('Unsupported npm lockfile');
        return Object.fromEntries(Object.entries(data.packages).filter(([key]) => key.includes('node_modules/'))
          .map(([key, entry]) => [key, entry.version ?? entry.resolved]));
      }
      const before = await versions(baseSha, status === 'added');
      const after = await versions(headSha, status === 'removed');
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[key] === after[key]) continue;
        const name = key.includes('node_modules/') ? key.split('node_modules/').at(-1) : key.split(':').at(-1);
        result.push({ name, from: before[key] ?? null, to: after[key] ?? null });
      }
    }
    return result;
  }

  async function getCheckStatus({ repository, sha: commit }) {
    if (!sha.test(commit)) throw new Error('Check status requires a pinned commit');
    const [checks, statuses] = await Promise.all([
      request(repository, 'commits/' + commit + '/check-runs?filter=latest&per_page=100'),
      request(repository, 'commits/' + commit + '/status?per_page=100'),
    ]);
    if (checks.total_count > checks.check_runs.length || statuses.total_count > statuses.statuses.length) {
      throw new Error('Cannot verify complete GitHub check status');
    }
    return [
      ...checks.check_runs.map(({ name, status, conclusion }) => ({ name, status, conclusion })),
      ...statuses.statuses.map(({ context, state }) => ({
        name: context, status: state === 'pending' ? 'in_progress' : 'completed',
        conclusion: state === 'pending' ? null : state,
      })),
    ];
  }

  function loadValidator({ repository, ref }) {
    if (!sha.test(ref)) throw new Error('Validator data must be pinned to main');
    return {
      judgeVerificationManifest: installedValidator.judgeVerificationManifest,
      async readVerificationCriteria(input) {
        const read = contractReader(repository, input.contractsRoot);
        const files = await readApprovedContract(input, (path, pinned = ref) => read(path, pinned));
        return installedValidator.readVerificationCriteria(input, { readFile: path => files.get(path) });
      },
    };
  }

  function receiptKey({ repository, pullNumber }) {
    return JSON.stringify([repository.toLowerCase(), pullNumber]);
  }

  async function mainContains(repository, commit, main) {
    if (main === commit) return true;
    try {
      const comparison = await request(repository, 'compare/' + commit + '...' + main);
      return comparison.merge_base_commit?.sha === commit;
    } catch (error) {
      // GitHub can prune an unreferenced prepared commit; null marks it as gone.
      if (error.status === 404) return null;
      throw error;
    }
  }

  async function assertOpenPull({ repository, pullNumber, headSha }) {
    const pr = await request(repository, 'pulls/' + pullNumber);
    if (pr.merged || pr.state !== 'open' || pr.draft || pr.base.ref !== 'main' || pr.head.sha !== headSha) {
      throw new Error('Pull request changed before merge');
    }
  }

  async function createTempRef(repository, ref, baseSha) {
    if (!tempBranch.test(ref) || !sha.test(baseSha)) throw new Error('Invalid GitHub temporary ref');
    return request(repository, 'git/refs', { method: 'POST', body: { ref, sha: baseSha } });
  }

  async function mergeTempRef(repository, ref, baseSha, headSha) {
    const branch = tempBranch.exec(ref)?.[1];
    if (!branch || !sha.test(baseSha) || !sha.test(headSha)) throw new Error('Invalid GitHub merge request');
    const result = await request(repository, 'merges', { method: 'POST', body: { base: branch, head: headSha } });
    if (!sha.test(result?.sha)) throw new Error('Invalid GitHub merge response SHA');
    if (result.parents?.length !== 2 || result.parents[0]?.sha !== baseSha || result.parents[1]?.sha !== headSha) {
      throw new Error('Merged commit parents differ from the authorized base and head');
    }
    return result.sha;
  }

  async function patchMain(repository, commit) {
    if (!sha.test(commit)) throw new Error('Invalid GitHub merge response SHA');
    await request(repository, 'git/refs/heads/main', {
      method: 'PATCH', body: { sha: commit, force: false },
    });
  }

  async function deleteTempRef(repository, ref) {
    if (!tempBranch.test(ref)) throw new Error('Invalid GitHub temporary ref');
    return request(repository, 'git/' + encodePath(ref), { method: 'DELETE' });
  }

  // Drop an update that will not apply, restoring any earlier one still unresolved.
  async function discard(input, pending) {
    if (pending.previous) await receipts.set(receiptKey(input), pending.previous);
    else await receipts.delete(receiptKey(input));
  }

  async function reconcile(input, saved) {
    if (saved.failure) throw new Error(saved.failure);
    if (saved.mergeCommitSha) return saved;
    if (saved.pinnedMergeSha) {
      const main = await getRef({ repository: input.repository, ref: 'refs/heads/main' });
      // An earlier prepared update may land late, so check each one still on record.
      const pruned = new Set();
      // A refused submission cannot be what landed an identical earlier commit.
      const refused = saved.patchRejected && saved.previous?.pinnedMergeSha === saved.pinnedMergeSha;
      for (let candidate = refused ? saved.previous : saved; candidate; candidate = candidate.previous) {
        const contained = await mainContains(input.repository, candidate.pinnedMergeSha, main);
        if (contained === null) pruned.add(candidate.pinnedMergeSha);
        if (!contained) continue;
        const { previous: _previous, patchRejected: _rejected, ...landed } = candidate;
        const receipt = { ...landed, mergeCommitSha: candidate.pinnedMergeSha };
        await receipts.set(receiptKey(input), receipt);
        return receipt;
      }
      // While main stays on the approved base, merge() can safely resend the same
      // non-forced update. Anywhere else, no prepared commit can still apply.
      let unresolved = main !== saved.baseSha ? undefined : saved.patchRejected ? saved.previous : saved;
      while (unresolved && pruned.has(unresolved.pinnedMergeSha)) unresolved = unresolved.previous;
      if (!unresolved) await receipts.delete(receiptKey(input));
      else if (unresolved !== saved) await receipts.set(receiptKey(input), unresolved);
      return undefined;
    }
    const pr = await request(input.repository, 'pulls/' + input.pullNumber);
    if (!pr.merged) throw new Error('GitHub merge outcome is still unknown');
    const mergeCommitSha = pr.merge_commit_sha;
    if (!sha.test(mergeCommitSha)) throw new Error('Invalid GitHub merge commit SHA');
    const acknowledged = saved.observedMergeSha === mergeCommitSha;
    const mergedByApp = !saved.observedMergeSha && mergeActorLogin
      && pr.merged_by?.login?.toLowerCase() === mergeActorLogin.toLowerCase();
    if (!acknowledged && !mergedByApp) {
      const failure = 'GitHub merge cannot be attributed to the authorized App operation';
      await receipts.set(receiptKey(input), { ...saved, failure });
      throw new Error(failure);
    }
    const commit = await request(input.repository, 'git/commits/' + mergeCommitSha);
    const validParents = commit.parents.length === 2 && commit.parents[0].sha === saved.baseSha
      && commit.parents[1].sha === saved.headSha;
    const failure = validParents ? undefined : 'Merged commit parents differ from the authorized base and head';
    const receipt = { ...saved, mergeCommitSha, ...(failure ? { failure } : {}) };
    await receipts.set(receiptKey(input), receipt);
    if (failure) throw new Error(failure);
    return receipt;
  }

  function checkRequest(input, saved) {
    if (Object.entries(input).some(([key, value]) => !isDeepStrictEqual(saved[key], value))) {
      throw new Error('GitHub merge request changed');
    }
  }

  async function reconcileRequest(input, saved) {
    if (!saved) return undefined;
    // A prepared update that is not on main yet does not bind a later decision.
    if (saved.pinnedMergeSha && !saved.mergeCommitSha && !saved.failure) {
      const reconciled = await reconcile(input, saved);
      if (reconciled) checkRequest(input, reconciled);
      return reconciled;
    }
    checkRequest(input, saved);
    return reconcile(input, saved);
  }

  async function advanceMain(input, pending, authorize, resend = false) {
    const key = receiptKey(input);
    await authorize?.();
    if (!resend) await receipts.set(key, pending);
    await assertOpenPull(input).catch(async error => {
      // A resent update was already submitted once, so its record must survive.
      if (!resend) await discard(input, pending);
      throw error;
    });
    try {
      await patchMain(input.repository, pending.pinnedMergeSha);
    } catch (error) {
      if (error.status === 422) {
        // Rejecting a resend does not show that the first submission will not land.
        const outcome = resend ? pending : { ...pending, patchRejected: true };
        if (!resend) await receipts.set(key, outcome);
        await reconcile(input, outcome);
      }
      throw error;
    }
    const { previous: _previous, ...applied } = pending;
    await receipts.set(key, { ...applied, mergeCommitSha: pending.pinnedMergeSha });
    return pending.pinnedMergeSha;
  }

  async function commitTree(repository, commit) {
    const result = await request(repository, 'git/commits/' + commit);
    if (result?.sha !== commit || !sha.test(result.tree?.sha)) throw githubSyncError('diff-incomplete', 'Invalid Git commit response');
    return result;
  }

  // Complete path-level difference between two commits from their full trees. A truncated
  // tree cannot prove completeness, so it fails closed.
  async function treeDifference(repository, base, head) {
    const [left, right] = await Promise.all([base, head].map(async commit => pinnedTree(repository, (await commitTree(repository, commit)).tree.sha)));
    const same = (a, b) => a?.sha === b?.sha && a?.mode === b?.mode && a?.type === b?.type;
    const paths = [];
    for (const [path, entry] of right) if (entry.type !== 'tree' && !same(entry, left.get(path))) paths.push(path);
    for (const [path, entry] of left) if (entry.type !== 'tree' && !right.has(path)) paths.push(path);
    return { paths: paths.sort(), left, right };
  }

  async function comparePaths(repository, base, head) {
    if (![base, head].every(value => sha.test(value))) throw new Error('Invalid comparison refs');
    const comparison = await request(repository, 'compare/' + base + '...' + head);
    if (comparison.merge_base_commit?.sha !== base) throw new Error('Incomplete comparison or unrelated commits');
    if (!Array.isArray(comparison.files) || comparison.files.length >= compareFileCap) {
      return (await treeDifference(repository, base, head)).paths;
    }
    return comparison.files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean));
  }

  async function contains(repository, ancestor, descendant) {
    if (ancestor === descendant) return true;
    const comparison = await request(repository, 'compare/' + ancestor + '...' + descendant);
    return comparison.merge_base_commit?.sha === ancestor;
  }

  function impactOf(paths, contractsRoot) {
    const root = typeof contractsRoot === 'string' && contractsRoot ? contractsRoot.replace(/\/+$/, '').toLowerCase() : null;
    const pick = test => paths.filter(test).sort();
    return {
      dependency: pick(path => dependencyPath.test(path)),
      config: pick(path => configPath.test(path)),
      migration: pick(path => migrationPath.test(path)),
      contract: root ? pick(path => path.toLowerCase() === root || path.toLowerCase().startsWith(root + '/')) : [],
    };
  }

  const syncCaps = 50;
  const sampled = list => list.slice(0, syncCaps);

  async function pullObservation(repository, pullNumber) {
    const pr = await request(repository, 'pulls/' + pullNumber);
    const headSha = pr.head?.sha;
    const sameRepository = pr.head?.repo?.full_name?.toLowerCase() === repository.toLowerCase();
    return {
      headSha, headRef: pr.head?.ref, baseRef: pr.base?.ref, sameRepository,
      open: pr.state === 'open' && !pr.merged, merged: pr.merged === true, draft: pr.draft === true,
      baseRepository: pr.base?.repo?.full_name?.toLowerCase() === repository.toLowerCase(),
    };
  }

  // Read-only facts a branch sync decides on: where the PR head is, where main is, and
  // whether the head already contains main.
  async function observeBranchSync({ repository, pullNumber }) {
    const pull = await pullObservation(repository, pullNumber);
    if (!sha.test(pull.headSha)) throw githubSyncError('pull-unavailable', 'Pull request head is unavailable');
    const mainSha = await getRef({ repository, ref: 'refs/heads/main' });
    if (!sha.test(mainSha)) throw new Error('Invalid main commit SHA');
    // The merge base is the main commit this head was last built on.
    const comparison = mainSha === pull.headSha ? { merge_base_commit: { sha: mainSha } }
      : await request(repository, 'compare/' + mainSha + '...' + pull.headSha);
    const mergeBaseSha = comparison.merge_base_commit?.sha;
    if (!sha.test(mergeBaseSha)) throw githubSyncError('pull-unavailable', 'The pull request shares no history with main');
    return { ...pull, mainSha, mergeBaseSha, current: mergeBaseSha === mainSha };
  }

  async function probeMergeConflict(repository, headSha, mainSha) {
    const ref = 'refs/heads/polyforge-merge-' + randomUUID();
    try {
      await createTempRef(repository, ref, headSha);
      const branch = tempBranch.exec(ref)[1];
      await request(repository, 'merges', { method: 'POST', body: { base: branch, head: mainSha } });
      return false;
    } catch (error) {
      if (error.status === 409) return true;
      throw error;
    } finally {
      await deleteTempRef(repository, ref).catch(() => {});
    }
  }

  // Rebuild the integration GitHub should have produced: a merge of the previous head and
  // the new main parent on a scratch ref. Only its tree is compared, never its metadata.
  async function deterministicMergeTree(repository, fromHeadSha, newBaseSha) {
    const ref = 'refs/heads/polyforge-merge-' + randomUUID();
    try {
      await createTempRef(repository, ref, fromHeadSha);
      const branch = tempBranch.exec(ref)[1];
      let merged;
      try { merged = await request(repository, 'merges', { method: 'POST', body: { base: branch, head: newBaseSha } }); }
      catch (error) {
        if (error.status === 409) throw githubSyncError('sync-unverified', 'The recorded sync cannot be reproduced as a clean integration');
        throw error;
      }
      const tree = merged?.commit?.tree?.sha;
      if (!sha.test(merged?.sha) || !sha.test(tree)) throw githubSyncError('sync-unverified', 'Invalid scratch merge response');
      return tree;
    } finally {
      await deleteTempRef(repository, ref).catch(() => {});
    }
  }

  // Prove that `toHeadSha` is a pure sync of `fromHeadSha`: exactly two parents (the previous
  // head, then a commit that main contains and that is newer than the previous base), a tree
  // equal to a deterministic clean merge, and no path change beyond what main brought in.
  async function verifyBranchSync({ repository, fromHeadSha, toHeadSha, oldBaseSha, contractsRoot }) {
    if (![fromHeadSha, toHeadSha, oldBaseSha].every(value => sha.test(value)) || fromHeadSha === toHeadSha) {
      throw githubSyncError('sync-unverified', 'Invalid sync verification request');
    }
    const result = await commitTree(repository, toHeadSha);
    const parents = (result.parents ?? []).map(parent => parent.sha);
    if (parents.length !== 2 || parents[0] !== fromHeadSha || !sha.test(parents[1])) {
      throw githubSyncError('head-diverged', 'The pull request head is not a two-parent merge of the authorized head', { observedHeadSha: toHeadSha });
    }
    const newBaseSha = parents[1];
    const main = await getRef({ repository, ref: 'refs/heads/main' });
    if (newBaseSha === oldBaseSha || !await contains(repository, newBaseSha, main) || !await contains(repository, oldBaseSha, newBaseSha)) {
      throw githubSyncError('head-diverged', 'The synchronized parent is not a newer commit of main', { observedHeadSha: toHeadSha });
    }
    const expectedTreeSha = await deterministicMergeTree(repository, fromHeadSha, newBaseSha);
    if (expectedTreeSha !== result.tree.sha) {
      throw githubSyncError('head-diverged', 'The synchronized tree differs from a clean integration', { observedHeadSha: toHeadSha });
    }
    const [mainChange, prChange, integrated] = await Promise.all([
      treeDifference(repository, oldBaseSha, newBaseSha), treeDifference(repository, oldBaseSha, fromHeadSha),
      treeDifference(repository, fromHeadSha, toHeadSha)]);
    const mainPaths = new Set(mainChange.paths), prPaths = prChange.paths;
    if (integrated.paths.some(path => !mainPaths.has(path))) {
      throw githubSyncError('head-diverged', 'The synchronized head changes paths main did not change', { observedHeadSha: toHeadSha });
    }
    const overlap = prPaths.filter(path => mainPaths.has(path)).sort();
    const untouched = prPaths.filter(path => !mainPaths.has(path));
    const entry = (tree, path) => { const found = tree.get(path); return found ? [found.mode, found.type, found.sha] : null; };
    const unchanged = untouched.every(path => isDeepStrictEqual(entry(prChange.right, path), entry(integrated.right, path)));
    if (!unchanged) throw githubSyncError('head-diverged', 'The pull request change set differs after the sync', { observedHeadSha: toHeadSha });
    const impact = impactOf(mainChange.paths, contractsRoot);
    const reasons = [
      ...(overlap.length ? ['overlapping-paths'] : []),
      ...Object.entries(impact).filter(([, list]) => list.length).map(([name]) => name + '-change'),
    ];
    return {
      version: 1, kind: 'pure-branch-sync', repository, fromHeadSha, toHeadSha, oldBaseSha, newBaseSha,
      parents, treeSha: result.tree.sha, expectedTreeSha,
      prPathCount: prPaths.length, mainPathCount: mainChange.paths.length,
      mainPathDigest: createHash('sha256').update(JSON.stringify(mainChange.paths)).digest('hex'),
      documentationOnly: mainChange.paths.every(path => /^(?:README|CHANGELOG|docs\/[\w./-]+)\.md$/.test(path)),
      changeSetDigest: createHash('sha256').update(JSON.stringify(untouched.sort().map(path => [path, entry(prChange.right, path)]))).digest('hex'),
      overlapPaths: sampled(overlap), overlapCount: overlap.length,
      impact: Object.fromEntries(Object.entries(impact).map(([name, list]) => [name, sampled(list)])),
      syncOnlyEligible: reasons.length === 0, ineligibleReasons: reasons,
      verifiedAt: new Date().toISOString(), verifier: 'implementation-github@1',
    };
  }

  // Ask GitHub to merge main into the PR branch. The write is conditional on the expected head,
  // never touches main, and returns only what GitHub confirms: the caller must read back.
  async function updatePullBranch({ repository, pullNumber, expectedHeadSha }, authorize, { readbackAttempts = 5, sleep = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
    if (!Number.isSafeInteger(pullNumber) || pullNumber < 1 || !sha.test(expectedHeadSha)) throw new Error('Invalid branch update request');
    return serialized(repository, async () => {
      const before = await observeBranchSync({ repository, pullNumber });
      if (!before.open || before.draft || before.baseRef !== 'main' || !before.baseRepository) {
        throw githubSyncError('pull-unavailable', 'Pull request must be open and target main');
      }
      if (!before.sameRepository || !before.headRef || before.headRef === 'main') {
        throw githubSyncError('fork-pull', 'Only same-repository pull request branches can be synchronized');
      }
      if (before.headSha !== expectedHeadSha) {
        throw githubSyncError('head-diverged', 'The pull request head moved before the branch update', { observedHeadSha: before.headSha });
      }
      if (before.current) return { accepted: false, headSha: before.headSha, mainSha: before.mainSha, current: true };
      await authorize?.();
      try {
        await request(repository, 'pulls/' + pullNumber + '/update-branch', { method: 'PUT', body: { expected_head_sha: expectedHeadSha } });
      } catch (error) {
        if (error.status !== 422) throw error;
        const after = await pullObservation(repository, pullNumber);
        if (after.headSha !== expectedHeadSha) {
          throw githubSyncError('head-diverged', 'The pull request head moved before the branch update', { observedHeadSha: after.headSha });
        }
        // Same head: either a merge conflict or a transient refusal. Only a conflict is permanent.
        if (await probeMergeConflict(repository, expectedHeadSha, before.mainSha)) {
          throw githubSyncError('merge-conflict', 'The pull request conflicts with main', { mainSha: before.mainSha });
        }
        throw Object.assign(new Error('GitHub refused the branch update'), { status: 422 });
      }
      for (let attempt = 0; attempt < readbackAttempts; attempt++) {
        const observed = await pullObservation(repository, pullNumber);
        if (observed.headSha !== expectedHeadSha) return { accepted: true, headSha: observed.headSha, mainSha: before.mainSha };
        if (attempt + 1 < readbackAttempts) await sleep(1000);
      }
      return { accepted: true, headSha: undefined, mainSha: before.mainSha };
    });
  }

  async function checkRuns(repository, head) {
    if (!sha.test(head)) throw new Error('Invalid check run commit');
    const result = await request(repository, 'commits/' + head + '/check-runs?filter=latest&per_page=100');
    if (!Array.isArray(result.check_runs) || result.total_count !== result.check_runs.length) throw new Error('Incomplete check runs');
    return result.check_runs.filter(check => check.head_sha === head);
  }

  async function assertRedPaths(repository, red, paths) {
    if (!sha.test(red)) throw new Error('Invalid red commit');
    const commit = await request(repository, 'git/commits/' + red);
    if (commit.sha !== red || commit.parents?.length !== 1) throw new Error('Red test must be a single-parent commit');
    const changed = await comparePaths(repository, commit.parents[0].sha, red);
    const tree = await pinnedTree(repository, red);
    if (paths.some(path => !changed.includes(path) || tree.get(path)?.mode !== '100644')) throw new Error('Red commit does not contain the cited tests');
  }

  const reads = { getRef, getPullSnapshot, loadValidator, getCheckStatus, getDependencyChanges, comparePaths, checkRuns, assertRedPaths,
    observeBranchSync, verifyBranchSync };
  return {
    ...reads,
    updatePullBranch,
    getMergeReceipt(input) {
      return serialized(input.repository, async () => {
        const saved = await receipts.get(receiptKey(input));
        return reconcileRequest(input, saved);
      });
    },
    async merge(input, authorize) {
      if (input.section !== undefined) throw new Error('Implementation adapter cannot merge a contract publication');
      return serialized(input.repository, async () => {
        const { repository, pullNumber, baseSha, headSha } = input;
        if (!sha.test(baseSha) || !sha.test(headSha) || !Number.isSafeInteger(pullNumber) || pullNumber < 1) {
          throw new Error('Invalid GitHub merge request');
        }
        const key = receiptKey(input);
        const saved = await receipts.get(key);
        const reconciled = await reconcileRequest(input, saved);
        if (reconciled) return reconciled.mergeCommitSha;
        const unapplied = await receipts.get(key);
        await assertOpenPull(input);
        if (unapplied?.headSha === headSha && unapplied.baseSha === baseSha) {
          const resend = Object.entries(input).every(([name, value]) => isDeepStrictEqual(unapplied[name], value));
          // The same head and base keep the same commit, whichever attempt lands.
          return advanceMain(input, resend ? unapplied
            : { ...input, pinnedMergeSha: unapplied.pinnedMergeSha, previous: unapplied }, authorize, resend);
        }
        const tempRef = 'refs/heads/polyforge-merge-' + randomUUID();
        try {
          await createTempRef(repository, tempRef, baseSha);
          const mergeSha = await mergeTempRef(repository, tempRef, baseSha, headSha);
          const main = await getRef({ repository, ref: 'refs/heads/main' });
          if (main !== baseSha) {
            throw githubSyncError('base-drift', 'Main changed before merge',
              { observedBaseSha: main, expectedBaseSha: baseSha, mergeBaseSha: baseSha, headSha });
          }
          return await advanceMain(input, { ...input, pinnedMergeSha: mergeSha, ...(unapplied && { previous: unapplied }) }, authorize);
        } finally {
          // A failed cleanup must preserve the merge outcome and its durable receipt.
          await deleteTempRef(repository, tempRef).catch(() => {});
        }
      });
    },
  };
}
