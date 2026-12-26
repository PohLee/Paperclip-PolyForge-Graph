import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphEngine, MemoryStore, FileStore, runValidationDigest } from '../../src/core/index.mjs';

const human = { id: 'user-1', kind: 'human', roles: ['owner', 'human-owner'], executionId: 'ui-1' };
const maker = { id: 'agent-maker', kind: 'agent', roles: ['maker'], executionId: 'exec-maker' };
const reviewer = { id: 'agent-reviewer', kind: 'agent', roles: ['reviewer'], executionId: 'exec-reviewer' };
const rules = [
  { type: 'route', mode: 'manual', allowedKinds: ['human'], allowedRoles: ['owner'] },
  { type: 'review', mode: 'manual', allowedKinds: ['agent'], allowedRoles: ['reviewer'] },
  { type: 'product', mode: 'manual', allowedKinds: ['human'], allowedRoles: ['owner'] },
];
const graph = {
  id: 'design', version: '1', start: 'route',
  nodes: [
    { id: 'route', type: 'decision', role: 'owner', decisionType: 'route' },
    { id: 'minor', type: 'task', role: 'maker' },
    { id: 'major', type: 'task', role: 'maker' },
    { id: 'join', type: 'join', mode: 'all' },
    { id: 'end', type: 'end' },
  ],
  edges: [
    { from: 'route', to: 'minor', when: 'minor' }, { from: 'route', to: 'major', when: 'major' },
    { from: 'minor', to: 'join' }, { from: 'major', to: 'join' }, { from: 'join', to: 'end' },
  ],
};
const pack = (version = '1', g = graph) => ({ id: 'adlc', version, graphs: [g], decisionRules: rules });

const standardGraph = { id: 'standard', version: '1', start: 'work', nodes: [{ id: 'work', type: 'task', role: 'maker' }], edges: [] };
const admittedGraph = { ...standardGraph, id: 'admitted',
  hostAdmission: { standardGraphId: 'standard', reviewedNodeId: 'work', admissionOnlyInputs: ['scope', 'preflight'] } };
const admissionPack = { id: 'admission-fixture', version: '1', graphs: [admittedGraph, standardGraph] };
const admittedStart = { packId: admissionPack.id, packVersion: admissionPack.version, graphId: admittedGraph.id, actor: human,
  admission: { outcome: 'eligible', reviewer: reviewer.id }, idempotencyKey: 'admitted-start',
  input: { scope: 'narrow', preflight: 'verified', brief: 'Update guide', product_decision_refs: [] } };

test('host-admitted start replays only the original admission', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(admissionPack);
  const run = await engine.startRun(admittedStart);
  assert.equal((await engine.startRun(admittedStart)).id, run.id);
  await assert.rejects(engine.startRun({ ...admittedStart, admission: { outcome: 'standard' } }),
    /Idempotency key reused with different request or actor/);
});

test('reviewed submission replays only the original trusted review', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(admissionPack);
  const run = await engine.startRun(admittedStart);
  const submission = { runId: run.id, nodeId: 'work', actor: maker, idempotencyKey: 'reviewed-submit',
    submissionReview: { outcome: 'eligible', evidenceRef: 'check/1' } };
  const submitted = await engine.submitNode(submission);
  assert.deepEqual(await engine.submitNode(submission), submitted);
  await assert.rejects(engine.submitNode({ ...submission, submissionReview: { outcome: 'eligible', evidenceRef: 'check/2' } }),
    /Idempotency key reused with different request or actor/);
});

test('both host admission outcomes require manual mode', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(admissionPack);
  for (const outcome of ['eligible', 'standard']) {
    await assert.rejects(engine.startRun({ ...admittedStart, mode: 'autonomous', admission: { outcome } }), /manual run/);
  }
});

test('a graph can declare assisted admission without granting autonomous or caller authority', async () => {
  const engine = new GraphEngine();
  const graph = { ...admittedGraph, hostAdmission: { ...admittedGraph.hostAdmission, modes: ['manual', 'assisted'] } };
  await engine.registerPack({ ...admissionPack, graphs: [graph, standardGraph] });
  const run = await engine.startRun({ ...admittedStart, mode: 'assisted' });
  assert.equal(run.mode, 'assisted');
  assert.equal(run.graph.id, graph.id);
  await assert.rejects(engine.startRun({ ...admittedStart, mode: 'autonomous', idempotencyKey: 'autonomous' }), /allowed mode/);
  await assert.rejects(engine.startRun({ ...admittedStart, actor: maker, mode: 'assisted', idempotencyKey: 'caller-admission' }),
    /Invalid trusted Graph admission/);
});

test('host admission validates the list of admission-only input keys', async () => {
  const engine = new GraphEngine();
  for (const admissionOnlyInputs of ['scope', null, [''], [7]]) {
    const graph = { ...admittedGraph, hostAdmission: { ...admittedGraph.hostAdmission, admissionOnlyInputs } };
    await assert.rejects(engine.registerPack({ ...admissionPack, graphs: [graph, standardGraph] }), /admissionOnlyInputs/);
  }
});

test('standard routing strips the pack-declared keys at start and after submission', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(admissionPack);
  const source = await engine.startRun(admittedStart);
  assert.deepEqual(source.input, admittedStart.input);
  const fallback = await engine.startRun({ ...admittedStart, admission: { outcome: 'standard' }, idempotencyKey: 'standard-start' });
  const submitted = await engine.submitNode({ runId: source.id, nodeId: 'work', actor: maker, idempotencyKey: 'standard-submit',
    submissionReview: { outcome: 'standard', reason: 'Outside the admitted scope' } });
  const routed = await engine.getRun(submitted.standardRoute.targetRunId);
  const standardInput = { brief: admittedStart.input.brief, product_decision_refs: [] };
  assert.deepEqual(fallback.input, standardInput);
  assert.deepEqual(routed.input, { ...standardInput, parentRunId: source.id, deliveryId: source.id });
  assert.equal(routed.mode, 'manual');
});

test('pins pack and graph, selects one branch, and completes ALL join', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(pack());
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human, idempotencyKey: 'start-a' });
  assert.equal((await engine.getReadyNodes(run.id))[0].id, 'route');
  await engine.decideNode({ runId: run.id, nodeId: 'route', actor: human, outcome: 'minor', reason: 'Small adjustment', idempotencyKey: 'route-a' });
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((n) => n.id), ['minor']);
  await engine.submitNode({ runId: run.id, nodeId: 'minor', actor: maker, output: { version: 'v1' } });
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((n) => n.id), ['join']);
  await engine.submitNode({ runId: run.id, nodeId: 'join', actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'end', actor: human });
  assert.equal((await engine.getRun(run.id)).status, 'completed');
  assert.equal((await engine.listDecisions({ runId: run.id })).length, 1);
  await engine.registerPack(pack('2', { ...graph, version: '2' }));
  assert.equal((await engine.getRun(run.id)).graph.version, '1');
});

test('work items classify automatic, human, and agent work from the pinned Pack rule', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(pack());
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human });
  assert.deepEqual((await engine.getWorkItems(run.id)).map(({ nodeId, kind, operation }) => [nodeId, kind, operation]),
    [['route', 'human', 'decide']]);
  await engine.decideNode({ runId: run.id, nodeId: 'route', actor: human, outcome: 'minor', reason: 'Minor route' });
  assert.deepEqual((await engine.getWorkItems(run.id)).map(({ nodeId, kind, role }) => [nodeId, kind, role]),
    [['minor', 'agent', 'maker']]);
  await engine.submitNode({ runId: run.id, nodeId: 'minor', actor: maker });
  assert.deepEqual((await engine.getWorkItems(run.id)).map(({ nodeId, kind }) => [nodeId, kind]), [['join', 'automatic']]);
});

test('work eligibility honors allowedRoles before offering an agent dispatch', async () => {
  const routeGraph = { id: 'route-only', version: '1', start: 'route',
    nodes: [{ id: 'route', type: 'decision', role: 'maker' }, { id: 'end', type: 'end' }],
    edges: [{ from: 'route', to: 'end', when: 'go' }] };
  const engine = new GraphEngine();
  await engine.registerPack({ id: 'policy', version: '1', graphs: [routeGraph], decisionRules: [
    { type: 'route', mode: 'manual', allowedKinds: ['agent'], allowedRoles: ['reviewer'] },
  ] });
  const run = await engine.startRun({ packId: 'policy', packVersion: '1', graphId: 'route-only', actor: human });
  assert.equal((await engine.getWorkItems(run.id))[0].kind, 'blocked');
  await assert.rejects(engine.decideNode({ runId: run.id, nodeId: 'route', actor: maker, outcome: 'go', reason: 'Try' }), /Decision role not allowed/);
});

test('pinned Pack role authorization accepts its namespaced human role and rejects another Pack role', async () => {
  const graph = { id: 'brand-foundation', version: '1', start: 'accept-brand-foundation',
    nodes: [
      { id: 'accept-brand-foundation', type: 'decision', role: 'creative-director', decisionType: 'brand-foundation-disposition' },
      { id: 'end', type: 'end' },
    ],
    edges: [{ from: 'accept-brand-foundation', to: 'end', when: 'ready' }],
  };
  const engine = new GraphEngine();
  await engine.registerPack({ id: 'creative-team', version: '1', graphs: [graph], decisionRules: [
    { type: 'brand-foundation-disposition', mode: 'manual', requiresHuman: true,
      allowedKinds: ['human'], allowedRoles: ['creative-director'] },
  ] });
  const run = await engine.startRun({ packId: 'creative-team', packVersion: '1', graphId: 'brand-foundation', actor: human });
  const creativeOwner = { id: human.id, kind: 'human', roles: ['human-owner', 'creative-team:creative-director'], executionId: null };
  const accepted = await engine.decideNode({ runId: run.id, nodeId: 'accept-brand-foundation', actor: creativeOwner,
    outcome: 'ready', reason: 'Approved the pinned brand foundation.' });
  assert.equal(accepted.decision.actor.id, creativeOwner.id);
  assert.deepEqual(accepted.decision.actor.roles, creativeOwner.roles);

  const otherPackRun = await engine.startRun({ packId: 'creative-team', packVersion: '1', graphId: 'brand-foundation', actor: human });
  const otherPackOwner = { ...creativeOwner, roles: ['human-owner', 'adlc:creative-director'] };
  await assert.rejects(engine.decideNode({ runId: otherPackRun.id, nodeId: 'accept-brand-foundation', actor: otherPackOwner,
    outcome: 'ready', reason: 'Cross-Pack role must not authorize this decision.' }), /Actor lacks required role: creative-director/);
});

test('a Pack namespace cannot grant the global human-owner authority', async () => {
  const engine = new GraphEngine();
  await engine.registerPack({ id: 'domain', version: '1', graphs: [{ id: 'approval', version: '1', start: 'approve',
    nodes: [{ id: 'approve', type: 'decision', role: 'human-owner', decisionType: 'approval' }], edges: [] }],
    decisionRules: [{ type: 'approval', mode: 'manual', requiresHuman: true, allowedKinds: ['human'], allowedRoles: ['human-owner'] }] });
  const run = await engine.startRun({ packId: 'domain', packVersion: '1', graphId: 'approval', actor: human });
  await assert.rejects(engine.decideNode({ runId: run.id, nodeId: 'approve',
    actor: { ...human, roles: ['domain:human-owner'] }, outcome: 'approved', reason: 'Cannot elevate a domain role.' }), /required role/);
  assert.deepEqual(await engine.getRun(run.id), run);
});

test('work items classify independent review using the review rule', async () => {
  const reviewed = { id: 'reviewed', version: '1', start: 'make',
    nodes: [{ id: 'make', type: 'task', role: 'maker', review: { supervisorRole: 'reviewer', decisionType: 'review' } },
      { id: 'end', type: 'end' }], edges: [{ from: 'make', to: 'end' }] };
  const engine = new GraphEngine();
  await engine.registerPack({ id: 'review-pack', version: '1', graphs: [reviewed], decisionRules: [
    { type: 'review', mode: 'manual', allowedKinds: ['human'], requiresHuman: true },
  ] });
  const run = await engine.startRun({ packId: 'review-pack', packVersion: '1', graphId: 'reviewed', actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'make', actor: maker,
    artifacts: [{ id: 'artifact', version: '1', kind: 'design' }] });
  await engine.recordSelfReview({ runId: run.id, nodeId: 'make', actor: maker, artifactVersion: '1' });
  assert.deepEqual((await engine.getWorkItems(run.id)).map(({ nodeId, phase, kind, operation }) =>
    [nodeId, phase, kind, operation]), [['make', 'supervisor', 'human', 'review']]);
});

test('supervisor work lists the pinned policy and aggregates missing and stale evidence bindings', async () => {
  const graph = { id: 'reviewed', version: '1', start: 'make', nodes: [
    { id: 'make', type: 'task', role: 'maker', review: { supervisorRole: 'reviewer', decisionType: 'inspection' } },
    { id: 'end', type: 'end' },
  ], edges: [{ from: 'make', to: 'end' }] };
  const engine = new GraphEngine();
  const requiredEvidence = ['artifact_version', 'review_findings', 'self_review_history', 'checks'];
  const rule = { type: 'inspection', mode: 'manual', allowedRoles: ['reviewer'], requiredEvidence };
  await engine.registerPack({ id: 'review-pack', version: '1', graphs: [graph], decisionRules: [
    { ...rule, mode: 'automatic', requiredEvidence: ['wrong_mode'] }, rule,
  ] });
  const run = await engine.startRun({ packId: 'review-pack', packVersion: '1', graphId: 'reviewed', actor: human });
  await engine.registerPack({ id: 'review-pack', version: '2', graphs: [graph], decisionRules: [
    { ...rule, requiredEvidence: ['wrong_version'] },
  ] });
  const action = { runId: run.id, nodeId: 'make' };
  await engine.submitNode({ ...action, actor: maker, artifacts: [
    { id: 'candidate', version: '1' }, { id: 'report', version: '1' },
  ] });
  await engine.recordSelfReview({ ...action, actor: maker, artifactVersion: '1', findings: [{ severity: 'P1' }] });
  await engine.recordSelfReview({ ...action, actor: maker, artifactVersion: '2',
    revisedArtifact: { id: 'candidate', version: '2' } });

  const [item] = await engine.getWorkItems(run.id);
  assert.equal(item.operation, 'review');
  assert.deepEqual(item.requiredEvidence, requiredEvidence);
  assert.deepEqual(item.candidateRefs, [{ artifactId: 'candidate', version: '2' }, { artifactId: 'report', version: '1' }]);
  assert.deepEqual(item.selfReviewRef, { ...action, attempt: 1, round: 2 });
  const review = { ...action, actor: reviewer, outcome: 'accept', reason: 'Independently verified' };
  const digest = runValidationDigest(await engine.getRun(run.id));
  await assert.rejects(engine.reviewWork({ ...review, evidence: [
    { kind: 'artifact_version', subjectRefs: [{ artifactId: 'candidate', version: '1' }, item.candidateRefs[1]] },
    { kind: 'review_findings' },
  ] }), { message: [
    'Evidence artifact_version does not reference current candidate candidate@2',
    'Evidence review_findings does not reference current candidate candidate@2',
    'Evidence review_findings does not reference current candidate report@1',
    'Missing required evidence: self_review_history',
    'Missing required evidence: checks',
  ].join('\n') });
  await assert.rejects(engine.reviewWork({ ...review, evidence: requiredEvidence.slice(0, -1).map(kind => ({
    kind, subjectRefs: item.candidateRefs,
    ...(kind === 'self_review_history' && { selfReviewRef: { ...item.selfReviewRef, round: 1 } }),
  })) }), { message: 'Missing required evidence: checks\nEvidence self_review_history does not reference current self-review occurrence at attempt 1, round 2' });
  assert.equal(runValidationDigest(await engine.getRun(run.id)), digest);
  assert.deepEqual(await engine.listDecisions({ runId: run.id }), []);

  const accepted = await engine.reviewWork({ ...review, evidence: item.requiredEvidence.map(kind => ({
    kind, subjectRefs: item.candidateRefs, ...(kind === 'self_review_history' && { selfReviewRef: item.selfReviewRef }),
  })) });
  assert.equal(accepted.node.status, 'completed');
  assert.equal(accepted.decision.type, 'inspection');
});

test('ALL join waits for both activated branches', async () => {
  const both = { ...graph, edges: graph.edges.map((edge) => edge.from === 'route' ? { from: edge.from, to: edge.to, when: 'both' } : edge) };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', both));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human });
  await engine.decideNode({ runId: run.id, nodeId: 'route', actor: human, outcome: 'both', reason: 'Compare both' });
  await engine.submitNode({ runId: run.id, nodeId: 'minor', actor: maker });
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((n) => n.id), ['major']);
  await engine.submitNode({ runId: run.id, nodeId: 'major', actor: maker });
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((n) => n.id), ['join']);
});

test('self review stops at five and supervisor identity is independent; rework keeps history', async () => {
  const workGraph = { id: 'work', version: '1', start: 'work', nodes: [{ id: 'work', type: 'task', role: 'maker', review: { supervisorRole: 'reviewer', maxSelfReviews: 5 } }, { id: 'end', type: 'end' }], edges: [{ from: 'work', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', workGraph));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'work', actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'work', actor: maker, artifacts: [{ id: 'code', version: 'v1' }] });
  for (let round = 1; round <= 5; round++) {
    const state = await engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker, artifactVersion: 'v1', findings: [{ severity: 'P1', status: 'open' }] });
    assert.equal(state.status, round === 5 ? 'awaiting_supervisor_review' : 'awaiting_self_review');
  }
  await assert.rejects(engine.reviewWork({ runId: run.id, nodeId: 'work', actor: { ...maker, roles: ['reviewer'] }, outcome: 'accept', reason: 'Same agent' }), /independent/);
  await engine.reviewWork({ runId: run.id, nodeId: 'work', actor: reviewer, outcome: 'rework', reason: 'Fix P1' });
  assert.equal((await engine.getReadyNodes(run.id))[0].id, 'work');
  await engine.submitNode({ runId: run.id, nodeId: 'work', actor: maker, artifacts: [{ id: 'code', version: 'v2' }] });
  await engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker, artifactVersion: 'v2', findings: [] });
  await engine.reviewWork({ runId: run.id, nodeId: 'work', actor: reviewer, outcome: 'accept', reason: 'Verified' });
  assert.equal((await engine.getRun(run.id)).nodeStates.work.attempts.length, 2);
});

test('independent review node rejects same execution and stale downstream is invalidated', async () => {
  const g = { id: 'verify', version: '1', start: 'build', nodes: [{ id: 'build', type: 'task', role: 'maker' }, { id: 'verify', type: 'task', role: 'reviewer', independentOf: ['build'] }, { id: 'end', type: 'end' }], edges: [{ from: 'build', to: 'verify' }, { from: 'verify', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'verify', actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'build', actor: maker, artifacts: [{ id: 'code', version: 'v1' }] });
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'verify', actor: { ...maker, roles: ['reviewer'] } }), /Independent/);
  await engine.submitNode({ runId: run.id, nodeId: 'verify', actor: { ...maker, roles: ['reviewer'], executionId: 'separate-review-session' }, evidence: [{ artifactId: 'code', version: 'v1' }] });
  await engine.invalidateEvidence({ runId: run.id, nodeId: 'build', actor: human, reason: 'Code changed' });
  const updated = await engine.getRun(run.id);
  assert.equal(updated.nodeStates.verify.status, 'pending');
  assert.equal(updated.nodeStates.verify.evidence, undefined);
  assert.equal(updated.nodeStates.verify.attempts.length, 1);
});

test('human conflict survives restart; duplicate callback is idempotent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-core-'));
  try {
    const path = join(dir, 'state.json');
    const first = new GraphEngine({ store: new FileStore(path) });
    await first.registerPack(pack());
    const started = await first.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human, idempotencyKey: 'same' });
    assert.equal((await first.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human, idempotencyKey: 'same' })).id, started.id);
    const conflict = await first.openConflict({ runId: started.id, actor: maker, positions: { cpo: { stance: 'go' }, cto: { stance: 'block' } }, unresolved: ['risk'], reason: 'No agreement' });
    const second = new GraphEngine({ store: new FileStore(path) });
    assert.equal((await second.getRun(started.id)).status, 'paused');
    await assert.rejects(second.resumeRun({ runId: started.id, actor: human, reason: 'Try' }), /Unresolved/);
    const resolution = { runId: started.id, conflictId: conflict.id,
      expectedRunDigest: runValidationDigest(await second.getRun(started.id)), actor: human, outcome: 'modify',
      reason: 'Reduce scope', idempotencyKey: 'resolve' };
    await assert.rejects(second.resolveConflict({ ...resolution, actor: maker }), /human owner/);
    await assert.rejects(second.resolveConflict({ ...resolution, actor: { ...human, roles: ['member'] } }), /human owner/);
    await assert.rejects(second.resolveConflict({ ...resolution, expectedRunDigest: undefined }), /Missing conflict decision run digest/);
    await assert.rejects(second.resolveConflict({ ...resolution, expectedRunDigest: runValidationDigest(started) }), /Run changed since validation/);
    const resolved = await second.resolveConflict(resolution);
    assert.deepEqual(await second.resolveConflict(resolution), resolved);
    await assert.rejects(second.resolveConflict({ ...resolution, expectedRunDigest: runValidationDigest(await second.getRun(started.id)) }),
      /Idempotency key reused with different request or actor/);
    assert.equal((await second.getRun(started.id)).status, 'running');
    assert.equal((await second.listDecisions({ runId: started.id })).length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('FileStore serializes revision checks across instances and only one same-revision write wins', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-core-cas-'));
  try {
    const path = join(dir, 'state.json');
    const first = new FileStore(path), second = new FileStore(path);
    const outcomes = await Promise.allSettled([
      first.write({ revision: 1, marker: 'first' }, 0),
      second.write({ revision: 1, marker: 'second' }, 0),
    ]);
    assert.equal(outcomes.filter((item) => item.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter((item) => item.status === 'rejected' && item.reason.name === 'RevisionConflict').length, 1);
    assert.equal((await first.read()).revision, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('FileStore resolves symlink aliases and releases its path lock after failed writes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-file-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'real'));
  try { await symlink(join(dir, 'real'), join(dir, 'alias'), 'junction'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('Symlink creation is unavailable in this environment');
    throw error;
  }
  const direct = new FileStore(join(dir, 'real', 'state.json'));
  const aliased = new FileStore(join(dir, 'alias', 'state.json'));
  await assert.rejects(direct.write({ revision: 1, value: 1n }, 0), /BigInt/);
  await aliased.write({ revision: 1, value: 'written through alias' }, 0);
  assert.equal((await direct.read()).value, 'written through alias');
});

test('decision artifacts become current upstream artifacts for required inputs', async () => {
  const g = { id: 'decision-input', version: '1', start: 'build', nodes: [
    { id: 'build', type: 'task', role: 'maker' },
    { id: 'route', type: 'decision', role: 'owner', decisionType: 'route', reworkTarget: 'build', reworkOutcome: 'rework' },
    { id: 'consume', type: 'task', role: 'maker', requiredInputs: ['decision-proof'] },
    { id: 'end', type: 'end' },
  ], edges: [{ from: 'build', to: 'route' }, { from: 'route', to: 'consume', when: 'go' },
    { from: 'consume', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'build', actor: maker });
  await engine.decideNode({ runId: run.id, nodeId: 'route', actor: human, outcome: 'go', reason: 'Proof recorded',
    artifacts: [{ kind: 'decision-proof', id: 'proof', version: 'v1' }] });
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((node) => node.id), ['consume']);
  assert.deepEqual((await engine.getRun(run.id)).nodeStates.route.artifacts, [{ kind: 'decision-proof', id: 'proof', version: 'v1' }]);

  const reworkRun = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  await engine.submitNode({ runId: reworkRun.id, nodeId: 'build', actor: maker });
  await engine.decideNode({ runId: reworkRun.id, nodeId: 'route', actor: human, outcome: 'rework', reason: 'Revise proof',
    artifacts: [{ kind: 'decision-proof', id: 'old-proof', version: 'v1' }] });
  const afterRework = (await engine.getRun(reworkRun.id)).nodeStates.route;
  assert.equal(afterRework.status, 'pending');
  assert.equal(afterRework.artifacts, undefined);
  assert.equal(afterRework.attempts.length, 1);

  const humanRun = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  await engine.submitNode({ runId: humanRun.id, nodeId: 'build', actor: maker });
  await engine.escalateNode({ runId: humanRun.id, nodeId: 'route', actor: human, reason: 'Needs owner' });
  await engine.resolveHumanGate({ runId: humanRun.id, expectedRunDigest: runValidationDigest(await engine.getRun(humanRun.id)), expectedDecisionId: (await engine.getRun(humanRun.id)).pendingHuman.escalationDecisionId, nodeId: 'route', actor: human, outcome: 'go', reason: 'Owner approved',
    artifacts: [{ kind: 'decision-proof', id: 'human-proof', version: 'v1' }] });
  assert.deepEqual((await engine.getReadyNodes(humanRun.id)).map((node) => node.id), ['consume']);
  assert.deepEqual((await engine.getRun(humanRun.id)).nodeStates.route.artifacts, [{ kind: 'decision-proof', id: 'human-proof', version: 'v1' }]);
  await engine.invalidateEvidence({ runId: humanRun.id, nodeId: 'build', actor: human, reason: 'Source changed' });
  const invalidated = (await engine.getRun(humanRun.id)).nodeStates.route;
  assert.equal(invalidated.artifacts, undefined);
  assert.equal(invalidated.attempts.length, 1);
});

test('product memory retains superseded history and protects active behavior', async () => {
  const engine = new GraphEngine();
  const first = await engine.recordProductDecision({ feature: 'login', actor: human, outcome: 'Keep password login', reason: 'Customers need fallback' });
  await assert.rejects(engine.assertProductChangeAllowed({ feature: 'login', changesBehavior: true }), /referenced/);
  const rejected = await engine.recordProductDecision({ feature: 'login', actor: human, status: 'rejected', outcome: 'Remove fallback', reason: 'Risk too high', supersedes: first.id });
  assert.deepEqual((await engine.getProductMemory('login')).active.map((item) => item.id), [first.id]);
  const second = await engine.recordProductDecision({ feature: 'login', actor: human, outcome: 'Use passkeys with fallback', reason: 'Improved security', supersedes: first.id, changeScope: ['login.authentication'] });
  const memory = await engine.getProductMemory('login');
  assert.equal(memory.history.length, 3);
  assert.deepEqual(memory.active.map((item) => item.id), [second.id]);
  assert.equal(memory.history.find((item) => item.id === rejected.id).status, 'rejected');
  await assert.rejects(engine.assertProductChangeAllowed({ feature: 'login', referencedDecisionIds: [second.id], approvedDecisionId: second.id, changesBehavior: true, changeScope: 'login.fallback-removal' }), /approved superseding/);
  await engine.assertProductChangeAllowed({ feature: 'login', referencedDecisionIds: [second.id], approvedDecisionId: second.id, changesBehavior: true, changeScope: 'login.authentication' });
  await assert.rejects(engine.recordProductDecision({ feature: 'login', actor: maker, outcome: 'Agent changed product', reason: 'No policy' }), /Agent product approval/);
});

test('feature work requires active product context and approved change scope', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(pack());
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human, input: { feature: 'login', changesBehavior: true, changeScope: 'login.authentication' } });
  await engine.decideNode({ runId: run.id, nodeId: 'route', actor: human, outcome: 'minor', reason: 'Update design' });
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'minor', actor: maker }), /Product context unresolved/);
  const old = await engine.recordProductDecision({ feature: 'login', actor: human, outcome: 'Password only', reason: 'Original constraint' });
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'minor', actor: maker, productDecisionRefs: [old.id], approvedChangeDecisionId: old.id }), /approved superseding/);
  const change = await engine.recordProductDecision({ feature: 'login', actor: human, outcome: 'Passkeys with fallback', reason: 'Approved change', supersedes: old.id, changeScope: ['login.authentication'] });
  await engine.submitNode({ runId: run.id, nodeId: 'minor', actor: maker, productDecisionRefs: [change.id], approvedChangeDecisionId: change.id });
  assert.equal((await engine.getRun(run.id)).nodeStates.minor.status, 'completed');
});

test('gate rework restarts plan and invalidates old implementation evidence', async () => {
  const g = {
    id: 'implementation', version: '1', start: 'plan',
    nodes: [
      { id: 'plan', type: 'task', role: 'maker' },
      { id: 'build', type: 'task', role: 'maker' },
      { id: 'test', type: 'task', role: 'reviewer', independentOf: ['build'] },
      { id: 'gate', type: 'decision', role: 'owner', decisionType: 'route', reworkTarget: 'plan', maxReworks: 1 },
      { id: 'end', type: 'end' },
    ],
    edges: [{ from: 'plan', to: 'build' }, { from: 'build', to: 'test' }, { from: 'test', to: 'gate' }, { from: 'gate', to: 'end', when: 'accept' }],
  };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'implementation', actor: human });
  const execute = async (version) => {
    await engine.submitNode({ runId: run.id, nodeId: 'plan', actor: maker, output: { version } });
    await engine.submitNode({ runId: run.id, nodeId: 'build', actor: maker, artifacts: [{ id: 'code', version }] });
    await engine.submitNode({ runId: run.id, nodeId: 'test', actor: reviewer, evidence: [{ artifactId: 'code', version }] });
  };
  await execute('v1');
  await engine.decideNode({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'rework', reason: 'Test coverage inadequate' });
  let current = await engine.getRun(run.id);
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((node) => node.id), ['plan']);
  assert.equal(current.nodeStates.test.evidence, undefined);
  assert.equal(current.nodeStates.test.attempts[0].evidence[0].version, 'v1');
  await execute('v2');
  await engine.decideNode({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'rework', reason: 'Still inadequate' });
  current = await engine.getRun(run.id);
  assert.equal(current.status, 'paused');
  await assert.rejects(engine.resumeRun({ runId: run.id, actor: human, reason: 'Continue' }), /Pending human/);
  await engine.resolveReworkLimit({ runId: run.id, expectedRunDigest: runValidationDigest(await engine.getRun(run.id)), expectedDecisionId: (await engine.getRun(run.id)).pendingHuman.decisionId, actor: human, outcome: 'continue', reason: 'One final attempt' });
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((node) => node.id), ['plan']);
});

test('Core fallback caps retries even when a Pack declares no run-wide limit', async () => {
  const g = { id: 'retry-loop', version: '1', start: 'work',
    nodes: [{ id: 'work', type: 'task', role: 'maker' }, { id: 'end', type: 'end' }],
    edges: [{ from: 'work', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  for (let n = 0; n < 6; n++) await engine.retryNode({ runId: run.id, nodeId: 'work', actor: human, reason: `Failed dispatch ${n}` });
  const stopped = await engine.retryNode({ runId: run.id, nodeId: 'work', actor: human, reason: 'Try again' });
  assert.equal(stopped.run.status, 'stopped');
  assert.equal(stopped.decision.type, 'run_reset_limit');
  assert.deepEqual(await engine.getReadyNodes(run.id), []);
  assert.equal((await engine.getRun(run.id)).resetCount, 6);
  assert.equal((await engine.getRun(run.id)).nodeStates.work.attempts.length, 6);
});

test('existing pinned runs without a reset counter inherit their audit count', async () => {
  const g = { id: 'legacy-retry', version: '1', start: 'work', maxRunResets: 2,
    nodes: [{ id: 'work', type: 'task', role: 'maker' }, { id: 'end', type: 'end' }],
    edges: [{ from: 'work', to: 'end' }] };
  const store = new MemoryStore(), engine = new GraphEngine({ store });
  await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  await engine.retryNode({ runId: run.id, nodeId: 'work', actor: human, reason: 'First failed dispatch' });
  const state = await store.read();
  delete state.runs[run.id].resetCount;
  await store.write(state, state.revision);
  await engine.retryNode({ runId: run.id, nodeId: 'work', actor: human, reason: 'Second failed dispatch' });
  const stopped = await engine.retryNode({ runId: run.id, nodeId: 'work', actor: human, reason: 'Third failed dispatch' });
  assert.equal(stopped.run.status, 'stopped');
  assert.equal(stopped.run.resetCount, 2);
});

test('Pack run limit is shared by supervisor rework, retry, and gate rework', async () => {
  const g = { id: 'bounded-work', version: '1', start: 'work', maxRunResets: 2,
    nodes: [{ id: 'work', type: 'task', role: 'maker', review: { supervisorRole: 'reviewer' } },
      { id: 'gate', type: 'decision', role: 'owner', decisionType: 'route', reworkTarget: 'work' },
      { id: 'end', type: 'end' }],
    edges: [{ from: 'work', to: 'gate' }, { from: 'gate', to: 'end', when: 'accept' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  const submit = async (version) => {
    await engine.submitNode({ runId: run.id, nodeId: 'work', actor: maker, artifacts: [{ id: 'code', version }] });
    await engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker, artifactVersion: version });
  };
  await submit('v1');
  await engine.reviewWork({ runId: run.id, nodeId: 'work', actor: reviewer, outcome: 'rework', reason: 'Fix finding' });
  await engine.retryNode({ runId: run.id, nodeId: 'work', actor: human, reason: 'Dispatch failed' });
  await submit('v2');
  await engine.reviewWork({ runId: run.id, nodeId: 'work', actor: reviewer, outcome: 'accept', reason: 'Fixed' });
  await engine.decideNode({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'rework', reason: 'More changes' });
  assert.equal((await engine.getRun(run.id)).status, 'stopped');
  assert.equal((await engine.getRun(run.id)).resetCount, 2);
  assert.deepEqual(await engine.getReadyNodes(run.id), []);
  await assert.rejects(engine.registerPack(pack('2', { ...g, maxRunResets: 21 })), /Invalid maxRunResets/);
});

test('evidence invalidation shares the run reset budget', async () => {
  const g = { id: 'invalidate-loop', version: '1', start: 'work', maxRunResets: 1,
    nodes: [{ id: 'work', type: 'task', role: 'maker' }, { id: 'end', type: 'end' }],
    edges: [{ from: 'work', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'work', actor: maker });
  await engine.invalidateEvidence({ runId: run.id, nodeId: 'work', actor: human, reason: 'Changed candidate' });
  const stopped = await engine.invalidateEvidence({ runId: run.id, nodeId: 'work', actor: human, reason: 'Changed again' });
  assert.equal(stopped.run.status, 'stopped');
  assert.equal(stopped.decision.type, 'run_reset_limit');
  await assert.rejects(engine.invalidateEvidence({ runId: run.id, nodeId: 'work', actor: human, reason: 'Again' }), /Run is stopped/);
});

test('parallel callbacks use revision CAS and duplicate callback takes one effect', async () => {
  const both = { ...graph, edges: graph.edges.map((edge) => edge.from === 'route' ? { from: edge.from, to: edge.to, when: 'both' } : edge) };
  const shared = new MemoryStore(), first = new GraphEngine({ store: shared }), second = new GraphEngine({ store: shared });
  await first.registerPack(pack('1', both));
  const run = await first.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human });
  await first.decideNode({ runId: run.id, nodeId: 'route', actor: human, outcome: 'both', reason: 'Compare' });
  await Promise.all([
    first.submitNode({ runId: run.id, nodeId: 'minor', actor: maker, idempotencyKey: 'minor-event' }),
    second.submitNode({ runId: run.id, nodeId: 'major', actor: maker, idempotencyKey: 'major-event' }),
  ]);
  assert.deepEqual((await second.getReadyNodes(run.id)).map((node) => node.id), ['join']);
  const [a, b] = await Promise.all([
    first.submitNode({ runId: run.id, nodeId: 'join', actor: human, idempotencyKey: 'join-event' }),
    second.submitNode({ runId: run.id, nodeId: 'join', actor: human, idempotencyKey: 'join-event' }),
  ]);
  assert.deepEqual(a, b);
  assert.equal((await first.getRun(run.id)).nodeStates.join.attempts.length, 1);
  await assert.rejects(second.submitNode({ runId: run.id, nodeId: 'join', actor: maker, idempotencyKey: 'join-event' }), /Idempotency key reused/);
});

test('run validation digest is stable to object key order and covers nested run state', async () => {
  const run = { id: 'run', nodeStates: { work: { attempts: [{ output: { first: 1, second: 2 } }] } }, status: 'running' };
  const reordered = { status: 'running', nodeStates: { work: { attempts: [{ output: { second: 2, first: 1 } }] } }, id: 'run' };
  assert.equal(runValidationDigest(run), runValidationDigest(reordered));
  assert.notEqual(runValidationDigest(run), runValidationDigest({ ...reordered, nodeStates: { work: { attempts: [{ output: { first: 1, second: 3 } }] } } }));
  assert.notEqual(runValidationDigest(run), runValidationDigest({ ...run, nodeStates: { work: { attempts: [{ output: { first: 1, second: 2 } }, { output: {} }] } } }));
});

test('validated transition rejects stale run after a concurrent state change', async () => {
  const store = new MemoryStore();
  const first = new GraphEngine({ store }), concurrent = new GraphEngine({ store });
  const g = { id: 'validation-race', version: '1', start: 'work', nodes: [
    { id: 'work', type: 'task', role: 'maker' }, { id: 'end', type: 'end' },
  ], edges: [{ from: 'work', to: 'end' }] };
  await first.registerPack(pack('1', g));
  const run = await first.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  const expectedRunDigest = runValidationDigest(await first.getRun(run.id));

  const originalWrite = store.write.bind(store);
  let enteredWrite;
  const writeEntered = new Promise((resolve) => { enteredWrite = resolve; });
  let releaseWrite;
  const blocked = new Promise((resolve) => { releaseWrite = resolve; });
  let blockNext = true;
  store.write = async (...args) => {
    if (blockNext) { blockNext = false; enteredWrite(); await blocked; }
    return originalWrite(...args);
  };
  const staleSubmit = first.submitNode({ runId: run.id, nodeId: 'work', actor: maker, expectedRunDigest });
  await writeEntered;
  await concurrent.pauseRun({ runId: run.id, actor: human, reason: 'Concurrent update' });
  releaseWrite();
  await assert.rejects(staleSubmit, /Run changed since validation; revalidate before applying/);
  assert.equal((await first.getRun(run.id)).nodeStates.work.status, 'pending');
  assert.equal((await first.getRun(run.id)).status, 'paused');
});

test('idempotent replay ignores a newly computed run validation digest', async () => {
  const engine = new GraphEngine();
  const g = { id: 'validation-idempotency', version: '1', start: 'work', nodes: [
    { id: 'work', type: 'task', role: 'maker' }, { id: 'end', type: 'end' },
  ], edges: [{ from: 'work', to: 'end' }] };
  await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  const request = { runId: run.id, nodeId: 'work', actor: maker, output: { result: 'ready' }, idempotencyKey: 'validated-submit' };
  const originalDigest = runValidationDigest(await engine.getRun(run.id));
  const first = await engine.submitNode({ ...request, expectedRunDigest: originalDigest });
  const saved = (await engine.store.read()).idempotency[`node:${run.id}:work:validated-submit`];
  assert.deepEqual(JSON.parse(saved.fingerprint), {
    runId: run.id, nodeId: 'work', actor: maker, output: request.output, artifacts: [], evidence: [], decisionIds: [],
  });
  const freshDigest = runValidationDigest(await engine.getRun(run.id));
  assert.notEqual(freshDigest, originalDigest);
  const replay = await engine.submitNode({ ...request, expectedRunDigest: freshDigest });
  assert.deepEqual(replay, first);
  assert.equal((await engine.getRun(run.id)).nodeStates.work.attempts.length, 1);
});

test('decision and human-gate validation digests are checked on their Core transitions', async () => {
  const engine = new GraphEngine();
  const g = { id: 'decision-validation', version: '1', start: 'work', nodes: [
    { id: 'work', type: 'task', role: 'maker', review: { supervisorRole: 'reviewer' } },
    { id: 'gate', type: 'decision', role: 'owner', decisionType: 'route' }, { id: 'end', type: 'end' },
  ], edges: [{ from: 'work', to: 'gate' }, { from: 'gate', to: 'end', when: 'accept' }] };
  await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'work', actor: maker, artifacts: [{ id: 'code', version: 'v1' }] });
  await assert.rejects(engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker,
    artifactVersion: 'v1', expectedRunDigest: 'stale-digest' }), /Run changed since validation/);
  await engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker,
    artifactVersion: 'v1', expectedRunDigest: runValidationDigest(await engine.getRun(run.id)) });
  await engine.reviewWork({ runId: run.id, nodeId: 'work', actor: reviewer, outcome: 'accept', reason: 'Reviewed' });
  await assert.rejects(engine.decideNode({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'accept', reason: 'Approve',
    expectedRunDigest: 'stale-digest' }), /Run changed since validation/);
  await engine.escalateNode({ runId: run.id, nodeId: 'gate', actor: human, reason: 'Request owner resolution' });
  await assert.rejects(engine.resolveHumanGate({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'accept', reason: 'Approve',
    expectedRunDigest: 'stale-digest' }), /Run changed since validation/);
  assert.equal((await engine.getRun(run.id)).pendingHuman.kind, 'decision');
});

test('gate evidence must bind every current candidate version after rework', async () => {
  const g = { id: 'candidate', version: '1', start: 'build', nodes: [
    { id: 'build', type: 'task', role: 'maker' },
    { id: 'gate', type: 'decision', role: 'owner', decisionType: 'acceptance', candidateNodes: ['build'], reworkTarget: 'build' },
    { id: 'end', type: 'end' },
  ], edges: [{ from: 'build', to: 'gate' }, { from: 'gate', to: 'end', when: 'accept' }] };
  const p = { id: 'adlc', version: '1', graphs: [g], decisionRules: [{ type: 'acceptance', mode: 'manual', allowedKinds: ['human'], requiredEvidence: ['test_report'] }] };
  const engine = new GraphEngine(); await engine.registerPack(p);
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'candidate', actor: human });
  const report = (version) => [{ kind: 'test_report', subjectRefs: [{ artifactId: 'code', version }] }];
  await engine.submitNode({ runId: run.id, nodeId: 'build', actor: maker, artifacts: [{ id: 'code', version: 'v1' }] });
  await engine.decideNode({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'rework', reason: 'Need fix', evidence: report('v1') });
  await engine.submitNode({ runId: run.id, nodeId: 'build', actor: maker, artifacts: [{ id: 'code', version: 'v2' }] });
  await assert.rejects(engine.decideNode({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'accept', reason: 'Old report', evidence: report('v1') }), /current candidate/);
  await engine.decideNode({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'accept', reason: 'Retested', evidence: report('v2') });
  assert.equal((await engine.listDecisions({ runId: run.id })).length, 2);
});

test('invalidation preserves human conflict wait and self review uses latest revision', async () => {
  const g = { id: 'work', version: '1', start: 'work', nodes: [{ id: 'work', type: 'task', role: 'maker', review: { supervisorRole: 'reviewer' } }, { id: 'end', type: 'end' }], edges: [{ from: 'work', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'work', actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'work', actor: maker, artifacts: [{ id: 'code', version: 'v1' }] });
  await engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker, artifactVersion: 'v2', revisedArtifact: { id: 'code', version: 'v2' }, findings: [{ severity: 'P1', status: 'open' }] });
  await assert.rejects(engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker, artifactVersion: 'v1', findings: [] }), /current artifact/);
  await assert.rejects(engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker, artifactVersion: 'v2', findings: [] }), /revised artifact version/);
  const conflict = await engine.openConflict({ runId: run.id, actor: maker, positions: { cpo: {}, cto: {} }, unresolved: ['scope'], reason: 'Disagreement' });
  await engine.invalidateEvidence({ runId: run.id, nodeId: 'work', actor: human, reason: 'Candidate changed' });
  assert.equal((await engine.getRun(run.id)).status, 'paused');
  await assert.rejects(engine.resumeRun({ runId: run.id, actor: human, reason: 'Bypass' }), /Unresolved/);
  await engine.resolveConflict({ runId: run.id, conflictId: conflict.id, actor: human, outcome: 'modify', reason: 'Settle',
    expectedRunDigest: runValidationDigest(await engine.getRun(run.id)) });
});

test('self-review revised output is published with its artifact revision and preserves prior payload history', async () => {
  const g = { id: 'work', version: '1', start: 'work', nodes: [{ id: 'work', type: 'task', role: 'maker', review: { supervisorRole: 'reviewer' } }, { id: 'end', type: 'end' }], edges: [{ from: 'work', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'work', actor: human });
  const originalOutput = { report: { revision: 1 } };
  const revisedOutput = { report: { revision: 2 } };
  await engine.submitNode({ runId: run.id, nodeId: 'work', actor: maker, output: originalOutput, artifacts: [{ id: 'code', version: 'v1' }] });

  const revised = await engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker,
    artifactVersion: 'v2', revisedArtifact: { id: 'code', version: 'v2' }, revisedOutput,
    findings: [{ severity: 'P1', status: 'open' }] });
  const attempt = (await engine.getRun(run.id)).nodeStates.work.attempts[0];
  assert.deepEqual(revised.output, revisedOutput);
  assert.deepEqual(attempt.output, revisedOutput);
  assert.deepEqual(attempt.outputRevisions, [{ artifactVersion: 'v1', output: originalOutput }]);
  assert.deepEqual(attempt.selfReviews[0].artifactVersion, 'v2');
  assert.deepEqual(attempt.artifacts.at(-1), { id: 'code', version: 'v2', kind: undefined });
  await assert.rejects(engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker,
    artifactVersion: 'v3', revisedOutput: { report: null }, findings: [] }), /requires revisedArtifact/);
});

test('legacy artifact-only self review preserves the attempt output', async () => {
  const g = { id: 'work', version: '1', start: 'work', nodes: [{ id: 'work', type: 'task', role: 'maker', review: { supervisorRole: 'reviewer' } }, { id: 'end', type: 'end' }], edges: [{ from: 'work', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'work', actor: human });
  const output = { report: { revision: 1 } };
  await engine.submitNode({ runId: run.id, nodeId: 'work', actor: maker, output, artifacts: [{ id: 'code', version: 'v1' }] });
  const reviewed = await engine.recordSelfReview({ runId: run.id, nodeId: 'work', actor: maker,
    artifactVersion: 'v2', revisedArtifact: { id: 'code', version: 'v2' }, findings: [{ severity: 'P1', status: 'open' }] });
  const attempt = (await engine.getRun(run.id)).nodeStates.work.attempts[0];
  assert.deepEqual(reviewed.output, output);
  assert.deepEqual(attempt.output, output);
  assert.equal(attempt.outputRevisions, undefined);
});

test('agent escalation pauses a decision until trusted human owner resolves it', async () => {
  const engine = new GraphEngine(); await engine.registerPack(pack());
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human });
  const agentOwner = { id: 'agent-owner', kind: 'agent', roles: ['owner'], executionId: 'agent-owner-exec' };
  await engine.decideNode({ runId: run.id, nodeId: 'route', actor: agentOwner, outcome: 'human', reason: 'Cannot settle scope' });
  assert.equal((await engine.getRun(run.id)).status, 'paused');
  assert.deepEqual(await engine.getReadyNodes(run.id), []);
  await assert.rejects(engine.resumeRun({ runId: run.id, actor: human, reason: 'Bypass' }), /Pending human/);
  await assert.rejects(engine.resolveReworkLimit({ runId: run.id, actor: human, outcome: 'stop', reason: 'Wrong gate' }), /No rework limit/);
  await assert.rejects(engine.resolveHumanGate({ runId: run.id, nodeId: 'route', actor: agentOwner, outcome: 'minor', reason: 'Fake approval' }), /Human owner/);
  await engine.resolveHumanGate({ runId: run.id, expectedRunDigest: runValidationDigest(await engine.getRun(run.id)), expectedDecisionId: (await engine.getRun(run.id)).pendingHuman.escalationDecisionId, nodeId: 'route', actor: { ...human, roles: ['owner', 'human-owner'] }, outcome: 'minor', reason: 'Proceed with minor' });
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((node) => node.id), ['minor']);
  assert.equal((await engine.listDecisions({ runId: run.id })).length, 2);
});

test('rework-required terminal never becomes accepted completion', async () => {
  const g = { id: 'terminal', version: '1', start: 'end', nodes: [{ id: 'end', type: 'end', output: 'rework_required' }], edges: [] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'terminal', actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'end', actor: human });
  assert.equal((await engine.getRun(run.id)).status, 'rework_required');
});

test('host configuration decisions are durable and idempotent outside runs', async () => {
  const engine = new GraphEngine();
  const params = { type: 'role-binding', status: 'approved', outcome: 'Bind maker to agent-1', reason: 'Provisioned role', actor: human, issueId: 'issue-1', affectedRefs: ['maker'], idempotencyKey: 'config-1' };
  const record = await engine.recordDecision(params);
  assert.equal((await engine.recordDecision(params)).id, record.id);
  assert.equal((await engine.listDecisions()).length, 1);
  await assert.rejects(engine.recordDecision({ ...params, actor: maker }), /Idempotency key reused/);
});

test('Pack required inputs and declared outputs gate dispatch on versioned artifacts', async () => {
  const g = { id: 'contract', version: '1', start: 'plan', nodes: [
    { id: 'plan', type: 'task', role: 'maker', requiredInputs: ['versioned_requirement', 'product_decision_refs'], produces: ['implementation_plan'] },
    { id: 'build', type: 'task', role: 'maker', requiredInputs: ['implementation_plan'], produces: ['implementation_candidate'] },
    { id: 'end', type: 'end' },
  ], edges: [{ from: 'plan', to: 'build' }, { from: 'build', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const decision = await engine.recordProductDecision({ feature: 'login', actor: human, outcome: 'Use approved flow', reason: 'Product baseline' });
  await assert.rejects(engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'contract', actor: human, input: {} }), /Product feature/);
  await assert.rejects(engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'contract', actor: human,
    input: { feature: 'login', product_decision_refs: [decision.id] } }), /versioned_requirement/);
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'contract', actor: human,
    input: { feature: 'login', versioned_requirement: { id: 'req-1', version: 'v1' }, product_decision_refs: [decision.id] } });
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'plan', actor: maker, artifacts: [{ id: 'plan-1', version: 'v1' }] }), /implementation_plan/);
  await engine.submitNode({ runId: run.id, nodeId: 'plan', actor: maker, artifacts: [{ kind: 'implementation_plan', id: 'plan-1', version: 'v1' }] });
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((node) => node.id), ['build']);
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'build', actor: maker, artifacts: [] }), /implementation_candidate/);
  await engine.submitNode({ runId: run.id, nodeId: 'build', actor: maker, artifacts: [{ kind: 'implementation_candidate', id: 'code-1', version: 'v1' }] });
});

test('product references at run start must belong to approved active feature memory', async () => {
  const g = { id: 'feature', version: '1', start: 'work', nodes: [{ id: 'work', type: 'task', role: 'maker', requiredInputs: ['product_decision_refs'] }], edges: [] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const login = await engine.recordProductDecision({ feature: 'login', actor: human, outcome: 'Password flow', reason: 'Baseline' });
  const billing = await engine.recordProductDecision({ feature: 'billing', actor: human, outcome: 'Invoice flow', reason: 'Baseline' });
  const start = (input) => engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'feature', actor: human, input });
  await assert.rejects(start({ product_decision_refs: [login.id] }), /Product feature/);
  await assert.rejects(start({ feature: 'login', product_decision_refs: ['missing-id'] }), /not approved and active/);
  await assert.rejects(start({ feature: 'login', product_decision_refs: [billing.id] }), /not approved and active/);
  await assert.rejects(start({ feature: 'login', product_decision_refs: [login.id], productDecisionRefs: [billing.id] }), /aliases disagree/);
  const run = await start({ feature: 'login', product_decision_refs: [login.id] });
  await engine.submitNode({ runId: run.id, nodeId: 'work', actor: maker });
  assert.equal((await engine.getRun(run.id)).status, 'completed');
});

test('canonical fingerprints survive object key reordering while rejecting changed requests and packs', async () => {
  const store = new MemoryStore(), engine = new GraphEngine({ store });
  const p = pack(); await engine.registerPack(p);
  const reorderedPack = { decisionRules: p.decisionRules.map((rule) => ({ ...rule })), graphs: p.graphs, version: p.version, id: p.id };
  await engine.registerPack(reorderedPack);
  const first = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human,
    input: { featureTag: 'alpha', settings: { two: 2, one: 1 } }, idempotencyKey: 'canonical-start' });
  const replay = await engine.startRun({ graphId: 'design', packVersion: '1', packId: 'adlc', actor: { roles: [...human.roles], kind: 'human', id: human.id, executionId: human.executionId },
    input: { settings: { one: 1, two: 2 }, featureTag: 'alpha' }, idempotencyKey: 'canonical-start' });
  assert.equal(replay.id, first.id);
  await assert.rejects(engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human,
    input: { settings: { one: 1, two: 3 }, featureTag: 'alpha' }, idempotencyKey: 'canonical-start' }), /Idempotency key reused/);
  await assert.rejects(engine.registerPack({ ...p, decisionRules: [...p.decisionRules, { type: 'changed', mode: 'manual' }] }), /immutable/);
});

test('human retry advances a failed dispatch attempt and invalidates downstream work', async () => {
  const g = { id: 'retry', version: '1', start: 'plan', nodes: [
    { id: 'plan', type: 'task', role: 'maker' }, { id: 'build', type: 'task', role: 'maker' },
    { id: 'verify', type: 'task', role: 'reviewer' }, { id: 'end', type: 'end' },
  ], edges: [{ from: 'plan', to: 'build' }, { from: 'build', to: 'verify' }, { from: 'verify', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'retry', actor: human });
  await assert.rejects(engine.retryNode({ runId: run.id, nodeId: 'plan', actor: maker, reason: 'Agent failed' }), /human owner/);
  const retried = await engine.retryNode({ runId: run.id, nodeId: 'plan', actor: human, reason: 'Heartbeat failed', idempotencyKey: 'plan-retry' });
  assert.equal(retried.nextAttempt, 2);
  assert.equal((await engine.retryNode({ runId: run.id, nodeId: 'plan', actor: human, reason: 'Heartbeat failed', idempotencyKey: 'plan-retry' })).nextAttempt, 2);
  assert.equal((await engine.getRun(run.id)).nodeStates.plan.attempts[0].status, 'abandoned_before_submission');
  await engine.submitNode({ runId: run.id, nodeId: 'plan', actor: maker, artifacts: [{ id: 'plan', version: 'v1' }] });
  await engine.submitNode({ runId: run.id, nodeId: 'build', actor: maker, artifacts: [{ id: 'candidate', version: 'v1' }] });
  const again = await engine.retryNode({ runId: run.id, nodeId: 'plan', actor: human, reason: 'Build invalidated candidate' });
  assert.equal(again.nextAttempt, 3);
  const state = await engine.getRun(run.id);
  assert.equal(state.nodeStates.plan.status, 'pending');
  assert.equal(state.nodeStates.build.status, 'pending');
  assert.equal(state.nodeStates.build.artifacts, undefined);
  assert.equal(state.nodeStates.plan.attempts[1].artifacts[0].id, 'plan');
  assert.equal(state.nodeStates.plan.attempts[1].supersededByRetry.reason, 'Build invalidated candidate');
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((node) => node.id), ['plan']);
  const conflict = await engine.openConflict({ runId: run.id, actor: maker, positions: { cpo: 'go', cto: 'stop' }, unresolved: ['risk'], reason: 'Disagreement' });
  await assert.rejects(engine.retryNode({ runId: run.id, nodeId: 'plan', actor: human, reason: 'Bypass conflict' }), /without unresolved human decisions/);
  await engine.resolveConflict({ runId: run.id, conflictId: conflict.id, actor: human, outcome: 'revise', reason: 'Resolve risk',
    expectedRunDigest: runValidationDigest(await engine.getRun(run.id)) });
  assert.equal((await engine.getAudit({ runId: run.id })).filter((event) => event.kind === 'node.retry_requested').length, 2);
});

test('cross-Graph handoff accepts pinned artifact identity and composite candidate', async () => {
  const g = { id: 'handoff', version: '1', start: 'freeze', nodes: [{ id: 'freeze', type: 'task', role: 'maker', requiredInputs: ['final_design_identity', 'implementation_candidate'] }], edges: [] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'handoff', actor: human, input: {
    final_design_identity: { artifactId: 'design-v2', version: 'v2', decisionId: 'decision-1' },
    implementation_candidate: { artifacts: [{ artifactId: 'backend-v3', version: 'v3' }, { artifactId: 'frontend-v4', version: 'v4' }], decisionId: 'decision-2' },
  } });
  assert.deepEqual((await engine.getReadyNodes(run.id)).map((node) => node.id), ['freeze']);
});

test('explicit work choices bind to the current actor and attempt, with sourced evidence', async () => {
  const g = { id: 'trace', version: '1', start: 'make', nodes: [
    { id: 'make', type: 'task', role: 'maker', decisionTraceRequired: true, produces: ['design'] },
    { id: 'end', type: 'end' },
  ], edges: [{ from: 'make', to: 'end' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'trace', actor: human, input: { brief: 'Navigation refresh' } });
  const args = { runId: run.id, nodeId: 'make', actor: maker, category: 'engineering', question: 'Which layout?',
    options: [{ id: 'rule', label: 'Apply the pinned node contract' }], outcome: 'rule', reason: 'Brief is explicit',
    evidence: [{ kind: 'brief', summary: 'Navigation refresh', sourceRef: { kind: 'run_input', key: 'brief' } }] };
  await assert.rejects(engine.recordWorkDecision(args), /ruleRef/);
  await assert.rejects(engine.recordWorkDecision({ ...args, ruleRef: 'node:make', evidence: [{ kind: 'brief', summary: 'Missing source' }] }), /sourceRef/);
  const chosen = await engine.recordWorkDecision({ ...args, ruleRef: 'node:make', idempotencyKey: 'choice-1' });
  assert.equal((await engine.recordWorkDecision({ ...args, ruleRef: 'node:make', idempotencyKey: 'choice-1' })).id, chosen.id);
  const artifact = [{ kind: 'design', id: 'design-1', version: 'v1' }];
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'make', actor: maker, artifacts: artifact }), /Decision Records/);
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'make', actor: { ...maker, executionId: 'other-exec' }, artifacts: artifact, decisionIds: [chosen.id] }), /does not belong/);
  await engine.submitNode({ runId: run.id, nodeId: 'make', actor: maker, artifacts: artifact, decisionIds: [chosen.id] });
  const state = await engine.getRun(run.id);
  assert.deepEqual(state.nodeStates.make.attempts[0].decisionIds, [chosen.id]);
  assert.equal((await engine.listDecisions({ runId: run.id })).find((item) => item.id === chosen.id).attemptNumber, 1);
  await engine.retryNode({ runId: run.id, nodeId: 'make', actor: human, reason: 'Replace draft' });
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'make', actor: maker,
    artifacts: [{ kind: 'design', id: 'design-2', version: 'v2' }], decisionIds: [chosen.id] }), /current node attempt/);
});

test('feature work records impact and a proposed replacement before behavior changes', async () => {
  const g = { id: 'feature-trace', version: '1', start: 'make', nodes: [
    { id: 'make', type: 'task', role: 'maker', decisionTraceRequired: true, requiredInputs: ['product_decision_refs'] },
  ], edges: [] };
  const engine = new GraphEngine(); await engine.registerPack({ ...pack('1', g),
    policies: { productMemory: { proposalRequired: true } },
    decisionRules: [...rules, { type: 'product-decision-replacement', mode: 'manual', allowedKinds: ['human'] }] });
  const baseline = await engine.recordProductDecision({ feature: 'login', actor: human, outcome: 'Password login', reason: 'Established behavior' });
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human,
    input: { feature: 'login', product_decision_refs: [baseline.id], brief: 'Add passkey' } });
  const decisionArgs = { runId: run.id, nodeId: 'make', actor: maker, category: 'product', question: 'Add passkey?',
    options: [{ id: 'yes', label: 'Add passkey' }, { id: 'no', label: 'Keep password' }], outcome: 'yes', reason: 'User request',
    evidence: [{ kind: 'brief', summary: 'Passkey requested', sourceRef: { kind: 'run_input', key: 'brief' } }] };
  await assert.rejects(engine.recordWorkDecision(decisionArgs), /behavior impact/);
  const uncertain = await engine.recordWorkDecision({ ...decisionArgs, behaviorImpact: 'unknown' });
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'make', actor: maker, decisionIds: [uncertain.id] }), /impact is unresolved/);
  const proposal = await engine.recordProductDecision({ runId: run.id, feature: 'login', actor: human, status: 'proposed',
    outcome: 'Passkey with password fallback', reason: 'Preserve fallback', supersedes: baseline.id, changeScope: ['login.authentication'] });
  await assert.rejects(engine.recordProductDecision({ runId: run.id, feature: 'billing', actor: human, status: 'proposed',
    outcome: 'Unrelated invoice change', reason: 'Wrong feature' }), /does not match its pinned context/);
  await assert.rejects(engine.recordProductDecision({ runId: run.id, feature: 'login', actor: human,
    outcome: 'Passkey with password fallback', reason: 'Approve', supersedes: baseline.id, changeScope: ['login.authentication'] }), /matching proposal/);
  await assert.rejects(engine.recordProductDecision({ runId: run.id, feature: 'login', actor: human,
    outcome: 'Passkey with password fallback', reason: 'Wrong scope', supersedes: baseline.id, proposalId: proposal.id,
    changeScope: ['login.authorization'] }), /does not match/);
  const approved = await engine.recordProductDecision({ runId: run.id, feature: 'login', actor: human,
    outcome: 'Passkey with password fallback', reason: 'Approve', supersedes: baseline.id, proposalId: proposal.id,
    changeScope: ['login.authentication'] });
  assert.equal(approved.proposalId, proposal.id);
  const change = await engine.recordWorkDecision({ ...decisionArgs, behaviorImpact: 'changes', changeScope: 'login.authentication', productDecisionRefs: [approved.id] });
  assert.equal(change.feature, 'login');
  assert.ok((await engine.listDecisions({ feature: 'login' })).some((item) => item.id === change.id));
  await assert.rejects(engine.submitNode({ runId: run.id, nodeId: 'make', actor: maker,
    decisionIds: [change.id], productDecisionRefs: [approved.id] }), /approved superseding/);
  await engine.submitNode({ runId: run.id, nodeId: 'make', actor: maker, decisionIds: [change.id],
    productDecisionRefs: [approved.id], approvedChangeDecisionId: approved.id });
  assert.deepEqual((await engine.getProductMemory('login')).active.map((item) => item.id), [approved.id]);
});

test('an explicit choice survives restart and its callback key cannot be reassigned', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-choice-'));
  try {
    const path = join(dir, 'state.json');
    const first = new GraphEngine({ store: new FileStore(path) });
    const g = { id: 'persist-choice', version: '1', start: 'make', nodes: [
      { id: 'make', type: 'task', role: 'maker', decisionTraceRequired: true },
    ], edges: [] };
    await first.registerPack(pack('1', g));
    const run = await first.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human,
      input: { brief: 'Ship documented choice' } });
    const args = { runId: run.id, nodeId: 'make', actor: maker, category: 'process', question: 'Ship?',
      options: [{ id: 'ship', label: 'Use approved process' }], outcome: 'ship', reason: 'Pinned task calls for it',
      ruleRef: 'node:make', evidence: [{ kind: 'brief', summary: 'Task brief', sourceRef: { kind: 'run_input', key: 'brief' } }],
      idempotencyKey: 'choice-before-restart' };
    const choice = await first.recordWorkDecision(args);
    const restarted = new GraphEngine({ store: new FileStore(path) });
    assert.equal((await restarted.recordWorkDecision(args)).id, choice.id);
    await assert.rejects(restarted.recordWorkDecision({ ...args, outcome: 'other' }), /Idempotency key reused/);
    await restarted.submitNode({ runId: run.id, nodeId: 'make', actor: maker, decisionIds: [choice.id] });
    assert.equal((await restarted.getRun(run.id)).status, 'completed');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('strict CPO and CTO conflict retains signed positions and negotiation through human resolution', async () => {
  const g = { id: 'conflict', version: '1', start: 'cpo-position', nodes: [
    { id: 'cpo-position', type: 'task', role: 'cpo' }, { id: 'cto-position', type: 'task', role: 'cto-caio' },
    { id: 'gate', type: 'decision', decisionType: 'route' }, { id: 'end', type: 'end' }],
    edges: [{ from: 'cpo-position', to: 'cto-position' }, { from: 'cto-position', to: 'gate' },
      { from: 'gate', to: 'end', when: 'accept' }] };
  const engine = new GraphEngine(); await engine.registerPack({ ...pack('1', g), policies: { cpoCtoConflict: { protocolVersion: 2 } } });
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human, input: { brief: 'Ship prototype' } });
  const cpo = { id: 'cpo-agent', kind: 'agent', roles: ['cpo'], executionId: 'cpo-run' };
  const cto = { id: 'cto-agent', kind: 'agent', roles: ['cto-caio'], executionId: 'cto-run' };
  const evidence = [{ kind: 'brief', summary: 'Prototype scope', sourceRef: { kind: 'run_input', key: 'brief' } }];
  const p1 = await engine.recordConflictPosition({ runId: run.id, nodeId: 'cpo-position', actor: cpo, side: 'cpo', stance: 'go',
    reason: 'Learn now', dimensions: { scope: 'Pilot only', timeline: 'This sprint' }, nonNegotiables: ['Pilot users only'], evidence });
  await engine.submitNode({ runId: run.id, nodeId: 'cpo-position', actor: cpo });
  const ctoPosition = { runId: run.id, nodeId: 'cto-position', actor: cto, side: 'cto-caio', stance: 'block',
    reason: 'Risk', dimensions: { risk: 'No threat model' }, nonNegotiables: ['Security check'], evidence };
  const stale = await engine.recordConflictPosition(ctoPosition);
  await engine.submitNode({ runId: run.id, nodeId: 'cto-position', actor: cto });
  await engine.retryNode({ runId: run.id, nodeId: 'cto-position', actor: human, reason: 'Risk data was invalidated' });
  const dossier = { runId: run.id, nodeId: 'gate', actor: cpo,
    positionDecisionIds: { cpo: p1.id, cto: stale.id },
    negotiation: [{ dimension: 'risk', issue: 'Threat model missing', proposal: 'Pilot with review',
      cpoResponse: 'Accept review', ctoResponse: 'Need explicit owner approval', evidence }],
    unresolved: [{ dimension: 'risk', issue: 'Residual risk', options: ['pilot', 'wait'] }],
    options: [{ id: 'pilot', label: 'Continue limited pilot', disposition: 'continue' },
      { id: 'wait', label: 'Stop pending review', disposition: 'stop' }], reason: 'No agreement' };
  await assert.rejects(engine.openConflict(dossier), /stale/);
  const p2 = await engine.recordConflictPosition({ ...ctoPosition,
    reason: 'Risk', dimensions: { risk: 'No threat model' }, nonNegotiables: ['Security check'], evidence });
  await engine.submitNode({ runId: run.id, nodeId: 'cto-position', actor: cto });
  const conflict = await engine.openConflict({ ...dossier, positionDecisionIds: { cpo: p1.id, cto: p2.id } });
  assert.equal((await engine.getRun(run.id)).status, 'paused');
  assert.deepEqual((await engine.getWorkItems(run.id))[0].outcomes, ['pilot', 'wait']);
  const expectedRunDigest = runValidationDigest(await engine.getRun(run.id));
  await assert.rejects(engine.resolveConflict({ runId: run.id, conflictId: conflict.id, actor: human, expectedRunDigest,
    outcome: 'invented', reason: 'No' }), /recorded option/);
  const resolved = await engine.resolveConflict({ runId: run.id, conflictId: conflict.id, actor: human, expectedRunDigest,
    outcome: 'pilot', reason: 'Limited exposure', evidence });
  assert.equal(resolved.decision.evidence.at(-1).kind, 'conflict_dossier');
  assert.equal(resolved.decision.evidence.at(-1).positionDecisionIds.cpo, p1.id);
  assert.equal((await engine.getRun(run.id)).status, 'running');
  assert.deepEqual(resolved.decision.effect, { kind: 'continue', gateNodeId: 'gate',
    requiredEvidence: { kind: 'conflict_resolution', decisionId: resolved.decision.id } });
  await assert.rejects(engine.decideNode({ runId: run.id, nodeId: 'gate', actor: human,
    outcome: 'accept', reason: 'Proceed' }), /human conflict resolution/);
  await engine.decideNode({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'accept',
    reason: 'Proceed with owner-bound mitigation', evidence: [{ kind: 'conflict_resolution', decisionId: resolved.decision.id }] });
});

test('strict human conflict rework resets the named upstream stage, while stop ends the run', async () => {
  const g = { id: 'conflict-effects', version: '1', start: 'cpo', nodes: [
    { id: 'cpo', type: 'task', role: 'cpo' }, { id: 'cto', type: 'task', role: 'cto-caio' },
    { id: 'gate', type: 'decision', decisionType: 'route', maxReworks: 1 }, { id: 'end', type: 'end' }],
    edges: [{ from: 'cpo', to: 'cto' }, { from: 'cto', to: 'gate' }, { from: 'gate', to: 'end', when: 'accept' }] };
  const engine = new GraphEngine(); await engine.registerPack({ ...pack('1', g), policies: { cpoCtoConflict: { protocolVersion: 2 } } });
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human, input: { brief: 'Bounded pilot' } });
  const cpo = { id: 'cpo', kind: 'agent', roles: ['cpo'], executionId: 'cpo-exec' };
  const cto = { id: 'cto', kind: 'agent', roles: ['cto-caio'], executionId: 'cto-exec' };
  const evidence = [{ kind: 'brief', summary: 'Pilot brief', sourceRef: { kind: 'run_input', key: 'brief' } }];
  const recordPair = async () => {
    const first = await engine.recordConflictPosition({ runId: run.id, nodeId: 'cpo', actor: cpo, side: 'cpo', stance: 'go',
      reason: 'Value', dimensions: { scope: 'Pilot' }, evidence });
    await engine.submitNode({ runId: run.id, nodeId: 'cpo', actor: cpo });
    const second = await engine.recordConflictPosition({ runId: run.id, nodeId: 'cto', actor: cto, side: 'cto-caio', stance: 'block',
      reason: 'Risk', dimensions: { risk: 'Untested' }, evidence });
    await engine.submitNode({ runId: run.id, nodeId: 'cto', actor: cto });
    return { cpo: first.id, cto: second.id };
  };
  const open = (positionDecisionIds) => engine.openConflict({ runId: run.id, nodeId: 'gate', actor: cto,
    positionDecisionIds, negotiation: [{ dimension: 'risk', issue: 'Coverage', proposal: 'Verify before launch',
      cpoResponse: 'Agree', ctoResponse: 'Needs owner', evidence }],
    unresolved: [{ dimension: 'risk', issue: 'Exposure', options: ['rework', 'stop'] }],
    options: [{ id: 'redo', label: 'Replan', disposition: 'rework', targetNodeId: 'cpo' },
      { id: 'halt', label: 'Stop', disposition: 'stop' }], reason: 'No agreement' });
  const firstConflict = await open(await recordPair());
  assert.deepEqual((await engine.getWorkItems(run.id))[0].outcomes, ['redo', 'halt']);
  const redone = await engine.resolveConflict({ runId: run.id, conflictId: firstConflict.id, actor: human,
    expectedRunDigest: runValidationDigest(await engine.getRun(run.id)),
    outcome: 'redo', reason: 'Replan with risk controls', evidence });
  assert.deepEqual(redone.decision.effect, { kind: 'rework', targetNodeId: 'cpo' });
  let state = await engine.getRun(run.id);
  assert.equal(state.status, 'running');
  assert.equal(state.nodeStates.cpo.status, 'pending');
  assert.equal(state.nodeStates.cto.status, 'pending');
  assert.equal(state.nodeStates.cpo.attempts.length, 1);
  assert.equal(state.nodeStates.gate.attempts.length, 1);
  assert.equal(state.nodeStates.gate.attempts[0].decisionId, redone.decision.id);
  const secondConflict = await open(await recordPair());
  const halted = await engine.resolveConflict({ runId: run.id, conflictId: secondConflict.id, actor: human,
    expectedRunDigest: runValidationDigest(await engine.getRun(run.id)),
    outcome: 'halt', reason: 'Do not ship', evidence });
  assert.deepEqual(halted.decision.effect, { kind: 'stop' });
  state = await engine.getRun(run.id);
  assert.equal(state.status, 'stopped');
});

test('opt-in final selection accepts one current frozen shortlist candidate only', async () => {
  const selectionGraph = { id: 'final-selection', version: '2', start: 'freeze-a', nodes: [
    { id: 'freeze-a', type: 'task', role: 'maker' },
    { id: 'freeze-b', type: 'task', role: 'maker' },
    { id: 'shortlist', type: 'task', role: 'maker' },
    { id: 'final', type: 'decision', role: 'owner', decisionType: 'route',
      selection: { sourceNodeId: 'shortlist', outputKey: 'selectedFinalists', frozenNodeIds: ['freeze-a', 'freeze-b'] } },
    { id: 'done', type: 'end' },
  ], edges: [
    { from: 'freeze-a', to: 'freeze-b' }, { from: 'freeze-b', to: 'shortlist' },
    { from: 'shortlist', to: 'final' }, { from: 'final', to: 'done', when: 'accept' },
  ] };
  const engine = new GraphEngine();
  await engine.registerPack(pack('2', selectionGraph));
  const frozen = [
    { kind: 'frozen_visual_a', id: 'design-a', version: 'v2' },
    { kind: 'frozen_visual_b', id: 'design-b', version: 'v3' },
  ];
  const start = async (shortlist, packVersion = '2') => {
    const run = await engine.startRun({ packId: 'adlc', packVersion, graphId: 'final-selection', actor: human });
    await engine.submitNode({ runId: run.id, nodeId: 'freeze-a', actor: maker, artifacts: [frozen[0]] });
    await engine.submitNode({ runId: run.id, nodeId: 'freeze-b', actor: maker, artifacts: [frozen[1]] });
    await engine.submitNode({ runId: run.id, nodeId: 'shortlist', actor: maker,
      output: { selectedFinalists: shortlist }, artifacts: [{ kind: 'finalist_shortlist', id: 'list', version: 'v1' }] });
    return run.id;
  };
  const refs = frozen.map((item) => ({ artifactId: item.id, version: item.version }));
  const runId = await start(refs.slice(0, 1));
  const decide = (artifacts) => engine.decideNode({ runId, nodeId: 'final', actor: human,
    outcome: 'accept', reason: 'Selected against documented comparison', artifacts });
  await assert.rejects(decide(frozen), /exactly one/);
  await assert.rejects(decide([frozen[1]]), /current shortlist/);
  await assert.rejects(decide([{ ...frozen[0], version: 'v1' }]), /current shortlist/);
  assert.equal((await engine.listDecisions({ runId })).length, 0);
  const selected = await decide([frozen[0]]);
  assert.deepEqual(selected.decision.artifacts.map((item) => [item.id, item.version]), [['design-a', 'v2']]);
  assert.equal((await engine.getRun(runId)).nodeStates.final.status, 'completed');

  const staleRunId = await start([{ artifactId: 'design-a', version: 'v1' }]);
  await assert.rejects(engine.decideNode({ runId: staleRunId, nodeId: 'final', actor: human,
    outcome: 'accept', reason: 'Stale shortlist', artifacts: [{ ...frozen[0], version: 'v1' }] }), /current frozen candidate/);
  const humanRunId = await start(refs);
  await engine.escalateNode({ runId: humanRunId, nodeId: 'final', actor: human, reason: 'Owner selection required' });
  await assert.rejects(engine.resolveHumanGate({ runId: humanRunId, expectedRunDigest: runValidationDigest(await engine.getRun(humanRunId)), expectedDecisionId: (await engine.getRun(humanRunId)).pendingHuman.escalationDecisionId, nodeId: 'final', actor: human,
    outcome: 'accept', reason: 'Choose both', artifacts: frozen }), /exactly one/);
  const resolved = await engine.resolveHumanGate({ runId: humanRunId, expectedRunDigest: runValidationDigest(await engine.getRun(humanRunId)), expectedDecisionId: (await engine.getRun(humanRunId)).pendingHuman.escalationDecisionId, nodeId: 'final', actor: human,
    outcome: 'accept', reason: 'Choose B after comparison', artifacts: [frozen[1]] });
  assert.deepEqual(resolved.decision.artifacts.map((item) => item.id), ['design-b']);

  const legacyGraph = { ...selectionGraph, version: '1', nodes: selectionGraph.nodes.map((node) => {
    const { selection: _selection, ...legacyNode } = node;
    return legacyNode;
  }) };
  await engine.registerPack(pack('3', legacyGraph));
  const legacyRunId = await start(refs, '3');
  const legacy = await engine.decideNode({ runId: legacyRunId, nodeId: 'final', actor: human,
    outcome: 'accept', reason: 'Pinned legacy graph', artifacts: frozen });
  assert.equal(legacy.decision.artifacts.length, 2);
});

test('run control requires owner or system and cannot invalidate a completed run', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(pack());
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human });
  const member = { id: 'member', kind: 'human', roles: [] };
  const system = { id: 'scheduler', kind: 'system', roles: [] };
  for (const actor of [member, maker, { ...maker, roles: ['human-owner'] }]) {
    await assert.rejects(engine.pauseRun({ runId: run.id, actor, reason: 'Pause' }), /human owner/);
    await assert.rejects(engine.resumeRun({ runId: run.id, actor, reason: 'Resume' }), /human owner/);
    await assert.rejects(engine.invalidateEvidence({ runId: run.id, nodeId: 'route', actor, reason: 'Change' }), /human owner/);
  }
  await engine.pauseRun({ runId: run.id, actor: human, reason: 'Pause' });
  await engine.resumeRun({ runId: run.id, actor: system, reason: 'Resume' });
  await engine.invalidateEvidence({ runId: run.id, nodeId: 'route', actor: system, reason: 'Change' });
  await engine.decideNode({ runId: run.id, nodeId: 'route', actor: human, outcome: 'minor', reason: 'Route' });
  await engine.submitNode({ runId: run.id, nodeId: 'minor', actor: maker });
  await engine.submitNode({ runId: run.id, nodeId: 'join', actor: human });
  await engine.submitNode({ runId: run.id, nodeId: 'end', actor: human });
  await assert.rejects(engine.invalidateEvidence({ runId: run.id, nodeId: 'route', actor: human, reason: 'Change' }), /completed/);
  assert.equal((await engine.getRun(run.id)).status, 'completed');
});


test('review round limits must be integers from one through five', async () => {
  const engine = new GraphEngine();
  for (const maxSelfReviews of [0, 2.5, 6]) {
    const g = { id: 'g', version: '1', start: 'work', nodes: [{ id: 'work', type: 'task', review: { supervisorRole: 'reviewer', maxSelfReviews } }], edges: [] };
    await assert.rejects(engine.registerPack(pack('1', g)), /Invalid review configuration/);
  }
  for (const maxSelfReviews of [1, 5]) {
    const g = { id: 'g', version: '1', start: 'work', nodes: [{ id: 'work', type: 'task', review: { supervisorRole: 'reviewer', maxSelfReviews } }], edges: [] };
    await engine.registerPack(pack(String(maxSelfReviews), g));
  }
});

test('terminal outcome uses all completed ends independently of completion order', async () => {
  const g = { id: 'g', version: '1', start: 'start', nodes: [{ id: 'start', type: 'task' },
    { id: 'human', type: 'end', output: 'human_decision_pending' }, { id: 'rework', type: 'end', output: 'rework_required' },
    { id: 'done', type: 'end' }], edges: ['human', 'rework', 'done'].map(to => ({ from: 'start', to })) };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  for (const order of [['human', 'rework', 'done'], ['done', 'human', 'rework']]) {
    const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'g', actor: human });
    await engine.submitNode({ runId: run.id, nodeId: 'start', actor: human });
    for (const nodeId of order) await engine.submitNode({ runId: run.id, nodeId, actor: human });
    assert.equal((await engine.getRun(run.id)).status, 'paused');
  }
  const g2 = { ...g, nodes: g.nodes.filter(n => n.id !== 'human'), edges: g.edges.filter(e => e.to !== 'human') };
  await engine.registerPack(pack('2', g2));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '2', graphId: 'g', actor: human });
  for (const nodeId of ['start', 'rework', 'done']) await engine.submitNode({ runId: run.id, nodeId, actor: human });
  assert.equal((await engine.getRun(run.id)).status, 'rework_required');
});

test('decision rework invalidates independent branches and their downstream nodes', async () => {
  const g = { id: 'g', version: '1', start: 'start', nodes: [{ id: 'start', type: 'task' },
    { id: 'build', type: 'task' }, { id: 'independent', type: 'task', independentOf: ['build'] },
    { id: 'after', type: 'task' }, { id: 'route', type: 'decision', decisionType: 'route', reworkTarget: 'build', reworkOutcome: 'rework' },
    { id: 'end', type: 'end' }], edges: [{ from: 'start', to: 'build' }, { from: 'start', to: 'independent' },
    { from: 'independent', to: 'after' }, { from: 'build', to: 'route' }, { from: 'route', to: 'end', when: 'accept' }] };
  const engine = new GraphEngine(); await engine.registerPack(pack('1', g));
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'g', actor: human });
  for (const nodeId of ['start', 'build', 'independent', 'after']) await engine.submitNode({ runId: run.id, nodeId, actor: nodeId === 'independent' ? reviewer : human });
  await engine.decideNode({ runId: run.id, nodeId: 'route', actor: human, outcome: 'rework', reason: 'Revise' });
  const state = await engine.getRun(run.id);
  for (const nodeId of ['build', 'independent', 'after', 'route']) assert.equal(state.nodeStates[nodeId].status, 'pending');
});

test('release digest accepts canonical JSON after key reordering and legacy JSON bytes', async () => {
  const { createHash } = await import('node:crypto');
  const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  const payload = pack();
  const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
  await new GraphEngine().registerPack({ ...payload, release: { digest: digest(JSON.stringify(payload)) } });
  const reordered = JSON.parse(canonical(payload));
  await new GraphEngine().registerPack({ ...reordered, release: { digest: digest(canonical(payload)) } });
  await assert.rejects(new GraphEngine().registerPack({ ...reordered, release: { digest: digest('invalid') } }), /digest/);
});


test('start idempotency stores a run reference and accepts legacy results', async () => {
  const store = new MemoryStore(), engine = new GraphEngine({ store });
  await engine.registerPack(pack());
  const request = { packId: 'adlc', packVersion: '1', graphId: 'design', actor: human, idempotencyKey: 'reference' };
  const run = await engine.startRun(request);
  let state = await store.read();
  assert.equal(state.idempotency['start:reference'].runId, run.id);
  assert.equal(state.idempotency['start:reference'].result, undefined);
  assert.deepEqual(JSON.parse(state.idempotency['start:reference'].fingerprint), {
    packId: 'adlc', packVersion: '1', graphId: 'design', input: {}, actor: human, mode: 'manual',
  });
  await engine.pauseRun({ runId: run.id, actor: human, reason: 'Pause' });
  assert.equal((await engine.startRun(request)).status, 'paused');
  state = await store.read();
  state.idempotency['start:reference'] = { fingerprint: state.idempotency['start:reference'].fingerprint, result: run };
  await store.write(state, state.revision);
  assert.deepEqual(await engine.startRun(request), run);
});

test('human waits consume only their decision identity across repeated gate and rework attempts', async () => {
  const g = { id: 'approval-recovery', version: '1', start: 'work',
    nodes: [{ id: 'work', type: 'task', role: 'maker' },
      { id: 'gate', type: 'decision', role: 'owner', decisionType: 'route', reworkTarget: 'work', maxReworks: 1 },
      { id: 'end', type: 'end' }],
    edges: [{ from: 'work', to: 'gate' }, { from: 'gate', to: 'end', when: 'accept' }] };
  const store = new MemoryStore(), first = new GraphEngine({ store }), second = new GraphEngine({ store });
  await first.registerPack(pack('1', g));
  const run = await first.startRun({ packId: 'adlc', packVersion: '1', graphId: g.id, actor: human });
  const wait = async () => {
    await first.submitNode({ runId: run.id, nodeId: 'work', actor: maker });
    await first.escalateNode({ runId: run.id, nodeId: 'gate', actor: human, reason: 'Owner decision' });
    return (await first.getRun(run.id)).pendingHuman.escalationDecisionId;
  };
  await first.submitNode({ runId: run.id, nodeId: 'work', actor: maker });
  await first.decideNode({ runId: run.id, nodeId: 'gate', actor: human, outcome: 'rework', reason: 'Initial revision' });
  const oldGate = await wait();
  const gateArgs = { runId: run.id, nodeId: 'gate', actor: human, outcome: 'rework', reason: 'Revise', expectedRunDigest: runValidationDigest(await first.getRun(run.id)), expectedDecisionId: oldGate, idempotencyKey: 'first' };
  const firstResult = await first.resolveHumanGate(gateArgs);
  assert.deepEqual(await second.resolveHumanGate(gateArgs), firstResult);
  await assert.rejects(second.resolveHumanGate({ ...gateArgs, reason: 'Changed' }), /Idempotency key reused/);
  await assert.rejects(second.resolveHumanGate({ ...gateArgs, expectedRunDigest: 'wrong' }), /Idempotency key reused/);
  await assert.rejects(second.resolveHumanGate({ ...gateArgs, expectedRunDigest: undefined }), /Idempotency key reused/);
  const oldLimit = (await first.getRun(run.id)).pendingHuman.decisionId;
  const limitArgs = { runId: run.id, actor: human, outcome: 'continue', reason: 'Try again', expectedRunDigest: runValidationDigest(await first.getRun(run.id)), expectedDecisionId: oldLimit, idempotencyKey: 'limit-1' };
  const limitResult = await first.resolveReworkLimit(limitArgs);
  assert.deepEqual(await second.resolveReworkLimit(limitArgs), limitResult);
  await assert.rejects(second.resolveReworkLimit({ ...limitArgs, expectedRunDigest: 'wrong' }), /Idempotency key reused/);
  await assert.rejects(second.resolveReworkLimit({ ...limitArgs, expectedRunDigest: undefined }), /Idempotency key reused/);
  assert.equal((await first.getRun(run.id)).resetCount, 2);
  const newGate = await wait();
  assert.notEqual(oldGate, newGate);
  await assert.rejects(first.resolveHumanGate({ ...gateArgs, expectedRunDigest: runValidationDigest(await first.getRun(run.id)), idempotencyKey: 'stale' }), /Stale or missing/);
  await assert.rejects(first.resolveHumanGate({ ...gateArgs, expectedRunDigest: runValidationDigest(await first.getRun(run.id)), expectedDecisionId: undefined, idempotencyKey: 'missing' }), /Stale or missing/);
  const concurrent = await Promise.allSettled([first.resolveHumanGate({ ...gateArgs, expectedRunDigest: runValidationDigest(await first.getRun(run.id)), expectedDecisionId: newGate, idempotencyKey: 'new-1' }),
    second.resolveHumanGate({ ...gateArgs, expectedRunDigest: runValidationDigest(await first.getRun(run.id)), expectedDecisionId: newGate, idempotencyKey: 'new-2' })]);
  assert.equal(concurrent.filter(x => x.status === 'fulfilled').length, 1);
  const newLimit = (await first.getRun(run.id)).pendingHuman.decisionId;
  assert.notEqual(oldLimit, newLimit);
  await assert.rejects(first.resolveReworkLimit({ ...limitArgs, expectedRunDigest: runValidationDigest(await first.getRun(run.id)), idempotencyKey: 'old-limit-again' }), /Stale or missing/);
  await assert.rejects(first.resolveReworkLimit({ ...limitArgs, expectedRunDigest: runValidationDigest(await first.getRun(run.id)), expectedDecisionId: undefined, idempotencyKey: 'missing-limit' }), /Stale or missing/);
  await first.resolveReworkLimit({ ...limitArgs, expectedRunDigest: runValidationDigest(await first.getRun(run.id)), expectedDecisionId: newLimit, idempotencyKey: 'limit-2' });
  assert.equal((await first.getRun(run.id)).resetCount, 3);
});


test('a paused run audit retains its missing contract reason and code through JSON', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(pack());
  const run = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'design', actor: human,
    input: { projectId: 'project', contract_pins: [{ contractId: 'missing', section: 'product', commit: 'a'.repeat(40) }] } });
  assert.equal(run.status, 'paused');
  const audit = JSON.parse(JSON.stringify(await engine.getAudit({ runId: run.id })));
  const pause = audit.find(event => event.kind === 'run.paused');
  assert.equal(pause.reason, 'Stale or unknown contract: missing');
  assert.equal(pause.code, 'contract-receipt-missing');
});
