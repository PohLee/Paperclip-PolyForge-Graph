import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createImplementationGitHubAdapter } from '../../src/host/implementation-github.mjs';
import { branchSyncLimits, refreshDuringVerification, requestBranchSync, runBranchSyncs, startSuccessorRun } from '../../src/plugin/branch-sync.mjs';
import { resolvePureSyncMapping } from '../../src/plugin/branch-sync-store.mjs';
import { createFakeGitHub } from '../helpers/fake-github.mjs';
import { createMemoryBranchSyncStore } from '../helpers/memory-branch-sync-store.mjs';

const companyId = '00000000-0000-4000-8000-000000000001';
const requestRef = { runId: 'run-1', nodeId: 'request-merge', attemptIndex: 1, kind: 'implementation_merge_request', fingerprint: 'f' };
const baseProject = { id: 'project', repository: 'org/repo', githubRepositoryId: 42, implementationMergeEnabled: true, implementationBranchSyncEnabled: true };

function harness({ project = {}, files = { 'src/feature.js': 'feature' } } = {}) {
  const github = createFakeGitHub();
  github.pushHead(files, 'pr');
  const authorized = github.head();
  const adapter = createImplementationGitHubAdapter({ receipts: new Map(), getInstallationToken: async () => 'test', installedValidator: {},
    readBlobResponse: async () => Buffer.alloc(0), fetch: (url, options) => github.fetch(url, options) });
  const store = createMemoryBranchSyncStore();
  const plan = { baseBranch: 'main', mergeBaseSha: github.main(), headSha: authorized };
  const context = { run: { id: 'run-1', packId: 'adlc', mode: 'manual', status: 'completed',
    graph: { id: 'verification', version: '0.1.12' }, startedBy: { kind: 'human', id: 'owner' },
    nodeStates: { modernize: { attempts: [{ output: { adlcProductMethods: { modernize_report: plan } } }] } },
    input: { projectId: 'project', pr_head: { repository: 'org/repo', pullNumber: 7, headSha: authorized } } },
    project: { ...baseProject, ...project }, hold: false, lineageError: false };
  const started = [];
  const successors = new Map();
  const state = { receipt: null };
  const deps = {
    store, context, github, adapter, authorized, started, state,
    connect: async () => adapter,
    loadRun: async () => context,
    receiptState: async () => state.receipt,
    startSuccessor: async ({ claimed, headSha, kind, reason }) => {
      started.push({ syncId: claimed.syncId, headSha, kind, reason });
      const key = claimed.syncId + ':' + kind;
      if (!successors.has(key)) successors.set(key, 'successor-' + (successors.size + 1));
      return successors.get(key);
    },
    sleep: async () => {},
    request: (overrides = {}) => requestBranchSync({ store, companyId, run: context.run, project: context.project, repository: 'org/repo', pullNumber: 7,
      requestRef, headSha: authorized, error: { code: 'base-drift', expectedBaseSha: github.main() }, ...overrides }),
    tick: (options = {}) => runBranchSyncs({ store, connect: deps.connect, loadRun: deps.loadRun, receiptState: deps.receiptState,
      startSuccessor: deps.startSuccessor, sleep: deps.sleep, owner: 'worker', ...options }),
    async settle(id) { store.makeDue(id); },
  };
  return deps;
}

test('an unavailable independent reviewer blocks the branch write and is checked again on retry', async () => {
  const h=harness();
  h.github.advanceMain({ 'docs/a.md':'a' });
  h.context.run.graph.compatibility = {requiredCapabilities:{'shadow-review-execution':'>=1.0.0 <2.0.0'}};
  h.context.engine = {availableCapabilities:{}};
  const queued = await h.request();
  const [first]=await h.tick();
  assert.equal(first.reason,'verification-capability-unavailable');
  assert.equal(h.github.head(),h.authorized);
  assert.equal(h.started.length,0);
  h.context.engine.availableCapabilities['shadow-review-execution']='1.0.0';
  await h.settle(queued.job.syncId);
  const [next]=await h.tick();
  assert.equal(next.state,'completed');
  assert.equal(h.started.length,1);
});

test('a second main update during verification queues only for the latest host-created successor', async () => {
  const h = harness();
  h.github.advanceMain({'docs/first.md':'first'});
  const first = await h.request();
  const [done] = await h.tick();
  const headSha = h.github.head(), repository = 'org/repo', pullNumber = 7;
  const run = {...h.context.run, id:done.successorRunId, status:'running',
    input:{paperclipCompanyId:companyId,projectId:'project',pr_head:{headSha,repository,pullNumber},
      branch_sync:{kind:'verification',syncId:first.job.syncId}}};
  h.context.run=run;
  h.github.advanceMain({'docs/second.md':'second'});
  const request = {store:h.store,companyId,project:baseProject,run,repository,pullNumber,headSha,
    error:{code:'base-drift',expectedBaseSha:h.github.main()}};
  for (const change of [{id:'unrelated'},{status:'paused'},{status:'stopped'}])
    assert.equal(await refreshDuringVerification({...request,run:{...run,...change}}),false);
  assert.equal(await refreshDuringVerification(request),true);
  assert.equal(await refreshDuringVerification(request),false);
  const [second] = await h.tick();
  assert.equal(second.state,'completed');
  assert.equal(h.started.length,2);
  assert.equal(await refreshDuringVerification(request),false);
});

test('a project that did not opt in never queues a refresh', async () => {
  const h = harness({ project: { implementationBranchSyncEnabled: undefined } });
  h.github.advanceMain({ 'docs/a.md': 'a' });
  assert.deepEqual(await h.request(), { queued: false, reason: 'sync-disabled' });
  assert.equal(h.store.rows.size, 0);
  const noMerge = harness({ project: { implementationMergeEnabled: false } });
  assert.equal((await noMerge.request()).queued, false);
  const native = harness({ project: { githubAccess: 'paperclip' } });
  assert.equal((await native.request()).queued, false);
});

test('main advancing syncs the PR branch once, starts a fresh verification run and supersedes the old request', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' }, 'main-1');
  const queued = await h.request();
  assert.equal(queued.queued, true);
  assert.deepEqual(h.store.requestStates.at(-1), { ref: requestRef, companyId, state: 'sync-pending', reason: 'branch-sync-' + queued.job.syncId });
  const [outcome] = await h.tick();
  assert.deepEqual([outcome.state, outcome.reason], ['completed', 'successor-started']);
  const row = await h.store.read(queued.job.syncId);
  assert.equal(row.state, 'completed');
  assert.equal(row.resultHeadSha, h.github.head());
  assert.notEqual(row.resultHeadSha, h.authorized);
  assert.equal(row.mapping.syncOnlyEligible, true);
  assert.equal(row.successorRunId, 'successor-1');
  // The new candidate gets a new verification run for the new head; the old approval is not reused.
  assert.deepEqual(h.started, [{ syncId: row.syncId, headSha: h.github.head(), kind: 'verification', reason: undefined }]);
  assert.equal(h.store.requestStates.at(-1).state, 'superseded');
  assert.equal(h.github.calls('PUT', /update-branch/).length, 1);
  assert.deepEqual(h.github.calls('PUT', /update-branch/)[0].body, { expected_head_sha: h.authorized });
  assert.equal(h.github.calls('PATCH', /refs\/heads\/main$/).length, 0, 'main is never written');
  assert.deepEqual(await h.tick(), []);
});

test('the trusted mapping chains successive syncs and keeps the original lineage', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' }, 'main-1');
  await h.request();
  await h.tick();
  const first = h.github.head();
  // The successor run reaches its own merge request, then main moves again.
  h.github.advanceMain({ 'docs/b.md': 'b' }, 'main-2');
  const second = await h.request({ headSha: first, requestRef: { ...requestRef, runId: 'successor-1' }, run: { ...h.context.run, id: 'successor-1' },
    error: { code: 'base-drift', expectedBaseSha: h.github.main() } });
  assert.equal(second.job.originalHeadSha, h.authorized);
  assert.equal(second.job.generation, 2);
  await h.tick();
  const mapping = await resolvePureSyncMapping({}, { companyId, repositoryId: 42, pullNumber: 7, fromHeadSha: h.authorized, toHeadSha: h.github.head() }, h.store);
  assert.equal(mapping.chain.length, 2);
  assert.deepEqual(mapping.chain.map(step => [step.previousHead, step.head]), [[h.authorized, first], [first, h.github.head()]]);
  assert.equal(mapping.chain[0].head, mapping.chain[1].previousHead);
  assert.equal(mapping.syncOnlyEligible, true);
  assert.equal(await resolvePureSyncMapping({}, { companyId, repositoryId: 42, pullNumber: 7, fromHeadSha: h.github.head(), toHeadSha: h.authorized }, h.store), null);
  assert.deepEqual(h.started.map(item => item.kind), ['verification', 'verification']);
});

test('bursts of main updates coalesce into one refresh against the newest target', async () => {
  const h = harness();
  const ids = new Set();
  for (let index = 0; index < 10; index++) {
    h.github.advanceMain({ ['docs/m' + index + '.md']: String(index) }, 'main-' + index);
    ids.add((await h.request({ error: { code: 'base-drift', expectedBaseSha: h.github.main() } })).job.syncId);
  }
  assert.equal(ids.size, 1);
  assert.equal(h.store.rows.size, 1);
  assert.equal([...h.store.rows.values()][0].targetBaseSha, h.github.main());
  await h.tick();
  assert.equal(h.github.calls('PUT', /update-branch/).length, 1);
  assert.equal(h.started.length, 1);
  // The one merge picked up every advance: the PR head now contains main.
  assert.equal((await h.adapter.observeBranchSync({ repository: 'org/repo', pullNumber: 7 })).current, true);
});

test('a lost update response is reconciled from the PR head without a second write', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  h.github.fail('PUT', /update-branch$/, 'network', { after: true });
  const { job } = await h.request();
  const [first] = await h.tick();
  assert.deepEqual([first.state, first.reason], ['updating', 'transient-failure']);
  let row = await h.store.read(job.syncId);
  assert.equal(row.attempts, 1);
  assert.equal(row.baseSha, h.github.root, 'the pre-write merge base is on record for verification');
  assert.deepEqual(await h.tick(), [], 'the retry waits for its backoff');
  await h.settle(job.syncId);
  const [second] = await h.tick();
  assert.deepEqual([second.state, second.reason, second.successorRunId], ['completed', 'successor-started', 'successor-1']);
  assert.equal(h.github.calls('PUT', /update-branch$/).length, 1, 'the landed update is never repeated');
  row = await h.store.read(job.syncId);
  assert.equal(row.mapping.kind, 'pure-branch-sync');
});

test('an update GitHub has not applied yet waits for read-back, is not sent again and then records the verified head', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  h.github.lagUpdates(6);
  const { job } = await h.request();
  const [first] = await h.tick();
  assert.deepEqual([first.state, first.reason], ['awaiting-readback', 'awaiting-github-readback']);
  assert.equal((await h.store.read(job.syncId)).attempts, 1);
  const states = [];
  for (let round = 0; round < 5; round++) {
    await h.settle(job.syncId);
    h.store.advance(branchSyncLimits.readbackDelayMs + 1);
    const [outcome] = await h.tick();
    states.push(outcome.state);
    if (outcome.state === 'completed') break;
  }
  assert.deepEqual(states, ['awaiting-readback', 'awaiting-readback', 'completed']);
  assert.equal(h.github.calls('PUT', /update-branch$/).length, 1, 'the pending update is not repeated while GitHub catches up');
  assert.equal(h.started.length, 1);
});

test('an accepted update that never lands is sent again after the wait, still conditional on the same head', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  h.github.lagUpdates(1000);
  const { job } = await h.request();
  for (let round = 0; round < 4; round++) {
    await h.tick();
    await h.settle(job.syncId);
    h.store.advance(branchSyncLimits.readbackDelayMs + 1);
  }
  const puts = h.github.calls('PUT', /update-branch$/);
  assert.equal(puts.length, 2);
  assert.ok(puts.every(put => put.body.expected_head_sha === h.authorized));
});

test('an external clean update before the first claim uses the old merge base and is verified without another write', async () => {
  const h = harness();
  const oldBase = h.github.main();
  h.github.advanceMain({ 'docs/first.md': 'first' });
  const drift = await h.adapter.getPullSnapshot({ repository: 'org/repo', pullNumber: 7, baseSha: h.github.main() })
    .then(() => assert.fail('expected drift'), error => error);
  assert.equal(drift.code, 'base-drift');
  const { job } = await h.request({ error: drift });
  assert.equal(job.baseSha, oldBase);
  assert.equal(job.targetBaseSha, h.github.main());
  await h.adapter.updatePullBranch({ repository: 'org/repo', pullNumber: 7, expectedHeadSha: h.authorized }, async () => {});
  const [done] = await h.tick();
  assert.equal(done.reason, 'successor-started');
  assert.equal(h.started[0].headSha, h.github.head());
  assert.equal(h.github.calls('PUT', /update-branch/).length, 1);
});

test('a head edited by someone else is not a sync: it is blocked, never overwritten and never carried forward', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  const { job } = await h.request();
  h.github.pushHead({ 'src/other.js': 'concurrent edit' }, 'edit');
  const [outcome] = await h.tick();
  assert.deepEqual([outcome.state, outcome.reason], ['blocked', 'head-diverged']);
  assert.equal(h.github.calls('PUT', /update-branch/).length, 0);
  assert.equal(h.started.length, 0);
  assert.deepEqual(h.store.requestStates.at(-1), { ref: requestRef, companyId, state: 'verification-failed', reason: 'branch-sync-head-diverged', });
  assert.equal(await resolvePureSyncMapping({}, { companyId, repositoryId: 42, pullNumber: 7, fromHeadSha: h.authorized, toHeadSha: h.github.head() }, h.store), null);
  // The same refusal against the same main is not requested again.
  const again = await h.request({ headSha: h.authorized, error: { code: 'base-drift', expectedBaseSha: (await h.store.read(job.syncId)).targetBaseSha } });
  assert.deepEqual([again.queued, again.reason], [false, 'head-diverged']);
});

test('a merge conflict hands the head to the existing verification path within a bounded repair budget', async () => {
  const h = harness({ files: { 'shared.txt': 'pr side' } });
  const conflicting = async (round) => {
    h.github.advanceMain({ 'shared.txt': 'main side ' + round }, 'main-' + round);
    return h.request({ error: { code: 'base-drift', expectedBaseSha: h.github.main() } });
  };
  const first = await conflicting(1);
  const [one] = await h.tick();
  assert.deepEqual([one.state, one.reason], ['handed-off', 'merge-conflict']);
  assert.deepEqual(h.started[0], { syncId: first.job.syncId, headSha: h.authorized, kind: 'repair-handoff', reason: 'merge-conflict' });
  assert.equal(h.github.head(), h.authorized, 'nothing was written to the PR branch');
  assert.equal(h.store.requestStates.at(-1).state, 'superseded');
  // The same conflict against the same main is not retried; a new main commit earns the second attempt.
  const same = await h.request({ error: { code: 'base-drift', expectedBaseSha: h.github.main() } });
  assert.equal(same.queued, false);
  await conflicting(2);
  assert.equal((await h.tick())[0].state, 'handed-off');
  await conflicting(3);
  const [three] = await h.tick();
  assert.deepEqual([three.state, three.reason], ['blocked', 'repair-budget-exhausted']);
  assert.equal(h.started.length, 2);
  assert.equal(h.store.requestStates.at(-1).reason, 'branch-sync-repair-budget-exhausted');
});

test('transient failures back off, keep their state and end in a typed exhaustion', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  h.github.fail('GET', /^git\/ref\/heads\/main$/, 503, { times: 50 });
  const { job } = await h.request();
  for (let attempt = 1; attempt < branchSyncLimits.maxAttempts; attempt++) {
    const [outcome] = await h.tick();
    assert.deepEqual([outcome.state, outcome.reason], ['retry-wait', 'transient-failure']);
    assert.equal((await h.store.read(job.syncId)).attempts, attempt);
    h.store.advance(branchSyncLimits.maxDelayMs + 1);
  }
  const [last] = await h.tick();
  assert.deepEqual([last.state, last.reason], ['blocked', 'retries-exhausted']);
  assert.equal(h.github.calls('PUT', /update-branch/).length, 0);
  assert.equal(h.started.length, 0);
});

test('terminal runs free the refresh slot without reviving the old verification', async () => {
  for (const status of ['stopped', 'completed', 'failed', 'rework_required']) {
    const h = harness();
    h.github.advanceMain({ 'docs/first.md': 'first' });
    h.context.run.status = 'running';
    await h.request({ requestRef: { kind: 'refresh-successor', runId: h.context.run.id } });
    h.context.run.status = status;
    h.context.hold = status === 'stopped';
    const [outcome] = await h.tick();
    assert.deepEqual([outcome.state, outcome.reason], ['blocked', 'source-run-ended'], status);
    assert.equal(await h.store.active(42, 7), null);
    assert.equal(h.github.calls('PUT', /update-branch/).length, 0);
    assert.equal(h.started.length, 0);
  }
});

test('stopping after the write releases a synced row and cannot start a successor', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/first.md': 'first' });
  h.context.run.status = 'running';
  await h.request({ requestRef: { kind: 'refresh-successor', runId: h.context.run.id } });
  const verify = h.adapter.verifyBranchSync;
  h.adapter.verifyBranchSync = async input => {
    const mapping = await verify(input);
    h.context.run.status = 'stopped';
    h.context.hold = true;
    return mapping;
  };
  const [outcome] = await h.tick();
  assert.equal(outcome.reason, 'source-run-ended');
  assert.equal(await h.store.active(42, 7), null);
  assert.equal(h.started.length, 0);
  assert.equal(h.github.calls('PUT', /update-branch/).length, 1);
});

test('unsupported successor and lowered automation ceiling are rejected before writing', async () => {
  for (const [patch, reason] of [
    [{ startedBy: undefined }, 'successor-unsupported'],
    [{ graph: { id: 'verification', version: '0.2.0' } }, 'successor-unsupported'],
    [{ mode: 'assisted' }, 'successor-mode-disallowed'],
  ]) {
    const h = harness();
    h.github.advanceMain({ 'docs/first.md': 'first' });
    await h.request();
    Object.assign(h.context.run, patch);
    const [result] = await h.tick();
    assert.deepEqual([result.state, result.reason], ['blocked', reason]);
    const blocked = await h.store.latest(42, 7);
    for (let i = 0; i < 2; i++) {
      const retry = await h.request();
      assert.deepEqual([retry.queued, retry.reason], [false, reason]);
      assert.equal((await h.store.latest(42, 7)).syncId, blocked.syncId);
    }
    assert.equal(h.github.calls('PUT', /update-branch/).length, 0);
    assert.equal(h.started.length, 0);
    if (reason === 'successor-mode-disallowed') {
      h.context.project.automationMode = 'assisted';
      assert.equal((await h.request()).queued, true);
      assert.equal((await h.tick())[0].state, 'completed');
    }
  }
});

test('a held run waits without spending retries and resumes when the hold clears', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  const { job } = await h.request();
  h.context.hold = true;
  const [held] = await h.tick();
  assert.deepEqual([held.state, held.reason], ['retry-wait', 'run-on-hold']);
  assert.equal((await h.store.read(job.syncId)).attempts, 0);
  assert.equal(h.github.calls('PUT', /update-branch/).length, 0);
  h.context.hold = false;
  h.store.advance(branchSyncLimits.holdDelayMs + 1);
  assert.equal((await h.tick())[0].state, 'completed');
});

test('revoked opt-in, a scheduled lineage and a missing run all stop before any GitHub write', async () => {
  for (const [name, change, expected] of [
    ['opt-in withdrawn', context => { context.project = { ...context.project, implementationBranchSyncEnabled: false }; }, 'sync-disabled'],
    ['scheduled lineage', context => { context.lineageError = true; }, 'scheduled-lineage'],
    ['run missing', context => { context.run = null; }, 'run-missing'],
  ]) {
    const h = harness();
    h.github.advanceMain({ 'docs/a.md': 'a' });
    await h.request();
    change(h.context);
    const [outcome] = await h.tick();
    assert.deepEqual([outcome.state, outcome.reason], ['blocked', expected], name);
    assert.equal(h.github.calls('PUT', /update-branch/).length, 0, name);
    assert.equal(h.github.calls('POST', /merges|git\/refs/).length, 0, name);
  }
});

test('an unresolved merge receipt defers the refresh and a landed merge blocks it', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  const { job } = await h.request();
  h.state.receipt = { pinnedMergeSha: 'a'.repeat(40) };
  assert.equal((await h.tick())[0].reason, 'merge-receipt-pending');
  h.state.receipt = { mergeCommitSha: 'b'.repeat(40) };
  h.store.advance(branchSyncLimits.holdDelayMs + 1);
  assert.deepEqual([(await h.tick())[0].state, (await h.store.read(job.syncId)).reason], ['blocked', 'already-merged']);
  const other = harness();
  other.github.advanceMain({ 'docs/a.md': 'a' });
  await other.request();
  other.state.receipt = { conflict: true };
  assert.equal((await other.tick())[0].reason, 'ownership-conflict');
  assert.equal(other.github.calls('PUT', /update-branch/).length, 0);
});

test('a head that already contains main completes without writing and frees the request for its normal retry', async () => {
  const h = harness();
  const { job } = await h.request({ error: { code: 'base-drift', expectedBaseSha: h.github.main() } });
  const [outcome] = await h.tick();
  assert.deepEqual([outcome.state, outcome.reason], ['completed', 'already-current']);
  assert.equal(h.github.calls('PUT', /update-branch/).length, 0);
  assert.deepEqual(h.store.requestStates.at(-1), { ref: requestRef, companyId, state: null, reason: null });
  assert.equal((await h.store.read(job.syncId)).resultHeadSha, null);
});

test('fork pulls, closed pulls and draft pulls are refused', async () => {
  for (const [name, change, expected] of [
    ['fork', github => { github.pr.headRepository = 'fork/repo'; }, 'fork-pull'],
    ['closed', github => { github.pr.state = 'closed'; }, 'pull-unavailable'],
    ['draft', github => { github.pr.draft = true; }, 'pull-unavailable'],
    ['merged', github => { github.pr.merged = true; github.pr.state = 'closed'; }, 'already-merged'],
  ]) {
    const h = harness();
    h.github.advanceMain({ 'docs/a.md': 'a' });
    await h.request();
    change(h.github);
    const [outcome] = await h.tick();
    assert.deepEqual([outcome.state, outcome.reason], ['blocked', expected], name);
    assert.equal(h.github.calls('PUT', /update-branch/).length, 0, name);
  }
});

test('a worker that lost its claim cannot record or start anything', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  const { job } = await h.request();
  let rival;
  const slowConnect = async (claimed, context) => {
    // The lease expires and a second worker finishes the refresh while the first is stalled.
    h.store.expireClaim(claimed.syncId);
    rival ??= await h.tick({ owner: 'rival' });
    return h.connect(claimed, context);
  };
  const outcomes = await h.tick({ owner: 'slow', connect: slowConnect });
  assert.deepEqual(rival.map(item => item.state), ['completed']);
  assert.deepEqual(outcomes.map(item => item.state), ['fenced']);
  assert.equal(h.started.length, 1, 'exactly one successor');
  assert.equal(h.github.calls('PUT', /update-branch/).length, 1, 'exactly one branch update');
  assert.equal((await h.store.read(job.syncId)).state, 'completed');
});

test('a successor start that fails is retried idempotently and never duplicated', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  const { job } = await h.request();
  let fail = true;
  const inner = h.startSuccessor;
  const flaky = async input => { if (fail) { fail = false; throw new Error('delivery limit reached'); } return inner(input); };
  const [first] = await h.tick({ startSuccessor: flaky });
  assert.deepEqual([first.state, first.reason], ['synced', 'transient-failure']);
  assert.equal((await h.store.read(job.syncId)).resultHeadSha, h.github.head());
  await h.settle(job.syncId);
  h.store.advance(branchSyncLimits.maxDelayMs + 1);
  const [second] = await h.tick({ startSuccessor: flaky });
  assert.deepEqual([second.state, second.successorRunId], ['completed', 'successor-1']);
  assert.equal(h.github.calls('PUT', /update-branch$/).length, 1);
  assert.equal(h.started.length, 1);
});

test('ten unrelated main updates, each merged by one refresh, leave one active job per step and no stray requests', async () => {
  const h = harness();
  let head = h.authorized, requests = 0;
  for (let round = 0; round < 10; round++) {
    h.github.advanceMain({ ['docs/n' + round + '.md']: String(round) }, 'main-' + round);
    const queued = await h.request({ headSha: head, error: { code: 'base-drift', expectedBaseSha: h.github.main() } });
    assert.equal(queued.queued, true);
    requests++;
    assert.equal((await h.tick())[0].state, 'completed');
    head = h.github.head();
  }
  assert.equal(h.started.length, requests);
  assert.equal(new Set(h.started.map(item => item.headSha)).size, 10, 'every candidate is verified under its own head');
  const mapping = await resolvePureSyncMapping({}, { companyId, repositoryId: 42, pullNumber: 7, fromHeadSha: h.authorized, toHeadSha: head }, h.store);
  assert.equal(mapping.chain.length, 10);
  assert.equal(mapping.syncOnlyEligible, true);
  assert.equal(h.github.calls('PATCH', /refs\/heads\/main$/).length, 0);
});

test('a refresh for another company is never joined', async () => {
  const h = harness();
  h.github.advanceMain({ 'docs/a.md': 'a' });
  await h.request();
  const other = await h.request({ companyId: '00000000-0000-4000-8000-000000000002' });
  assert.deepEqual([other.queued, other.reason], [false, 'pr-owned-by-another-company']);
});

test('the successor run keeps its predecessor lineage and the new head, and is created once per key', async () => {
  const requests = [];
  const engine = { startRun: async request => { requests.push(request); return { id: 'run-' + requests.length }; } };
  const run = { id: 'run-0', packId: 'adlc', packVersion: '1.0.0', mode: 'assisted', startedBy: { id: 'owner', kind: 'human', roles: ['human-owner'], executionId: null }, graph: { id: 'verification', version: '0.1.12', nodes: [] },
    input: { projectId: 'project', paperclipIssueId: 'issue', paperclipCompanyId: companyId, goalContext: { x: 1 }, parentRunId: 'older',
      pr_head: { id: 'pr:org/repo#7', version: 'a'.repeat(40), repository: 'org/repo', pullNumber: 7, headSha: 'a'.repeat(40) },
      contract_pins: [{ section: 'product', contractId: 'C', commit: 'c'.repeat(40) }], verification_scope: { id: 'scope' } } };
  const id = await startSuccessorRun({ engine, host: { manifest: { id: 'graph' } }, run, project: { automationMode: 'assisted' },
    headSha: 'b'.repeat(40), syncId: 'sync-1', kind: 'verification' });
  assert.equal(id, 'run-1');
  const [request] = requests;
  assert.equal(request.idempotencyKey, 'branch-sync:sync-1:verification');
  assert.equal(request.graphId, 'verification');
  assert.equal(request.graphVersion, '0.1.12');
  assert.equal(request.mode, 'assisted');
  assert.deepEqual(request.actor, run.startedBy, 'started under the predecessor initiator, never the host system actor');
  assert.equal(request.input.parentRunId, 'run-0');
  assert.equal(request.input.goalContext, undefined);
  assert.deepEqual(request.input.pr_head, { id: 'pr:org/repo#7', version: 'b'.repeat(40), repository: 'org/repo', pullNumber: 7, headSha: 'b'.repeat(40) });
  assert.deepEqual(request.input.contract_pins, run.input.contract_pins);
  assert.equal(request.input.branch_sync.previousHeadSha, 'a'.repeat(40));
  await assert.rejects(startSuccessorRun({ engine, host: {}, run: { ...run, startedBy: undefined }, headSha: 'b'.repeat(40), syncId: 's', kind: 'verification' }), /successor-unsupported/);
  await assert.rejects(startSuccessorRun({ engine, host: {}, run: { ...run, graph: { id: 'implementation', version: '0.1.14' } }, headSha: 'b'.repeat(40), syncId: 's', kind: 'verification' }), /successor-unsupported/);
});

test('a grooming successor carries its handoff but never a sync grant, so G5 stays exact', async () => {
  const requests = [];
  const engine = { startRun: async request => { requests.push(request); return { id: 'run-' + requests.length }; } };
  const handoff = { kind: 'grooming-handoff', id: 'handoff-1', revision: '1' };
  const run = { id: 'run-0', packId: 'adlc', packVersion: '1.0.0', mode: 'assisted', startedBy: { id: 'owner', kind: 'human', roles: ['human-owner'], executionId: null }, graph: { id: 'verification', version: '0.1.12', nodes: [] },
    input: { projectId: 'project', paperclipIssueId: 'issue', paperclipCompanyId: companyId, grooming_handoff: handoff,
      branch_sync: { syncId: 'sync-0', grant: { id: 'grant-0', sourceRun: 'run-earlier' } },
      pr_head: { id: 'pr:org/repo#7', version: 'a'.repeat(40), repository: 'org/repo', pullNumber: 7, headSha: 'a'.repeat(40) },
      contract_pins: [{ section: 'product', contractId: 'C', commit: 'c'.repeat(40) }], verification_scope: { id: 'scope' } } };
  // No database is needed: the grant lookup is skipped for grooming work.
  await startSuccessorRun({ engine, host: {}, run, project: { automationMode: 'assisted' }, headSha: 'b'.repeat(40), syncId: 'sync-1', kind: 'verification' });
  const [request] = requests;
  assert.deepEqual(request.input.grooming_handoff, handoff);
  assert.equal(request.input.branch_sync.grant, undefined);
  assert.equal(request.mode, 'manual', 'a predecessor that ran under a grant falls back to manual');
});
