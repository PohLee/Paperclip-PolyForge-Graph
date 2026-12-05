// Bounded gate integration: upstream checkpoints are synthetic; the pinned graph,
// real Graph engine, ADLC adapter, and publication authorization remain unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GraphEngine, MemoryStore, runValidationDigest } from '../../src/core/index.mjs';
import { authorizedDecision } from '../../src/host/contract-publication-authorization.mjs';

const stack = process.env.POLYFORGE_CTO_STACK ?? resolve('../PolyForge-Stacks');
const { pack } = await import(pathToFileURL(resolve(stack, 'shared/adlc/index.mjs')));
const { createAdlcHostApi } = await import(pathToFileURL(resolve(stack, 'shared/adlc/runtime/host-api.mjs')));
const cto = { id: 'configured-cto', kind: 'agent', roles: ['cto-caio'], executionId: 'independent-cto-execution' };
const owner = { id: 'owner', kind: 'human', roles: ['human-owner'], executionId: null };
function evidenceFor(node, mode, refs) {
  return pack.decisionRules.find(rule => rule.type === node.decisionType && rule.mode === mode)
    .requiredEvidence.map(kind => ({ kind, summary: 'Synthetic reviewed checkpoint', subjectRefs: refs }));
}
async function fixture(graphId, version, nodeId, completed, candidates, input, mode = 'manual') {
  const graph = pack.graphs.find(item => item.id === graphId && item.version === version);
  const node = graph.nodes.find(item => item.id === nodeId);
  const run = { id: 'bounded-run', packId: pack.id, packVersion: pack.version, status: 'running', mode, conflicts: [], pack, graph,
    input: { projectId: 'synthetic-project', ...input }, nodeStates: Object.fromEntries(graph.nodes.map(({ id }) => [id, {
      status: Object.hasOwn(completed, id) ? 'completed' : 'pending', outcome: completed[id], attempts: [], artifacts: candidates[id] ?? []
    }])) };
  const store = new MemoryStore();
  await store.write({ revision: 1, packs: {}, runs: { [run.id]: run }, audit: [], idempotency: {}, decisions: [] }, 0);
  const engine = new GraphEngine({ store });
  const api = createAdlcHostApi({ engine, runValidationDigest, resolveActor: ({ claimedActor }) => claimedActor });
  return { run, node, engine, api, store };
}

test('bounded G4 binds CTO role and configured publication authority', async () => {
  const f = await fixture('technical-design', '0.1.3', 'g4', { 'prepare-g4': null },
    { 'prepare-g4': [{ id: 'manifest', version: 'v1', kind: 'technical_approval_manifest' }] },
    { technical_approval_manifest: { id: 'manifest', version: 'v1' } });
  assert.ok(['cto', 'cto-caio'].includes(f.node.role));
  const pinnedCto = { ...cto, roles: [f.node.role] };
  const otherRole = f.node.role === 'cto' ? 'cto-caio' : 'cto';
  const evidence = evidenceFor(f.node, f.run.mode, [{ artifactId: 'manifest', version: 'v1' }]);
  const args = { runId: f.run.id, nodeId: 'g4', outcome: 'accept', reason: 'Synthetic review', evidence };
  const before = await f.store.read();
  await assert.rejects(f.api.decideNode({ ...args, actor: { ...cto, roles: [otherRole] } }), /CTO|required role/);
  await assert.rejects(f.api.decideNode({ ...args, actor: owner }), /CTO|required role/);
  assert.deepEqual(await f.store.read(), before);
  const result = await f.api.decideNode({ ...args, actor: pinnedCto });
  assert.equal(result.decision.outcome, 'accept');
  const current = await f.engine.getRun(f.run.id), decisions = await f.engine.listDecisions({ runId: f.run.id });
  const project = { ctoId: cto.id };
  assert.doesNotThrow(() => authorizedDecision(current, decisions, project, 'technical', result.decision.id,
    { id: 'manifest', revisionId: 'v1' }, 'manual'));
  assert.throws(() => authorizedDecision(current, decisions, { ctoId: 'other-cto' }, 'technical', result.decision.id,
    { id: 'manifest', revisionId: 'v1' }, 'manual'), /authoriz/i);
});

test('bounded G5 retains distinct owner-only manual authority', async () => {
  const f = await fixture('verification', '0.1.8', 'g5', { modernize: null, 'modernize-route': 'MODERNIZE',
    'review-head': null, 'review-route': 'pass', 'verify-head': null, 'acceptance-gate': 'accept', 'prepare-g5': null },
    { 'verify-head': [{ id: 'qa', version: '1', kind: 'verification_manifest' }],
      'prepare-g5': [{ id: 'head', version: '1', kind: 'merge_pr_head' }] }, { merge_context: 'ready' });
  assert.ok(['cto', 'cto-caio'].includes(f.node.role));
  const refs = [{ artifactId: 'qa', version: '1' }, { artifactId: 'head', version: '1' }];
  const args = { runId: f.run.id, nodeId: 'g5', outcome: 'accept', reason: 'Synthetic owner review', evidence: evidenceFor(f.node, f.run.mode, refs) };
  const before = await f.store.read();
  await assert.rejects(f.engine.decideNode({ ...args, actor: cto }), /human|required role/i);
  assert.deepEqual(await f.store.read(), before);
  assert.equal((await f.engine.decideNode({ ...args, actor: owner })).decision.outcome, 'accept');
});
