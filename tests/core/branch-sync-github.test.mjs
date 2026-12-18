import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createImplementationGitHubAdapter } from '../../src/host/implementation-github.mjs';
import { createFakeGitHub } from '../helpers/fake-github.mjs';

function adapterFor(github) {
  return createImplementationGitHubAdapter({ receipts: new Map(), getInstallationToken: async () => 'test',
    installedValidator: {}, readBlobResponse: async () => Buffer.alloc(0),
    fetch: (url, options) => github.fetch(url, options) });
}
const noWait = { readbackAttempts: 3, sleep: async () => {} };
const ref = github => ({ repository: github.repository, pullNumber: github.pullNumber });

function syncedFixture() {
  const github = createFakeGitHub();
  github.pushHead({ 'src/feature.js': 'feature' }, 'pr');
  const authorized = github.head();
  github.advanceMain({ 'docs/readme.md': 'main moved' }, 'main-1');
  return { github, adapter: adapterFor(github), authorized };
}

test('a moved main is a typed drift, not a generic stale snapshot', async () => {
  const { github, adapter } = syncedFixture();
  await assert.rejects(adapter.getPullSnapshot({ ...ref(github), baseSha: github.main() }),
    error => error.code === 'base-drift' && /current against main/.test(error.message)
      && error.mergeBaseSha === github.root && error.observedBaseSha === github.root && error.expectedBaseSha === github.main());
  // Asked for the base the approval was built on while main already moved: that base is the merge base.
  await assert.rejects(adapter.getPullSnapshot({ ...ref(github), baseSha: github.root }),
    error => error.code === 'base-drift' && error.mergeBaseSha === github.root
      && error.observedBaseSha === github.main() && error.expectedBaseSha === github.root);
  github.pr.state = 'closed';
  await assert.rejects(adapter.getPullSnapshot({ ...ref(github), baseSha: github.main() }), error => error.code === 'pull-unavailable');
});

test('reads a pull request with more than 300 changed files from the paginated file list', async () => {
  const github = createFakeGitHub();
  const entries = Object.fromEntries(Array.from({ length: 640 }, (_, index) => ['src/file-' + String(index).padStart(4, '0') + '.js', 'v' + index]));
  github.pushHead(entries, 'large');
  const adapter = adapterFor(github);
  const snapshot = await adapter.getPullSnapshot({ ...ref(github), baseSha: github.main() });
  assert.equal(snapshot.changes.length, 640);
  assert.equal(new Set(snapshot.changes.map(change => change.path)).size, 640);
  assert.deepEqual(github.calls('GET', /^pulls\/7\/files$/).map(call => call.query),
    ['?per_page=100&page=1', '?per_page=100&page=2', '?per_page=100&page=3', '?per_page=100&page=4', '?per_page=100&page=5', '?per_page=100&page=6', '?per_page=100&page=7']);
});

test('a changed file count the host cannot enumerate fails closed', async () => {
  const github = createFakeGitHub();
  github.pushHead(Object.fromEntries(Array.from({ length: 320 }, (_, index) => ['f' + index, 'x'])), 'large');
  const adapter = adapterFor(github);
  // Dropping one page entry leaves the list short of the PR's own count.
  const original = github.fetch;
  const short = createImplementationGitHubAdapter({ receipts: new Map(), getInstallationToken: async () => 'test', installedValidator: {},
    readBlobResponse: async () => Buffer.alloc(0), fetch: async (url, options) => {
      const response = await original(url, options);
      if (!/\/pulls\/7\/files/.test(url)) return response;
      const rows = await response.json();
      return Response.json(rows.slice(0, rows.length === 100 ? 99 : rows.length));
    } });
  await assert.rejects(short.getPullSnapshot({ ...ref(github), baseSha: github.main() }), error => error.code === 'diff-incomplete');
  assert.equal((await adapter.getPullSnapshot({ ...ref(github), baseSha: github.main() })).changes.length, 320);
});

test('comparePaths uses full trees once a comparison exceeds the 300 file cap', async () => {
  const github = createFakeGitHub();
  const before = github.main();
  github.pushHead(Object.fromEntries(Array.from({ length: 450 }, (_, index) => ['gen/' + index + '.txt', 'x'])), 'large');
  github.pushHead({ 'gen/0.txt': null }, 'delete');
  const paths = await adapterFor(github).comparePaths(github.repository, before, github.head());
  assert.equal(paths.length, 449);
  assert.ok(!paths.includes('gen/0.txt'));
});

test('updates the PR branch with a conditional request and verifies a clean sync without touching main', async () => {
  const { github, adapter, authorized } = syncedFixture();
  const observed = await adapter.observeBranchSync(ref(github));
  assert.equal(observed.current, false);
  assert.equal(observed.mergeBaseSha, github.root);
  const result = await adapter.updatePullBranch({ ...ref(github), expectedHeadSha: authorized }, async () => {}, noWait);
  assert.equal(result.accepted, true);
  assert.notEqual(result.headSha, authorized);
  const [put] = github.calls('PUT', /update-branch$/);
  assert.deepEqual(put.body, { expected_head_sha: authorized });
  assert.equal(github.calls('PATCH', /refs\/heads\/main$/).length, 0);
  const mapping = await adapter.verifyBranchSync({ repository: github.repository, fromHeadSha: authorized, toHeadSha: result.headSha,
    oldBaseSha: observed.mergeBaseSha });
  assert.deepEqual(mapping.parents, [authorized, github.main()]);
  assert.equal(mapping.treeSha, mapping.expectedTreeSha);
  assert.equal(mapping.syncOnlyEligible, true);
  assert.deepEqual(mapping.ineligibleReasons, []);
  assert.equal(mapping.prPathCount, 1);
  assert.equal(mapping.mainPathCount, 1);
  assert.equal((await adapter.observeBranchSync(ref(github))).current, true);
  assert.deepEqual(github.calls('POST', /^git\/refs$/).length, github.calls('DELETE', /^git\/refs\/heads\//).length);
});

test('overlap, dependency and migration changes on main remove sync-only eligibility but still prove the merge', async () => {
  const github = createFakeGitHub();
  github.pushHead({ 'src/a.js': 'pr', 'shared.txt': 'pr line' }, 'pr');
  const authorized = github.head();
  github.advanceMain({ 'shared.txt': 'pr line', 'package.json': '{"dependencies":{"x":"2"}}', 'db/migrations/002.sql': 'alter' }, 'main');
  const adapter = adapterFor(github);
  const { mergeBaseSha } = await adapter.observeBranchSync(ref(github));
  const { headSha } = await adapter.updatePullBranch({ ...ref(github), expectedHeadSha: authorized }, undefined, noWait);
  const mapping = await adapter.verifyBranchSync({ repository: github.repository, fromHeadSha: authorized, toHeadSha: headSha, oldBaseSha: mergeBaseSha });
  assert.equal(mapping.syncOnlyEligible, false);
  assert.deepEqual(mapping.ineligibleReasons.sort(), ['dependency-change', 'migration-change', 'overlapping-paths']);
  assert.deepEqual(mapping.overlapPaths, ['shared.txt']);
});

test('refuses to update when the head moved, the PR is a fork or targets another branch', async () => {
  const { github, adapter, authorized } = syncedFixture();
  github.pushHead({ 'src/other.js': 'late edit' }, 'edit');
  await assert.rejects(adapter.updatePullBranch({ ...ref(github), expectedHeadSha: authorized }, undefined, noWait),
    error => error.code === 'head-diverged' && error.observedHeadSha === github.head());
  assert.equal(github.calls('PUT', /update-branch/).length, 0);
  github.pr.headRepository = 'fork/repo';
  await assert.rejects(adapter.updatePullBranch({ ...ref(github), expectedHeadSha: github.head() }, undefined, noWait), error => error.code === 'fork-pull');
  github.pr.headRepository = github.repository;
  github.pr.headRef = 'main';
  github.setHead(github.main());
  await assert.rejects(adapter.updatePullBranch({ ...ref(github), expectedHeadSha: github.main() }, undefined, noWait), error => error.code === 'fork-pull');
  assert.equal(github.calls('PUT', /update-branch/).length, 0);
});

test('the authorization callback runs before the write and can veto it', async () => {
  const { github, adapter, authorized } = syncedFixture();
  await assert.rejects(adapter.updatePullBranch({ ...ref(github), expectedHeadSha: authorized }, async () => { throw new Error('revoked'); }, noWait), /revoked/);
  assert.equal(github.calls('PUT', /update-branch/).length, 0);
});

test('a conflicting merge is reported as a typed conflict and nothing is written', async () => {
  const github = createFakeGitHub();
  github.pushHead({ 'shared.txt': 'pr side' }, 'pr');
  const authorized = github.head();
  github.advanceMain({ 'shared.txt': 'main side' }, 'main');
  await assert.rejects(adapterFor(github).updatePullBranch({ ...ref(github), expectedHeadSha: authorized }, undefined, noWait),
    error => error.code === 'merge-conflict');
  assert.equal(github.head(), authorized);
  assert.equal(github.calls('POST', /^git\/refs$/).length, github.calls('DELETE', /^git\/refs\/heads\//).length);
});

test('a refused update that is not a conflict stays a retryable HTTP error', async () => {
  const { github, adapter, authorized } = syncedFixture();
  github.fail('PUT', /update-branch$/, 422);
  await assert.rejects(adapter.updatePullBranch({ ...ref(github), expectedHeadSha: authorized }, undefined, noWait),
    error => error.status === 422 && error.code === undefined);
});

test('reads the head back after a delayed update and reports none while GitHub is still working', async () => {
  const { github, adapter, authorized } = syncedFixture();
  github.lagUpdates(10);
  const pending = await adapter.updatePullBranch({ ...ref(github), expectedHeadSha: authorized }, undefined, noWait);
  assert.deepEqual([pending.accepted, pending.headSha], [true, undefined]);
  // A later observation sees the landed merge; repeating the conditional write is then refused.
  github.lagUpdates(0);
  for (let reads = 0; reads < 12 && github.head() === authorized; reads++) await adapter.observeBranchSync(ref(github));
  assert.notEqual(github.head(), authorized);
});

test('verification rejects an extra edit, a wrong parent and a head that is not a merge', async () => {
  const { github, adapter, authorized } = syncedFixture();
  const { mergeBaseSha } = await adapter.observeBranchSync(ref(github));
  const check = toHeadSha => adapter.verifyBranchSync({ repository: github.repository, fromHeadSha: authorized, toHeadSha, oldBaseSha: mergeBaseSha });
  // Not a merge: an ordinary commit on top of the authorized head.
  await assert.rejects(check(github.pushHead({ 'x.js': 'edit' }, 'edit')), error => error.code === 'head-diverged');
  // A merge of main whose tree carries an extra file.
  const merged = github.commit([authorized, github.main()], { ...github.filesAt(authorized), ...github.filesAt(github.main()), 'extra.js': 'secret' }, 'bad');
  await assert.rejects(check(merged), error => error.code === 'head-diverged' && /clean integration/.test(error.message));
  // The right tree but a second parent that is not on main.
  const stray = github.commit([github.root], { 'README.md': 'root', 'stray.md': 's' }, 'stray');
  const wrong = github.commit([authorized, stray], { ...github.filesAt(authorized), 'stray.md': 's' }, 'wrong');
  await assert.rejects(check(wrong), error => error.code === 'head-diverged' && /newer commit of main/.test(error.message));
});

test('the synchronized second parent must be a newer commit of main than the recorded base', async () => {
  const { github, adapter, authorized } = syncedFixture();
  const { mergeBaseSha } = await adapter.observeBranchSync(ref(github));
  const { headSha } = await adapter.updatePullBranch({ ...ref(github), expectedHeadSha: authorized }, undefined, noWait);
  await assert.rejects(adapter.verifyBranchSync({ repository: github.repository, fromHeadSha: authorized, toHeadSha: headSha, oldBaseSha: github.main() }),
    error => error.code === 'head-diverged');
  assert.ok((await adapter.verifyBranchSync({ repository: github.repository, fromHeadSha: authorized, toHeadSha: headSha, oldBaseSha: mergeBaseSha })).syncOnlyEligible);
});

test('the final merge reports base drift when main moves after the merge was prepared', async () => {
  const { github, adapter } = syncedFixture();
  const base = github.main();
  github.advanceMain({ 'later.md': 'again' }, 'main-2');
  const input = { repository: github.repository, pullNumber: github.pullNumber, runId: 'run', baseSha: base, headSha: github.head() };
  await assert.rejects(adapter.merge(input), error => error.code === 'base-drift' && error.expectedBaseSha === base
    && error.mergeBaseSha === base && error.observedBaseSha === github.main() && error.observedBaseSha !== base);
});

// A fixture whose base already holds `count` files, so a PR edit lists 310 changes.
function largeFixture() {
  const github = createFakeGitHub();
  const base = Object.fromEntries(Array.from({ length: 330 }, (_, index) => ['src/file-' + String(index).padStart(4, '0') + '.js', 'base']));
  github.advanceMain(base, 'base');
  github.setHead(github.main());
  const approved = Object.fromEntries(Object.keys(base).slice(0, 310).map(path => [path, 'pr']));
  github.pushHead(approved, 'large');
  return { github, base, approved, baseSha: github.main(), headSha: github.head() };
}
// Runs `mutate` once, immediately before the first pull request files page is served.
function racing(github, mutate) {
  let done = false;
  return createImplementationGitHubAdapter({ receipts: new Map(), getInstallationToken: async () => 'test', installedValidator: {},
    readBlobResponse: async () => Buffer.alloc(0), fetch: async (url, options) => {
      if (!done && /\/pulls\/7\/files\?per_page=100&page=1$/.test(url)) { done = true; mutate(); }
      return github.fetch(url, options);
    } });
}

test('paginated files from a head that moved with an identical count fail closed', async () => {
  const { github, baseSha, headSha } = largeFixture();
  // Revert one changed path and modify a different existing file: still 310 changed files.
  const adapter = racing(github, () => github.pushHead({ 'src/file-0000.js': 'base', 'src/file-0320.js': 'sneaky' }, 'moved'));
  assert.equal(github.diff(baseSha, headSha).length, 310);
  await assert.rejects(adapter.getPullSnapshot({ ...ref(github), baseSha }), error => error.code === 'diff-incomplete');
  assert.equal(github.diff(baseSha, github.head()).length, 310);
});

test('paginated files are bound to the pinned trees even when the pull request reads back unchanged', async () => {
  const { github, baseSha, headSha } = largeFixture();
  // The pull request itself is steady; only the file list is served from different refs.
  const adapter = createImplementationGitHubAdapter({ receipts: new Map(), getInstallationToken: async () => 'test', installedValidator: {},
    readBlobResponse: async () => Buffer.alloc(0), fetch: async (url, options) => {
      const response = await github.fetch(url, options);
      if (!/\/pulls\/7\/files/.test(url)) return response;
      const rows = await response.json();
      return Response.json(rows.map(row => row.filename === 'src/file-0000.js' ? { ...row, filename: 'src/file-0320.js' } : row));
    } });
  await assert.rejects(adapter.getPullSnapshot({ ...ref(github), baseSha }),
    error => error.code === 'diff-incomplete' && /do not match/.test(error.message));
  assert.equal(github.head(), headSha);
});

test('a base that moves while the paginated files are read fails closed', async () => {
  const { github, baseSha } = largeFixture();
  const adapter = racing(github, () => github.advanceMain({ 'docs/readme.md': 'moved' }, 'main-2'));
  await assert.rejects(adapter.getPullSnapshot({ ...ref(github), baseSha }), error => error.code === 'diff-incomplete');
});

test('a steady large pull request keeps its change list, statuses and rename paths', async () => {
  const { github, baseSha, headSha } = largeFixture();
  const snapshot = await adapterFor(github).getPullSnapshot({ ...ref(github), baseSha });
  assert.equal(snapshot.headSha, headSha);
  assert.equal(snapshot.changes.length, 310);
  assert.ok(snapshot.changes.every(change => change.status === 'modified' && change.mode === '100644'));
  // GitHub reports a rename as one entry; both of its paths must exist in the tree difference.
  github.pushHead({ 'src/file-0311.js': null, 'src/renamed.js': 'base' }, 'rename');
  const renamed = github.head();
  const adapter = createImplementationGitHubAdapter({ receipts: new Map(), getInstallationToken: async () => 'test', installedValidator: {},
    readBlobResponse: async () => Buffer.alloc(0), fetch: async (url, options) => {
      const response = await github.fetch(url, options);
      const parsed = new URL(url);
      if (/\/pulls\/7$/.test(parsed.pathname)) {
        const pull = await response.json();
        return Response.json({ ...pull, changed_files: pull.changed_files - 1 });
      }
      if (!/\/pulls\/7\/files/.test(parsed.pathname)) return response;
      const page = Number(parsed.searchParams.get('page'));
      const all = github.diff(baseSha, renamed).filter(file => file.filename !== 'src/file-0311.js')
        .map(file => file.filename === 'src/renamed.js' ? { filename: file.filename, status: 'renamed', previous_filename: 'src/file-0311.js' } : file);
      return Response.json(all.slice((page - 1) * 100, page * 100));
    } });
  const result = await adapter.getPullSnapshot({ ...ref(github), baseSha });
  assert.equal(result.headSha, renamed);
  const move = result.changes.find(change => change.status === 'renamed');
  assert.deepEqual([move.path, move.previousPath], ['src/renamed.js', 'src/file-0311.js']);
});
