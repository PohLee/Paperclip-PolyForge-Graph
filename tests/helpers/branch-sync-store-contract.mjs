import assert from 'node:assert/strict';
import { FenceLost, resolvePureSyncMapping } from '../../src/plugin/branch-sync-store.mjs';

const sha = character => character.repeat(40);

export function enqueueInput(overrides = {}) {
  return { companyId: overrides.companyId, projectId: 'project', repositoryId: 42, repository: 'org/repo', pullNumber: 7,
    sourceRunId: 'run-1', requestRef: { runId: 'run-1', nodeId: 'request-merge', attemptIndex: 1, kind: 'implementation_merge_request', fingerprint: 'f' },
    authorizedHeadSha: sha('a'), baseSha: sha('1'), targetBaseSha: sha('2'), ...overrides };
}

export function pureMapping({ from, to, oldBase, newBase, eligible = true, reasons = [] }) {
  return { version: 1, kind: 'pure-branch-sync', fromHeadSha: from, toHeadSha: to, oldBaseSha: oldBase, newBaseSha: newBase,
    parents: [from, newBase], treeSha: sha('7'), expectedTreeSha: sha('7'), syncOnlyEligible: eligible, ineligibleReasons: reasons };
}

// Behaviour every branch sync store must provide: one active refresh per PR, durable generations
// and lineage, exclusive fenced claims and a trusted chain.
export function storeContract(test, make) {
  test('coalesces concurrent requests into one active refresh and keeps the newest target', async t => {
    const { store, companyId } = await make(t);
    const first = await store.enqueue(enqueueInput({ companyId }));
    assert.equal(first.created, true);
    assert.equal(first.job.generation, 1);
    assert.equal(first.job.state, 'queued');
    const second = await store.enqueue(enqueueInput({ companyId, targetBaseSha: sha('3') }));
    assert.equal(second.created, false);
    assert.equal(second.job.syncId, first.job.syncId);
    assert.equal(second.job.targetBaseSha, sha('3'));
    const results = await Promise.all(Array.from({ length: 5 }, () => store.enqueue(enqueueInput({ companyId, targetBaseSha: sha('4') }))));
    assert.equal(new Set(results.map(result => result.job.syncId)).size, 1);
    assert.equal(results.filter(result => result.created).length, 0);
  });

  test('a PR owned by another company is not coalesced into', async t => {
    const { store, companyId, otherCompanyId } = await make(t);
    const first = await store.enqueue(enqueueInput({ companyId }));
    const other = await store.enqueue(enqueueInput({ companyId: otherCompanyId }));
    assert.equal(other.conflict, 'pr-owned-by-another-company');
    assert.equal(other.job.syncId, first.job.syncId);
  });

  test('claims are exclusive and fenced against a slow worker', async t => {
    const { store, companyId, expireClaim } = await make(t);
    await store.enqueue(enqueueInput({ companyId }));
    const [one, two] = await Promise.all([store.claim({ owner: 'worker-1' }), store.claim({ owner: 'worker-2' })]);
    assert.equal([one, two].filter(Boolean).length, 1);
    const slow = one ?? two;
    assert.equal(slow.fence, 1);
    assert.equal(await store.claim({ owner: 'worker-3' }), null);
    await expireClaim(slow.syncId);
    const fresh = await store.claim({ owner: 'worker-3' });
    assert.equal(fresh.fence, 2);
    await assert.rejects(store.save(slow, { state: 'blocked', reason: 'late' }), FenceLost);
    await assert.rejects(store.assertClaim(slow), FenceLost);
    await store.assertClaim(fresh);
    await store.save(fresh, { state: 'retry-wait', reason: 'transient-failure', attempts: 1 });
    assert.equal((await store.read(fresh.syncId)).state, 'retry-wait');
    await assert.rejects(store.save(fresh, { state: 'blocked' }), FenceLost);
  });

  test('a scheduled retry is not claimable until it is due and keeps its claim only on request', async t => {
    const { store, companyId, makeDue } = await make(t);
    const { job } = await store.enqueue(enqueueInput({ companyId }));
    const claimed = await store.claim({ owner: 'worker' });
    const held = await store.save(claimed, { state: 'updating', reason: 'update-sent' }, { keep: true });
    assert.equal(held.claimOwner, 'worker');
    assert.equal(await store.claim({ owner: 'other' }), null);
    await store.save(held, { state: 'retry-wait', attempts: 1 }, { delayMs: 60_000 });
    assert.equal(await store.claim({ owner: 'other' }), null);
    await makeDue(job.syncId);
    assert.equal((await store.claim({ owner: 'other' })).attempts, 1);
  });

  test('terminal refreshes release the PR for a new generation and carry the original head', async t => {
    const { store, companyId } = await make(t);
    const one = await store.enqueue(enqueueInput({ companyId }));
    const claimed = await store.claim({ owner: 'worker' });
    const mapping = pureMapping({ from: sha('a'), to: sha('b'), oldBase: sha('1'), newBase: sha('2') });
    await store.save(claimed, { state: 'completed', reason: 'successor-started', resultHeadSha: sha('b'), resultBaseSha: sha('2'), mapping, successorRunId: 'run-2' });
    assert.equal(await store.active(42, 7), null);
    const two = await store.enqueue(enqueueInput({ companyId, authorizedHeadSha: sha('b'), baseSha: sha('2'), targetBaseSha: sha('5'), sourceRunId: 'run-2' }));
    assert.equal(two.created, true);
    assert.equal(two.job.generation, 2);
    assert.equal(two.job.originalHeadSha, sha('a'));
    assert.equal(one.job.originalHeadSha, sha('a'));
    assert.equal((await store.bySuccessor(companyId, 'run-2')).syncId, one.job.syncId);
    assert.equal((await store.latest(42, 7)).generation, 2);
  });

  test('resolves a trusted pure-sync chain across generations and rejects anything unrecorded', async t => {
    const { store, db, companyId, otherCompanyId } = await make(t);
    const record = async (from, to, oldBase, newBase, { eligible = true, reasons = [] } = {}) => {
      await store.enqueue(enqueueInput({ companyId, authorizedHeadSha: from, baseSha: oldBase }));
      const claimed = await store.claim({ owner: 'worker' });
      await store.save(claimed, { state: 'completed', reason: 'successor-started', resultHeadSha: to, resultBaseSha: newBase,
        mapping: pureMapping({ from, to, oldBase, newBase, eligible, reasons }) });
    };
    await record(sha('a'), sha('b'), sha('1'), sha('2'));
    await record(sha('b'), sha('c'), sha('2'), sha('3'), { eligible: false, reasons: ['dependency-change'] });
    const query = { companyId, repositoryId: 42, pullNumber: 7 };
    const mapping = await resolvePureSyncMapping(db, { ...query, fromHeadSha: sha('a'), toHeadSha: sha('c') }, store);
    assert.deepEqual(mapping.chain, [
      { previousHead: sha('a'), previousBase: sha('1'), head: sha('b'), base: sha('2'), clean: true, complete: true, unaffected: true },
      { previousHead: sha('b'), previousBase: sha('2'), head: sha('c'), base: sha('3'), clean: true, complete: true, unaffected: false }]);
    assert.equal(mapping.syncOnlyEligible, false);
    assert.deepEqual(mapping.ineligibleReasons, ['dependency-change']);
    assert.deepEqual((await resolvePureSyncMapping(db, { ...query, fromHeadSha: sha('b'), toHeadSha: sha('c') }, store)).chain.length, 1);
    assert.deepEqual((await resolvePureSyncMapping(db, { ...query, fromHeadSha: sha('a'), toHeadSha: sha('a') }, store)).chain, []);
    assert.equal(await resolvePureSyncMapping(db, { ...query, fromHeadSha: sha('a'), toHeadSha: sha('d') }, store), null);
    assert.equal(await resolvePureSyncMapping(db, { ...query, fromHeadSha: sha('c'), toHeadSha: sha('a') }, store), null);
    assert.equal(await resolvePureSyncMapping(db, { ...query, companyId: otherCompanyId, fromHeadSha: sha('a'), toHeadSha: sha('c') }, store), null);
    assert.equal(await resolvePureSyncMapping(db, { ...query, pullNumber: 8, fromHeadSha: sha('a'), toHeadSha: sha('c') }, store), null);
  });

  test('counts automatic hand-offs per failure and head', async t => {
    const { store, companyId } = await make(t);
    for (let round = 0; round < 2; round++) {
      await store.enqueue(enqueueInput({ companyId }));
      const claimed = await store.claim({ owner: 'worker' });
      await store.save(claimed, { state: 'handed-off', reason: 'merge-conflict', successorRunId: 'run-' + round });
    }
    const query = { repositoryId: 42, pullNumber: 7, authorizedHeadSha: sha('a'), reason: 'merge-conflict' };
    assert.equal(await store.handoffCount(query), 2);
    assert.equal(await store.handoffCount({ ...query, reason: 'other' }), 0);
    assert.equal(await store.handoffCount({ ...query, authorizedHeadSha: sha('b') }), 0);
  });

  // Several merge requests (different runs) can reach the same PR head while one refresh is active.
  const requestRef = (run, overrides = {}) => ({ runId: run, nodeId: 'request-merge', attemptIndex: 1, kind: 'implementation_merge_request', fingerprint: 'f-' + run, ...overrides });
  const held = syncId => ({ state: 'sync-pending', reason: 'branch-sync-' + syncId });
  const release = (state, reason) => ({ state, reason });

  async function joined(t, { count = 3 } = {}) {
    const context = await make(t);
    const { store, companyId, addRequest } = context;
    const refs = Array.from({ length: count }, (_, index) => requestRef('run-' + (index + 1)));
    for (const ref of refs) await addRequest(ref, companyId);
    const results = [];
    for (const ref of refs) results.push(await store.enqueue(enqueueInput({ companyId, requestRef: ref, sourceRunId: ref.runId })));
    assert.equal(new Set(results.map(result => result.job.syncId)).size, 1);
    const job = results[0].job;
    assert.deepEqual(results.map(result => result.created), [true, ...Array(count - 1).fill(false)]);
    for (const ref of refs) assert.deepEqual(await store.bindRequest(ref, companyId, job.syncId), { bound: true });
    for (const ref of refs) assert.deepEqual(await context.requestState(ref, companyId), held(job.syncId));
    return { ...context, refs, job };
  }

  for (const [name, patch, expected] of [
    ['blocks', { state: 'blocked', reason: 'head-diverged' }, syncId => release('verification-failed', 'branch-sync-head-diverged')],
    ['hands off', { state: 'handed-off', reason: 'merge-conflict', successorRunId: 'run-9' }, syncId => release('superseded', 'branch-sync-' + syncId)],
    ['starts a successor', { state: 'completed', reason: 'successor-started', successorRunId: 'run-9' }, syncId => release('superseded', 'branch-sync-' + syncId)],
    ['finds the head already current', { state: 'completed', reason: 'already-current' }, () => release(null, null)],
  ]) {
    test('one job that ' + name + ' releases every request that joined it, not only its owner', async t => {
      const { store, refs, job, companyId, requestState } = await joined(t);
      const claimed = await store.claim({ owner: 'worker' });
      assert.equal(claimed.syncId, job.syncId);
      const ended = await store.terminate(claimed, patch);
      assert.equal(ended.state, patch.state);
      assert.equal((await store.read(job.syncId)).state, patch.state);
      for (const ref of refs) assert.deepEqual(await requestState(ref, companyId), expected(job.syncId));
      assert.equal(await store.reconcile(), 0, 'nothing is left to repair');
    });
  }

  test('a request is held only by an active refresh of its own company and never revived from a final state', async t => {
    const { store, companyId, otherCompanyId, addRequest, requestState } = await make(t);
    const [own, otherCompany, recorded, conflict, superseded, unknown] = ['own', 'other', 'recorded', 'conflict', 'superseded', 'unknown'].map(name => requestRef('run-' + name));
    await addRequest(own, companyId);
    await addRequest(otherCompany, otherCompanyId);
    await addRequest(recorded, companyId, 'recorded');
    await addRequest(conflict, companyId, 'ownership-conflict', 'cause');
    await addRequest(superseded, companyId, 'superseded', 'branch-sync-old');
    const { job } = await store.enqueue(enqueueInput({ companyId, requestRef: own }));
    assert.deepEqual(await store.bindRequest(otherCompany, otherCompanyId, job.syncId), { bound: false, reason: 'request-unavailable' });
    assert.deepEqual(await store.bindRequest(unknown, companyId, job.syncId), { bound: false, reason: 'request-unavailable' });
    assert.equal(await requestState(otherCompany, otherCompanyId).then(value => value.state), null);
    assert.deepEqual(await store.bindRequest(otherCompany, companyId, job.syncId), { bound: false, reason: 'request-unavailable' });
    for (const ref of [recorded, conflict, superseded]) assert.equal((await store.bindRequest(ref, companyId, job.syncId)).bound, false);
    assert.deepEqual(await requestState(recorded, companyId), { state: 'recorded', reason: null });
    assert.deepEqual(await requestState(conflict, companyId), { state: 'ownership-conflict', reason: 'cause' });
    assert.deepEqual(await requestState(superseded, companyId), { state: 'superseded', reason: 'branch-sync-old' });
    assert.deepEqual(await store.bindRequest(own, companyId, job.syncId), { bound: true });
  });

  test('a job releases only requests of its own company that are still held for exactly that job', async t => {
    const { store, companyId, otherCompanyId, addRequest, requestState } = await make(t);
    const own = requestRef('run-own'), foreign = requestRef('run-foreign'), newer = requestRef('run-newer'), recorded = requestRef('run-recorded');
    const { job } = await store.enqueue(enqueueInput({ companyId, requestRef: own }));
    await addRequest(own, companyId);
    await store.bindRequest(own, companyId, job.syncId);
    // Same hold reason in another company, another generation and a request recorded meanwhile.
    await addRequest(foreign, otherCompanyId, 'sync-pending', 'branch-sync-' + job.syncId);
    await addRequest(newer, companyId, 'sync-pending', 'branch-sync-sync-newer');
    await addRequest(recorded, companyId, 'recorded', 'branch-sync-' + job.syncId);
    await store.terminate(await store.claim({ owner: 'worker' }), { state: 'completed', reason: 'successor-started' });
    assert.deepEqual(await requestState(own, companyId), release('superseded', 'branch-sync-' + job.syncId));
    assert.deepEqual(await requestState(foreign, otherCompanyId), held(job.syncId));
    assert.deepEqual(await requestState(newer, companyId), held('sync-newer'));
    assert.deepEqual(await requestState(recorded, companyId), { state: 'recorded', reason: 'branch-sync-' + job.syncId });
  });

  test('a request cannot be held by a refresh that finished first and stays eligible', async t => {
    const { store, companyId, addRequest, requestState } = await make(t);
    const early = requestRef('run-early'), late = requestRef('run-late');
    await addRequest(early, companyId);
    await addRequest(late, companyId, 'verification-failed', 'base-drift');
    const { job } = await store.enqueue(enqueueInput({ companyId, requestRef: early }));
    await store.bindRequest(early, companyId, job.syncId);
    await store.terminate(await store.claim({ owner: 'worker' }), { state: 'completed', reason: 'already-current' });
    // The second request saw the refresh before it ended and tries to join after it ended.
    assert.deepEqual(await store.bindRequest(late, companyId, job.syncId), { bound: false, reason: 'sync-finished' });
    assert.deepEqual(await requestState(late, companyId), { state: 'verification-failed', reason: 'base-drift' });
    assert.deepEqual(await requestState(early, companyId), release(null, null));
    assert.equal(await store.reconcile(), 0);
  });

  test('requests held for a job that ended without its release are repaired by the next claim, idempotently', async t => {
    const { store, refs, job, companyId, requestState, forceTerminal } = await joined(t, { count: 2 });
    // The worker wrote the terminal job and stopped before releasing the requests.
    await forceTerminal(job.syncId, 'blocked', 'merge-conflict-unresolved');
    assert.deepEqual(await requestState(refs[0], companyId), held(job.syncId));
    assert.equal(await store.claim({ owner: 'worker' }), null);
    for (const ref of refs) assert.deepEqual(await requestState(ref, companyId), release('verification-failed', 'branch-sync-merge-conflict-unresolved'));
    assert.equal(await store.reconcile(), 0);
    assert.equal(await store.claim({ owner: 'worker' }), null);
  });

  test('a hold from an older generation does not override a request now held by a newer refresh', async t => {
    const { store, companyId, addRequest, requestState, forceTerminal } = await make(t);
    const ref = requestRef('run-1');
    await addRequest(ref, companyId);
    const first = (await store.enqueue(enqueueInput({ companyId, requestRef: ref }))).job;
    await store.bindRequest(ref, companyId, first.syncId);
    await forceTerminal(first.syncId, 'completed', 'already-current');
    const second = (await store.enqueue(enqueueInput({ companyId, requestRef: ref, authorizedHeadSha: sha('b') }))).job;
    assert.equal(second.generation, 2);
    // The request moved on to the newer refresh before the older release was repaired.
    assert.deepEqual(await store.bindRequest(ref, companyId, second.syncId), { bound: true });
    assert.equal(await store.reconcile(), 0);
    assert.deepEqual(await requestState(ref, companyId), held(second.syncId));
    await store.terminate(await store.claim({ owner: 'worker' }), { state: 'blocked', reason: 'sync-disabled' });
    assert.deepEqual(await requestState(ref, companyId), release('verification-failed', 'branch-sync-sync-disabled'));
  });

  test('a slow worker cannot end the job or release its requests after it lost the claim', async t => {
    const { store, refs, job, companyId, requestState, expireClaim } = await joined(t, { count: 2 });
    const slow = await store.claim({ owner: 'slow' });
    await expireClaim(job.syncId);
    const fresh = await store.claim({ owner: 'fresh' });
    await assert.rejects(store.terminate(slow, { state: 'blocked', reason: 'late' }), FenceLost);
    await assert.rejects(store.save(slow, { state: 'completed', reason: 'late' }), FenceLost);
    assert.equal((await store.read(job.syncId)).state, 'queued');
    for (const ref of refs) assert.deepEqual(await requestState(ref, companyId), held(job.syncId));
    await assert.rejects(store.terminate(fresh, { state: 'retry-wait' }), /terminal state/);
    await store.terminate(fresh, { state: 'handed-off', reason: 'merge-conflict', successorRunId: 'run-9' });
    for (const ref of refs) assert.deepEqual(await requestState(ref, companyId), release('superseded', 'branch-sync-' + job.syncId));
  });

  test('a save with a terminal state releases the held requests as well', async t => {
    const { store, refs, job, companyId, requestState } = await joined(t, { count: 2 });
    await store.save(await store.claim({ owner: 'worker' }), { state: 'blocked', reason: 'run-missing' });
    for (const ref of refs) assert.deepEqual(await requestState(ref, companyId), release('verification-failed', 'branch-sync-run-missing'));
    assert.equal((await store.read(job.syncId)).state, 'blocked');
  });

  test('requests racing a terminal job end up held by an active job or released, never held for a finished one', async t => {
    for (let round = 0; round < 5; round++) {
      const { store, companyId, addRequest, requestState } = await make(t);
      const refs = Array.from({ length: 6 }, (_, index) => requestRef('run-' + index));
      for (const ref of refs) await addRequest(ref, companyId);
      const { job } = await store.enqueue(enqueueInput({ companyId, requestRef: refs[0] }));
      const claimed = await store.claim({ owner: 'worker' });
      const outcomes = await Promise.all([...refs.map(ref => store.bindRequest(ref, companyId, job.syncId)),
        store.terminate(claimed, { state: 'completed', reason: 'successor-started', successorRunId: 'run-9' })]);
      for (const [index, ref] of refs.entries()) {
        const state = await requestState(ref, companyId);
        assert.notEqual(state.state, 'sync-pending', 'request ' + index + ' was left held for a finished job');
        // A request that was held is superseded with the job; one that was refused was never touched.
        assert.deepEqual(state, outcomes[index].bound ? release('superseded', 'branch-sync-' + job.syncId) : release(null, null));
      }
      assert.equal(await store.reconcile(), 0);
    }
  });
}
