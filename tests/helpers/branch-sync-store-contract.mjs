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
}
