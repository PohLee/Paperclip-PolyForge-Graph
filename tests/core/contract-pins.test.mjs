import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CompanyControlPlane, GraphEngine, MemoryStore, runValidationDigest } from '../../src/core/index.mjs';

test('publication and emergency freeze hold pinned runs until the owner unfreezes and the Host updates pins', async () => {
  const store = new MemoryStore();
  const engine = new GraphEngine({ store });
  const project = { id: 'project', ownerId: 'owner' };
  const actor = { kind: 'human', id: 'owner', roles: ['human-owner'] };
  const identity = { id: 'billing', section: 'technical' };
  const first = 'a'.repeat(40), second = 'b'.repeat(40);
  const pin = { contractId: identity.id, section: identity.section, commit: first };
  const input = { projectId: project.id };
  await store.write({ revision: 1, packs: {}, audit: [], idempotency: {}, decisions: [], runs: {
    work: { id: 'work', status: 'running', input, pack: {}, graph: { start: 'work', nodes: [{ id: 'work', type: 'task' }], edges: [] }, nodeStates: { work: { status: 'pending' } }, conflicts: [], contract_pins: [pin] },
    publication: { id: 'publication', status: 'completed', input },
  } }, 0);
  const publication = { repository: 'org/repo', section: pin.section, contractId: pin.contractId };
  await engine.recordContractMerge('publication', { ...publication, pullNumber: 1, mergeCommitSha: first, supersedes: null });
  await engine.assertCurrentContractPins('work');
  await engine.freezeContract({ project, actor, contractId: pin.contractId, reason: 'Emergency', idempotencyKey: 'freeze' });
  assert.equal((await engine.getRun('work')).status, 'paused');
  await assert.rejects(engine.assertCurrentContractPins('work'), /Frozen contract/);
  await engine.recordContractMerge('publication', { ...publication, pullNumber: 2, mergeCommitSha: second, supersedes: first });
  await engine.unfreezeContract({ project, actor, contractId: pin.contractId, reason: 'Reassessed', idempotencyKey: 'unfreeze' });
  await assert.rejects(engine.assertCurrentContractPins('work'), /Stale or unknown/);
  const pins = [{ ...pin, commit: second }];
  await engine.updateContractPins({ runId: 'work', pins, actor: { kind: 'system', id: 'host', roles: [] },
    reason: 'PE reassessment', idempotencyKey: 'update', expectedRunDigest: runValidationDigest(await engine.getRun('work')) });
  await engine.assertCurrentContractPins('work');
  assert.deepEqual((await engine.getRun('work')).contract_pins, pins);
  assert.ok((await engine.getRun('work')).contractPinsUpdatedAt);
  await engine.recordContractMerge('publication', { ...publication, contractId: 'replacement', pullNumber: 3,
    mergeCommitSha: 'c'.repeat(40), supersedes: second });
  await assert.rejects(engine.assertCurrentContractPins('work'), /Stale or unknown/);
  const replacement = [{ ...pin, contractId: 'replacement', commit: 'c'.repeat(40) }];
  await engine.updateContractPins({ runId: 'work', pins: replacement, actor: { kind: 'system', id: 'host', roles: [] },
    reason: 'Use the superseding contract', idempotencyKey: 'replacement', expectedRunDigest: runValidationDigest(await engine.getRun('work')) });
  await engine.resumeRun({ runId: 'work', actor, reason: 'Pins updated' });
  assert.equal((await engine.getRun('work')).status, 'running');
  await engine.assertCurrentContractPins('work');
});

test('shared SHA-256 commits preserve unrelated pins and ambiguous cross-ID predecessors', async () => {
  const store = new MemoryStore(), engine = new GraphEngine({ store });
  const graph = { start: 'task', nodes: [{ id: 'task', type: 'task' }], edges: [] };
  const shared = 'a'.repeat(64), next = 'b'.repeat(64), other = 'c'.repeat(64);
  const pin = (contractId, commit) => ({ contractId, commit, section: 'product' });
  const work = id => ({ id, status: 'running', input: { projectId: 'project' }, graph, pack: {}, conflicts: [],
    nodeStates: { task: { status: 'pending', attempts: [] } }, contract_pins: [pin(id, shared)] });
  await store.write({ revision: 1, packs: {}, audit: [], decisions: [], idempotency: {},
    runs: { A: work('A'), B: work('B'), publisher: { id: 'publisher', status: 'completed', input: { projectId: 'project' } } } }, 0);
  let pullNumber = 0;
  const publish = (contractId, mergeCommitSha, supersedes = null) => engine.recordContractMerge('publisher', {
    repository: 'org/repo', section: 'product', contractId, mergeCommitSha, supersedes, pullNumber: ++pullNumber });
  await publish('A', shared); await publish('B', shared);
  await publish('C', other, shared);
  await engine.assertCurrentContractPins('A'); await engine.assertCurrentContractPins('B');
  await publish('B', next, shared);
  assert.equal((await engine.getRun('A')).status, 'running');
  await engine.assertCurrentContractPins('A');
  assert.equal((await engine.getRun('B')).status, 'paused');
  await assert.rejects(engine.assertCurrentContractPins('B'), /Stale/);
  await assert.rejects(engine.updateContractPins({ runId: 'B', pins: [pin('C', other)], reason: 'Inspect replacement',
    expectedRunDigest: runValidationDigest(await engine.getRun('B')), idempotencyKey: 'ambiguous',
    actor: { kind: 'system', id: 'host', roles: [] } }), /identities must be preserved/);
});

test('resolving a takeover cannot resume a run whose pinned contract was frozen meanwhile', async () => {
  const store = new MemoryStore();
  const engine = new GraphEngine({ store });
  const control = new CompanyControlPlane({ store, companyId: 'company' });
  const project = { id: 'project', ownerId: 'owner' };
  const actor = { kind: 'human', id: 'owner', roles: ['human-owner'] };
  const pin = { contractId: 'billing', section: 'technical', commit: 'a'.repeat(40) };
  const input = { projectId: project.id };
  await store.write({ revision: 1, packs: {}, audit: [], idempotency: {}, decisions: [], runs: {
    work: { id: 'work', status: 'running', input, pack: {}, graph: { start: 'work', nodes: [{ id: 'work', type: 'task' }], edges: [] }, nodeStates: { work: { status: 'pending' } }, conflicts: [], contract_pins: [pin] },
    publication: { id: 'publication', status: 'completed', input },
  } }, 0);
  await engine.recordContractMerge('publication', { repository: 'org/repo', section: pin.section, contractId: pin.contractId,
    pullNumber: 1, mergeCommitSha: pin.commit, supersedes: null });
  const { takeover } = await control.takeOver({ runId: 'work', nodeId: 'work', actor, reason: 'Inspect' });
  await engine.freezeContract({ project, actor, contractId: pin.contractId, reason: 'Emergency', idempotencyKey: 'freeze' });
  const resolve = outcome => control.resolveTakeover({ runId: 'work', takeoverId: takeover.id, outcome, actor, reason: 'Done' });
  await assert.rejects(resolve('resume'), /Frozen contract/);
  assert.equal((await engine.getRun('work')).status, 'paused');
  await resolve('stop');
  assert.equal((await engine.getRun('work')).status, 'stopped');
});
