import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCompanyWorkflowEngine } from '../../src/plugin/workflow-tools.mjs';
import { GraphEngine, MemoryStore, runValidationDigest, createWorkflowRuntime } from '../../src/core/index.mjs';
import { createCompanyApi } from '../../src/plugin/company-api.mjs';
import { createPackHostAdapterRegistry, governedPackGraph } from '../../src/plugin/pack-host-support.mjs';
import { trustedPackAdapters, adapterBundleDigest, adapterBuildMode } from '../../src/plugin/trusted-pack-adapters.mjs';
import { createCreativeHostServices } from '../../src/plugin/creative-host-services.mjs';
import { createPackRuntimeRecovery } from '../../src/plugin/pack-runtime-recovery.mjs';
import { packDigest } from '../../src/plugin/pack-snapshot.mjs';
import { projectReviewRun } from '../../src/plugin/review-context.mjs';
import { pack as installedAdlc } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import { pack as installedCreative } from '../../../PolyForge-Stacks/shared/adlc-creative-team/index.mjs';

const legacy = { id: 'legacy', version: '1', graphs: [{ id: 'ordinary', nodes: [{ id: 'task', type: 'task' }] }] };
const creative = { id: 'creative-team', version: '1', runtimeRequirements: {
  trustedHostServices: ['artifactRootForRun'], artifactValidation: 'createCreativeHostApi required',
}, graphs: [{ id: 'design', nodes: [{ id: 'design', type: 'task' }] }] };
const runtimeStore = () => {
  const records = new Map();
  const validations = new Map();
  return { get: async (company, run) => records.get(`${company}:${run}`) ?? null,
    record: async (company, run, identity) => {
      const key = `${company}:${run}`, prior = records.get(key);
      if (prior && JSON.stringify(prior) !== JSON.stringify(identity)) throw new Error('Pinned host adapter identity changed for run');
      records.set(key, identity); return identity;
    }, forget: (company, run) => records.delete(`${company}:${run}`),
    getLatestValidation: async (company, run) => validations.get(`${company}:${run}`) ?? null,
    setLatestValidation: (company, run, validation) => validations.set(`${company}:${run}`, validation) };
};
const registry = (adapters = trustedPackAdapters, store = runtimeStore()) => createPackHostAdapterRegistry({
  trustedAdapters: adapters, adapterBundleDigest, runtimeStore: store, runValidationDigest, systemActorId: 'test.graph',
});

test('host adapter registry preserves legacy paths and rejects counterfeit declared contracts', async () => {
  const host = registry();
  assert.equal(governedPackGraph(legacy, 'ordinary'), false);
  assert.equal(host.statusPack(legacy).available, true);
  assert.equal(host.statusPack(creative).available, false);

  const counterfeit = { id: 'adlc', version: installedAdlc.version,
    productMethodContracts: [{ artifactKind: 'request_brief', validator: 'fake' }],
    graphs: [{ id: 'request-triage', nodes: [{ id: 'task', type: 'task', produces: ['request_brief'] }] }] };
  const malicious = { ...counterfeit, hostAdapter: { supported: true } };
  assert.equal(host.resolve(counterfeit), null);
  assert.equal(host.resolve(malicious), null);

  let writes = 0;
  const oldRun = { id: 'old-adlc', packId: 'adlc', packVersion: installedAdlc.version, pack: counterfeit,
    graph: counterfeit.graphs[0], nodeStates: {} };
  const legacyRun = { id: 'legacy-run', packId: 'legacy', packVersion: '1', pack: legacy, graph: legacy.graphs[0] };
  const engine = { async getRun(id) { return id === oldRun.id ? oldRun : id === legacyRun.id ? legacyRun : null; },
    async submitNode() { writes++; }, async decideNode() { writes++; }, async resolveHumanGate() { writes++; },
    async recordSelfReview() { writes++; }, async recordWorkDecision() { writes++; },
    async recordProductDecision() { writes++; },
    async startRun() { writes++; }, async getReadyNodes() { return ['task']; }, async getWorkItems() { return [{ nodeId: 'task' }]; } };
  const guarded = host.withEngine(engine, 'co', [counterfeit, legacy]);
  for (const method of ['submitNode', 'decideNode', 'resolveHumanGate', 'recordSelfReview']) {
    await assert.rejects(guarded[method]({ runId: oldRun.id }), /Unsupported Pack host contract/);
  }
  await assert.rejects(guarded.recordProductDecision({ runId: oldRun.id }), /Unsupported Pack host contract/);
  assert.deepEqual(await guarded.getReadyNodes(oldRun.id), []);
  assert.deepEqual(await guarded.getWorkItems(oldRun.id), []);
  assert.equal((await host.runStatus(guarded, 'co', oldRun)).available, false);
  await guarded.startRun({ packId: 'legacy', packVersion: '1', graphId: 'ordinary' });
  await guarded.submitNode({ runId: legacyRun.id });
  assert.equal(writes, 2);
});

test('installed ADLC adapter validates output before real Core mutation and pins its exact release', async () => {
  assert.equal(adapterBuildMode, 'source-test', 'source tests use the local Pack module; production bundles embed the serializable release snapshot');
  const store = runtimeStore();
  const adapters = registry(trustedPackAdapters, store);
  assert.ok(adapters.resolve(installedAdlc));
  const coreStore = new MemoryStore();
  const engine = new GraphEngine({ store: coreStore });
  await engine.registerPack(installedAdlc);
  const guarded = adapters.withEngine(engine, 'company-1', [installedAdlc]);
  const actor = { id: 'paperclip-user', kind: 'human', roles: ['human-owner', 'cpo', 'product-owner'], executionId: null };
  const run = await guarded.startRun({ packId: installedAdlc.id, packVersion: installedAdlc.version,
    graphId: 'request-triage', mode: 'manual', actor, input: { source_request: { artifactId: 'request-1', version: '1' } } });
  assert.equal((await store.get('company-1', run.id)).packDigest, adapters.resolve(installedAdlc).identity.packDigest);
  const before = await coreStore.read();
  const beforeRun = await engine.getRun(run.id);
  await assert.rejects(guarded.resolveConflict({ runId: run.id, conflictId: 'missing-displayed-conflict',
    actor, outcome: 'stop', reason: 'Owner decision without a displayed snapshot' }), /Missing conflict decision run digest/);
  const bad = { id: 'brief-1', version: '1', literalAsk: 'Please add a setting' };
  const grill = { id: 'grill', version: '1', itemId: 'request-1', itemVersion: '1', humanQuestions: [],
    factualAnswers: [], sentAt: '2026-01-01T00:00Z', asOf: '2026-01-01T00:00Z', status: 'answered' };
  const artifacts = [{ kind: 'request_brief', id: bad.id, version: bad.version },
    { kind: 'grill_record', id: grill.id, version: grill.version }];
  await assert.rejects(guarded.submitNode({ runId: run.id, nodeId: 'assess-request', actor,
    output: { triage_report: 'Ready' }, artifacts,
    payloads: { grill_record: grill, request_brief: bad } }), /sourceRef is required/);
  assert.equal((await coreStore.read()).revision, before.revision);
  await assert.rejects(guarded.submitNode({ runId: run.id, nodeId: 'assess-request', actor,
    output: { triage_report: 'Ready' }, artifacts,
    payloads: { grill_record: grill, request_brief: { ...bad, sourceRef: 'issue:1', underlyingProblem: 'unclear', affectedUser: 'user',
      desiredOutcome: 'setting', acceptanceBoundary: 'one setting', owner: 'cpo', mustHaves: [], hardConstraints: [],
      exclusions: [], unknowns: [], problemStatus: 'reported' } } }), /(input|Output|contract|source request|Decision Records)/i);
  assert.deepEqual(await engine.getRun(run.id), beforeRun);
  assert.equal((await coreStore.read()).revision, before.revision);
});

test('a defect submission replays its first CI observation and a revised PR gets a fresh observation', async () => {
  const nodeId = 'integrate-candidate', kind = 'implementation_pr';
  const pack = { id: 'adlc', version: installedAdlc.version,
    decisionRules: [{ type: 'review', mode: 'manual', allowedKinds: ['human'], allowedRoles: ['reviewer'] }], graphs: [{
    id: 'bug-fast-lane', version: '0.1.1', start: nodeId,
    nodes: [{ id: nodeId, type: 'task', role: 'developer', produces: [kind], review: { supervisorRole: 'reviewer' } },
      { id: 'end', type: 'end' }], edges: [{ from: nodeId, to: 'end' }],
  }] };
  let evidenceEnabled = () => true, inspections = 0;
  const binding = runtimeStore();
  const adapters = createPackHostAdapterRegistry({ trustedAdapters: [{ ...trustedPackAdapters[0], packDigest: packDigest(pack) }],
    adapterBundleDigest, runtimeStore: binding, runValidationDigest, systemActorId: 'test.graph',
    hostServices: { services: { async inspectDefectFix({ pr }) {
      inspections++;
      return evidenceEnabled() ? { status: 'matched', source: 'github-check', headSha: pr.headSha, caseId: 'case-' + inspections } : undefined;
    } } } });
  const engine = new GraphEngine();
  await engine.registerPack(pack);
  const pins = [{ section: 'product', contractId: 'C1', commit: 'f'.repeat(40) }];
  const state = await engine.store.read();
  state.audit.push({ kind: 'contract.merged', projectId: 'project', section: 'product', contractId: 'C1',
    mergeCommitSha: pins[0].commit, supersedes: null });
  await engine.store.write(state, state.revision);
  const actor = { id: 'developer', kind: 'agent', roles: ['developer'], executionId: 'dev-1' };
  const run = await engine.startRun({ packId: pack.id, packVersion: pack.version, graphId: pack.graphs[0].id,
    input: { projectId: 'project', contract_pins: pins }, actor: { kind: 'human', id: 'owner', roles: ['human-owner'] } });
  await binding.record('company', run.id, adapters.resolve(pack).identity);
  const guarded = adapters.withEngine(engine, 'company', [pack]);
  const artifact = { kind, id: 'pr-1', version: '1' };
  const pr = { id: artifact.id, version: artifact.version, repository: 'team/app', pullNumber: 1,
    headSha: 'a'.repeat(40), contract_pins: pins };
  const command = { runId: run.id, nodeId, actor, idempotencyKey: 'submit-v1', payloads: { [kind]: pr }, artifacts: [artifact] };
  const [first, concurrent] = await Promise.all([guarded.submitNode(command), guarded.submitNode(command)]);
  assert.deepEqual(concurrent, first);
  assert.equal(first.output.adlcProductMethods.defectCaseReview.headSha, pr.headSha);
  const current = await guarded.getRun(run.id);
  const independent = projectReviewRun(current, nodeId, 'supervisor');
  const candidate = independent.reviewPacket.candidates[0].output.adlcProductMethods;
  assert.deepEqual(candidate[kind], pr);
  assert.equal(Object.hasOwn(candidate, 'defectCaseReview'), false);
  assert.ok(current.nodeStates[nodeId].attempts.at(-1).output.adlcProductMethods.defectCaseReview);
  evidenceEnabled = () => false;
  assert.deepEqual(await guarded.submitNode(command), first);
  assert.equal(inspections, 2);
  for (const different of [{ output: { edited: true } }, { actor: { ...actor, executionId: 'another' } },
    { expectedDispatch: { runId: run.id, nodeId, attempt: 2, phase: 'produce' } }]) {
    await assert.rejects(guarded.submitNode({ ...command, ...different }), /different Pack request/);
  }
  const revision = { runId: run.id, nodeId, actor, artifactVersion: '2', idempotencyKey: 'revise-v2',
    revisedArtifact: { ...artifact, version: '2' }, revisedPayload: { ...pr, version: '2', headSha: 'b'.repeat(40) } };
  // The project enables evidence between the two observations on the same revised head.
  evidenceEnabled = () => inspections > 3;
  const [revised, concurrentRevision] = await Promise.all([guarded.recordSelfReview(revision), guarded.recordSelfReview(revision)]);
  assert.deepEqual(concurrentRevision, revised);
  assert.deepEqual(await guarded.recordSelfReview(revision), revised);
  for (const change of [{ fixes: ['other fix'] }, { actor: { ...actor, executionId: 'other' } },
    { expectedDispatch: { runId: run.id, nodeId, attempt: 2, phase: 'self' } }]) {
    await assert.rejects(guarded.recordSelfReview({ ...revision, ...change }), /different Pack request/);
  }
  assert.equal(revised.output.adlcProductMethods[kind].headSha, 'b'.repeat(40));
  assert.equal(Object.hasOwn(revised.output.adlcProductMethods, 'defectCaseReview'), false);
  assert.equal(inspections, 4);
  const legacyState = await engine.store.read();
  delete legacyState.idempotency[`node:${run.id}:${nodeId}:submit-v1`].hostRequestDigest;
  delete legacyState.idempotency[`self:${run.id}:${nodeId}:revise-v2`].hostRequestDigest;
  await engine.store.write(legacyState, legacyState.revision);
  assert.deepEqual(await guarded.recordSelfReview(revision), revised);
  await assert.rejects(guarded.recordSelfReview({ ...revision, fixes: ['other fix'] }), /different request/);
  assert.deepEqual(await guarded.submitNode(command), first);
  await assert.rejects(guarded.submitNode({ ...command, output: { edited: true } }), /different request/);
});

test('installed ADLC facade completes a reviewed experiment through revised payload, native gate, and automatic end', async () => {
  const store = runtimeStore();
  const adapters = registry(trustedPackAdapters, store);
  const coreStore = new MemoryStore();
  const engine = new GraphEngine({ store: coreStore });
  await engine.registerPack(installedAdlc);
  const guarded = adapters.withEngine(engine, 'company-lifecycle', [installedAdlc]);
  const feature = 'facade-lifecycle';
  const owner = { id: 'board-user', kind: 'human', roles: ['human-owner', 'cpo'], executionId: null };
  const baseline = await guarded.recordProductDecision({ feature, actor: owner, status: 'approved',
    outcome: 'Test baseline', reason: 'Start the facade lifecycle fixture', evidence: [{ kind: 'requirement', id: 'REQ-1' }] });
  const run = await guarded.startRun({ packId: installedAdlc.id, packVersion: installedAdlc.version,
    graphId: 'product-experiment', mode: 'autonomous', actor: owner,
    input: { feature, accepted_intent: { id: 'intent-1', version: '1' },
      versioned_requirement: { id: 'REQ-1', version: '1' }, product_decision_refs: [baseline.id] } });

  async function finishTask(node, payloads = {}) {
    const worker = { id: `agent-${node.id}`, kind: 'agent', roles: [node.role], executionId: `exec-${node.id}` };
    const artifacts = (node.produces ?? []).map(kind => ({ id: payloads[kind]?.id ?? `${node.id}-${kind}`,
      version: payloads[kind]?.version ?? '1', kind }));
    const workDecision = await guarded.recordWorkDecision({ runId: run.id, nodeId: node.id, actor: worker,
      category: 'process', question: `Which procedure applies to ${node.id}?`,
      options: [{ id: 'pinned-node', label: 'Follow the pinned node' }], outcome: 'pinned-node',
      reason: 'The pinned Graph defines this fixture step.', ruleRef: `node:${node.id}`, behaviorImpact: 'none',
      productDecisionRefs: run.input.product_decision_refs,
      evidence: [{ kind: 'requirement', summary: 'Versioned fixture requirement',
        sourceRef: { kind: 'run_input', key: 'versioned_requirement' } }] });
    await guarded.submitNode({ runId: run.id, nodeId: node.id, actor: worker, artifacts, payloads,
      output: { result: node.id }, decisionIds: [workDecision.id], productDecisionRefs: run.input.product_decision_refs });
    if (!node.review) return;
    if (node.id === 'assess-probe') {
      await guarded.recordSelfReview({ runId: run.id, nodeId: node.id, actor: worker, artifactVersion: '1',
        findings: [{ severity: 'P1', status: 'open' }] });
      const prior = payloads.experiment_record;
      const revised = { ...prior, version: '2', evidenceType: 'direct-user',
        observationRef: 'user-session-1', observedResult: 'Participants completed the task' };
      const command = { runId: run.id, nodeId: node.id, actor: worker, artifactVersion: '2', findings: [],
        idempotencyKey: 'revised-probe', expectedDispatch: { runId: run.id, nodeId: node.id, attempt: 1, phase: 'work' },
        revisedArtifact: { kind: 'experiment_record', id: prior.id, version: '2' }, revisedPayload: revised };
      const saved = await guarded.recordSelfReview(command);
      assert.deepEqual(await guarded.recordSelfReview(command), saved);
      const changed = { ...command, revisedPayload: { ...revised, observedResult: 'A different result' } };
      await assert.rejects(guarded.recordSelfReview(changed), /different Pack request/);
      const state = await coreStore.read();
      const receipt = state.idempotency[`self:${run.id}:${node.id}:revised-probe`];
      assert.ok(receipt.hostRequestDigest);
      delete receipt.hostRequestDigest;
      await coreStore.write({ ...state, revision: state.revision + 1 }, state.revision);
      assert.deepEqual(await guarded.recordSelfReview(command), saved);
      await assert.rejects(guarded.recordSelfReview(changed), /different request/);
      assert.equal((await coreStore.read()).revision, state.revision + 1);
    } else {
      await guarded.recordSelfReview({ runId: run.id, nodeId: node.id, actor: worker,
        artifactVersion: artifacts.at(-1).version, findings: [] });
    }
    const reviewRule = installedAdlc.decisionRules.find(item => item.type === node.review.decisionType && item.mode === 'autonomous');
    const reviewArtifacts = node.id === 'assess-probe' ? artifacts.map(item => item.kind === 'experiment_record'
      ? { ...item, version: '2' } : item) : artifacts;
    await guarded.reviewWork({ runId: run.id, nodeId: node.id,
      actor: { id: `reviewer-${node.id}`, kind: 'agent', roles: [node.review.supervisorRole], executionId: `review-${node.id}` },
      outcome: 'accept', reason: 'Independent supervisor accepted the fixture artifact.',
      evidence: (reviewRule?.requiredEvidence ?? []).map(kind => ({ kind,
        subjectRefs: reviewArtifacts.map(item => ({ artifactId: item.id, version: item.version })) })) });
  }

  await assert.rejects(guarded.submitNode({ runId: run.id, nodeId: 'plan-probe',
    actor: { id: 'spoof', kind: 'system', roles: [], executionId: null } }), /Authenticated host system actor/);
  let pending = (await guarded.getReadyNodes(run.id))[0];
  await finishTask(pending);
  pending = (await guarded.getReadyNodes(run.id))[0];
  await finishTask(pending);
  pending = (await guarded.getReadyNodes(run.id))[0];
  assert.equal(pending.id, 'assess-probe');
  const experiment = { id: 'experiment-1', version: '1', hypothesis: 'Operators use the shortcut',
    targetUser: 'Operators', riskyAssumption: 'The shortcut is discoverable', probe: 'Observed usability session',
    supportCriterion: 'Most participants complete the task', refuteCriterion: 'Participants cannot find it',
    evidenceType: 'technical-feasibility', decisionOwner: 'cpo', state: 'supported',
    executedAt: '2026-11-08T00:00:00Z', observationRef: 'technical-probe-1',
    observedResult: 'A technical proof of concept works', recommendedNext: 'build' };
  await finishTask(pending, { experiment_record: experiment, evidence_ledger: { id: 'ledger-1', version: '1', claims: [] } });
  const readyGate = (await guarded.getReadyNodes(run.id))[0];
  assert.equal(readyGate.id, 'experiment-gate');
  await assert.rejects(guarded.submitNode({ runId: run.id, nodeId: 'experiment-gate',
    actor: { id: 'test.graph', kind: 'system', roles: [], executionId: null } }), /Host system actor is limited/);
  const current = await guarded.getRun(run.id);
  const currentRecord = current.nodeStates['assess-probe'].output.adlcProductMethods.experiment_record;
  assert.equal(currentRecord.version, '2');
  for (const expectedRunDigest of [null, '']) {
    await assert.rejects(guarded.decideNode({ runId: run.id, nodeId: 'experiment-gate', actor: owner, outcome: 'human',
      reason: 'An explicitly invalid digest must be rejected', expectedRunDigest }), /Invalid expectedRunDigest/);
  }
  await assert.rejects(guarded.decideNode({ runId: run.id, nodeId: 'experiment-gate', actor: owner, outcome: 'human',
    reason: 'Answer from an obsolete displayed snapshot', expectedRunDigest: runValidationDigest(run) }), /Run changed since validation/);
  assert.deepEqual(await guarded.getRun(run.id), current, 'a stale direct decision must not mutate the run');
  await guarded.decideNode({ runId: run.id, nodeId: 'experiment-gate', actor: owner, outcome: 'human',
    reason: 'Request a native human decision' });
  const displayedWait = await guarded.getRun(run.id);
  const stateAfterDisplay = await coreStore.read();
  const priorRevision = stateAfterDisplay.revision;
  stateAfterDisplay.runs[run.id].updatedAt = '2026-11-19T00:00:00.000Z';
  stateAfterDisplay.revision++;
  await coreStore.write(stateAfterDisplay, priorRevision);
  const staleArgs = { runId: run.id, nodeId: 'experiment-gate', actor: owner, outcome: 'build',
    reason: 'The revised record has direct user evidence', expectedDecisionId: displayedWait.pendingHuman.escalationDecisionId,
    expectedRunDigest: runValidationDigest(displayedWait) };
  await assert.rejects(guarded.resolveHumanGate(staleArgs), /Run changed since validation/);
  await assert.rejects(guarded.resolveHumanGate({ ...staleArgs, expectedRunDigest: undefined }), /Missing human decision run digest/);
  assert.equal((await guarded.getRun(run.id)).pendingHuman.escalationDecisionId, displayedWait.pendingHuman.escalationDecisionId);
  const evidence = [{ kind: 'experiment_record', subjectRefs: [{ artifactId: currentRecord.id, version: currentRecord.version }] },
    { kind: 'evidence_ledger', subjectRefs: [{ artifactId: currentRecord.id, version: currentRecord.version }] }];
  await guarded.resolveHumanGate({ runId: run.id, expectedRunDigest: runValidationDigest(await guarded.getRun(run.id)), expectedDecisionId: (await guarded.getRun(run.id)).pendingHuman.escalationDecisionId, nodeId: 'experiment-gate', actor: owner, outcome: 'build',
    reason: 'The revised record has direct user evidence', evidence });
  const automatic = (await guarded.getWorkItems(run.id))[0];
  assert.equal(automatic.nodeId, 'experiment-build');
  const complete = { runId: run.id, nodeId: automatic.nodeId,
    actor: { id: 'test.graph', kind: 'system', roles: [], executionId: null },
    expectedDispatch: { runId: run.id, nodeId: automatic.nodeId, attempt: 1, phase: 'work' },
    output: { automatedTransition: true }, idempotencyKey: `auto:${run.id}` };
  await assert.rejects(guarded.submitNode({ ...complete, expectedRunDigest: runValidationDigest(displayedWait) }), /Run changed since validation/);
  await guarded.submitNode({ ...complete, expectedRunDigest: runValidationDigest(await guarded.getRun(run.id)) });
  assert.equal((await guarded.getRun(run.id)).status, 'completed');
  assert.equal((await adapters.runStatus(guarded, 'company-lifecycle', await guarded.getRun(run.id))).available, true);

  const priorRun = await engine.getRun(run.id);
  const beforeRecoveryDecisions = await engine.listDecisions({ runId: run.id });
  store.forget('company-lifecycle', run.id);
  const lostBinding = await adapters.runStatus(guarded, 'company-lifecycle', priorRun);
  assert.equal(lostBinding.available, false);
  assert.equal(lostBinding.recoverable, true);
  let validationRevision = 0;
  const recovery = createPackRuntimeRecovery({
    readSnapshot: () => coreStore.read(),
    resolveOwner: async ({ claimedActor }) => claimedActor,
    resolveValidator: async pinnedRun => {
      const resolution = adapters.resolve(pinnedRun.pack);
      const api = resolution.descriptor.createHostApi({ engine, runValidationDigest,
        resolveActor: async () => { throw new Error('Read-only recovery validation must not resolve a mutation actor'); } });
      return { identity: resolution.identity, validateRun: api.validateRun.bind(api) };
    },
    finalizeValidation: async fields => {
      const state = await coreStore.read();
      if (state.revision !== fields.expectedStateRevision) return { committed: false };
      const token = `fixture-validation-${++validationRevision}`;
      if (fields.validation.status === 'valid') await store.record(fields.companyId, fields.runId, fields.identity);
      state.runs[fields.runId].hostValidationId = token;
      state.revision += 1;
      await coreStore.write(state, fields.expectedStateRevision);
      store.setLatestValidation(fields.companyId, fields.runId, { status: fields.validation.status,
        valid: fields.validation.status === 'valid', validationToken: token, issues: fields.validation.issues });
      return { committed: true, validationRevision, validationToken: token,
        newStateRevision: state.revision, previousIdentity: null };
    },
  });
  const recovered = await recovery.revalidate({ companyId: 'company-lifecycle', runId: run.id, actor: owner,
    reason: 'Restore the exact trusted validator binding after the sidecar record was lost.' });
  assert.equal(recovered.valid, true, JSON.stringify(recovered.issues));
  const afterRecoveryRun = await engine.getRun(run.id);
  const { hostValidationId: _validationId, ...afterRecoveryHistory } = afterRecoveryRun;
  assert.deepEqual(afterRecoveryHistory, priorRun, 'revalidation changes only the recovery token, not run history');
  assert.deepEqual(await engine.listDecisions({ runId: run.id }), beforeRecoveryDecisions);
  const restartedRegistry = registry(trustedPackAdapters, store);
  const restartedEngine = restartedRegistry.withEngine(engine, 'company-lifecycle', [installedAdlc]);
  const recoveredStatus = await restartedRegistry.runStatus(restartedEngine, 'company-lifecycle', afterRecoveryRun);
  assert.equal(recoveredStatus.available, true, 'a restart with the recovered exact identity accepts the validated legacy run');
});

test('installed Creative adapter completes a supported intake path through the configured HTTP host and real Core facade', async t => {
  const root = await mkdtemp(join(tmpdir(), 'polyforge-creative-facade-'));
  const artifactRoot = join(root, 'paperclip-volume', 'creative-artifacts');
  let decisionRpcCalls = 0;
  const gateway = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const input = raw ? JSON.parse(raw) : {};
    const result = request.url === '/v1/creative/capabilities'
      ? { protocol: 'polyforge-creative-host-v1', result: { services: ['resolveDecisionEvidence'], imageProviderIds: [], imageDecoder: false } }
      : request.url === '/v1/creative/evidence/resolve'
        ? (decisionRpcCalls++, { protocol: 'polyforge-creative-host-v1', companyId: input.companyId, result: input.requiredKinds.map(kind => ({
          kind, payload: { id: `evidence-${kind}`, version: '1', summary: 'Local fixture evidence' },
          sourceRef: { kind: 'creative_brief', id: 'brief-1', version: '1' },
        })) })
        : { protocol: 'polyforge-creative-host-v1', error: 'unknown endpoint' };
    response.writeHead(request.url === '/v1/creative/capabilities' || request.url === '/v1/creative/evidence/resolve' ? 200 : 404,
      { 'content-type': 'application/json' }); response.end(JSON.stringify(result));
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => gateway.close(resolve)); await rm(root, { recursive: true, force: true }); });
  const gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;
  await writeFile(join(root, 'polyforge.runtime.json'), JSON.stringify({ creativeHost: {
    artifactRoot, gatewayUrl, gatewayTokenEnv: 'POLYFORGE_CREATIVE_TEST_TOKEN', timeoutMs: 1000, allowedImageProviderIds: [],
  } }));
  const creativeServices = await createCreativeHostServices({ root, env: { POLYFORGE_CREATIVE_TEST_TOKEN: 'fixture-token' } });
  assert.equal(creativeServices.available, true);
  let latestValidation = null;
  const runtimeBindings = runtimeStore();
  runtimeBindings.getLatestValidation = async () => latestValidation;
  const creativeRegistry = createPackHostAdapterRegistry({
    trustedAdapters: trustedPackAdapters, adapterBundleDigest, runtimeStore: runtimeBindings, runValidationDigest,
    systemActorId: 'test.graph', hostServices: creativeServices,
  });
  const engine = new GraphEngine();
  await engine.registerPack(installedCreative);
  const guarded = creativeRegistry.withEngine(engine, 'creative-company', [installedCreative]);
  const owner = { id: 'creative-owner', kind: 'human', roles: ['human-owner', 'head-of-design'], executionId: null };
  const run = await guarded.startRun({ packId: installedCreative.id, packVersion: installedCreative.version,
    graphId: 'creative-intake', mode: 'manual', actor: owner, input: { brief: 'Create a landing page for a new product.' } });
  const payloads = [
    { kind: 'context_inventory', payload: { id: 'context-1', version: '1', summary: 'Available project context', sources: [{ kind: 'run_input', key: 'brief' }] } },
    { kind: 'clarification_record', payload: { id: 'questions-1', version: '1', questions: [], knownAnswers: [] } },
    { kind: 'creative_brief', payload: { id: 'brief-1', version: '1', objective: 'Explain the product', audience: 'New customers', surfaceMode: 'persuade' } },
  ];
  for (const [index, nodeId] of ['read-context', 'clarify-brief', 'synthesize-brief'].entries()) {
    const { kind, payload } = payloads[index];
    const role = installedCreative.graphs.find(item => item.id === 'creative-intake').nodes.find(item => item.id === nodeId).role;
    await guarded.submitNode({ runId: run.id, nodeId, actor: {
      id: `creative-agent-${index}`, kind: 'agent', roles: [role],
      executionId: `creative-exec-${index}`,
    }, output: { [kind]: payload }, artifacts: [{ kind, id: payload.id, version: payload.version }], payloads: { [kind]: payload } });
  }
  const beforeDecision = await guarded.getRun(run.id);
  assert.equal(beforeDecision.nodeStates['synthesize-brief'].status, 'completed');
  await assert.rejects(guarded.decideNode({ runId: run.id, nodeId: 'route-work', actor: owner, outcome: 'human',
    reason: 'Answer from an obsolete displayed snapshot', expectedRunDigest: runValidationDigest(run) }), /Run changed since validation/);
  assert.deepEqual(await guarded.getRun(run.id), beforeDecision, 'the governed Creative adapter preserves the displayed digest');
  await guarded.decideNode({ runId: run.id, nodeId: 'route-work', actor: owner, outcome: 'human', reason: 'Request the native creative route decision' });
  const current = await guarded.getRun(run.id);
  const brief = current.nodeStates['synthesize-brief'].output.creativeArtifacts.creative_brief;
  await guarded.resolveHumanGate({ runId: run.id, expectedRunDigest: runValidationDigest(current), expectedDecisionId: current.pendingHuman.escalationDecisionId, nodeId: 'route-work', actor: owner, outcome: 'brief-ready',
    reason: 'The brief is sufficiently clear to proceed.', evidence: [{ kind: 'creative_brief', payload: brief,
      sourceRef: { kind: 'creative_brief', id: brief.id, version: brief.version } }] });
  const endWork = (await guarded.getWorkItems(run.id))[0];
  assert.equal(endWork.nodeId, 'brief-ready');
  await guarded.submitNode({ runId: run.id, nodeId: endWork.nodeId,
    actor: { id: 'test.graph', kind: 'system', roles: [], executionId: null },
    output: { automatedTransition: true }, idempotencyKey: `auto:${run.id}` });
  const status = await creativeRegistry.runStatus(guarded, 'creative-company', await guarded.getRun(run.id));
  assert.equal(status.available, true);
  assert.equal(decisionRpcCalls, 3, 'both gate claims and the native human decision used configured tenant-scoped evidence');
  assert.equal((await guarded.getRun(run.id)).status, 'completed');
  latestValidation = { status: 'invalid', valid: false, issues: [{ code: 'fixture-invalid', message: 'Fixture recovery rejection' }] };
  const blocked = await creativeRegistry.runStatus(guarded, 'creative-company', await guarded.getRun(run.id));
  assert.equal(blocked.available, false, 'a latest invalid recovery audit blocks an otherwise matching pinned adapter');
  assert.match(blocked.reason, /Latest host revalidation is invalid/);
});

test('run without a pinned Pack snapshot fails closed, while ordinary legacy run remains supported', async () => {
  const host = registry();
  const missing = { id: 'run-missing-pack', packId: 'adlc', packVersion: installedAdlc.version,
    graph: installedAdlc.graphs.find(item => item.id === 'request-triage') };
  assert.equal((await host.runStatus({}, 'company-1', missing)).available, false);
});

test('start-plan-item rejects unavailable trusted wrapper before creating issue or run', async () => {
  const plan = { id: 'plan-1', projectId: 'project-1' };
  const fakePack = { id: 'adlc', version: installedAdlc.version, graphs: [
    { id: 'request-triage', nodes: [{ id: 'assess', type: 'task', produces: ['request_brief'] }] },
  ], productMethodContracts: [{ artifactKind: 'request_brief' }] };
  let issuesCreated = 0, runsStarted = 0;
  const control = { getWorkPlanItemContext: async () => ({ plan,
    item: { id: 'item-1', packId: fakePack.id, packVersion: fakePack.version, graphId: 'request-triage', input: {} }, run: null }) };
  const host = { db: { namespace: 'plugin_test', query: async () => [] }, manifest: { id: 'test.graph' },
    projects: { get: async () => ({ id: 'project-1' }) },
    issues: { list: async () => [], create: async () => { issuesCreated++; return { id: 'issue-1' }; } } };
  const packHostAdapters = registry();
  const engine = packHostAdapters.withEngine({ async startRun() { runsStarted++; } }, 'company-1', [fakePack]);
  const api = createCompanyApi({ host, catalog: () => [fakePack], engineFor: async () => ({ engine, control, store: { read: async () => ({ control: { plans: [plan] } }) } }), packHostAdapters,
    getConfig: async () => ({ defaultMode: 'manual', roleBindings: {} }),
    trustedActor: async () => ({ actor: { id: 'owner', kind: 'human', roles: ['human-owner'], executionId: null }, isAdministrator: true }),
    capabilitiesFor: async () => ({}) });
  await assert.rejects(api.command({ companyId: 'company-1', hostActor: { userId: 'owner' }, body: {
    operation: 'start-plan-item', planId: plan.id, itemId: 'item-1', reason: 'Start planned work', idempotencyKey: 'start-1',
  } }), /Unsupported Pack host contract/);
  assert.equal(issuesCreated, 0);
  assert.equal(runsStarted, 0);
});

test('pilot graph status and new starts are scoped by company while pinned runs remain recoverable', async () => {
  const pack = { id: 'adlc', version: 'pilot-fixture', graphs: [
    { id: 'small-change', hostAdmission: {}, nodes: [{ id: 'task', type: 'task' }] },
  ] };
  const store = runtimeStore();
  const adapters = createPackHostAdapterRegistry({ trustedAdapters: [{ packId: pack.id, packVersion: pack.version,
    packDigest: packDigest(pack), adapterId: 'adlc-host-api', adapterVersion: '1',
    createHostApi: ({ engine }) => ({ startRun: args => engine.startRun(args), validateRun() {} }) }],
    runtimeStore: store, adapterBundleDigest: 'pilot-fixture', runValidationDigest, systemActorId: 'test.graph',
    hostServices: { capabilities: ['adlc-small-change-pilot'],
      forRun: ({ companyId }) => companyId === 'pilot-company' ? { inspectSmallChange() {} } : {} },
  });
  const statusFor = companyId => adapters.statusPack(pack, companyId).graphs.find(item => item.id === 'small-change');
  assert.equal(statusFor('pilot-company').available, true);
  assert.equal(statusFor('ordinary-company').available, false);
  assert.equal(statusFor(undefined).available, false);
  assert.throws(() => adapters.assertPackStart(pack, 'small-change', 'ordinary-company'), /scoped Git inspection/);

  let starts = 0, childStarts = 0;
  const active = { id: 'active-pilot', packId: pack.id, packVersion: pack.version, pack,
    graph: pack.graphs[0], input: { paperclipCompanyId: 'ordinary-company', paperclipIssueId: 'issue' } };
  const parent = { id: 'parent', packId: legacy.id, packVersion: legacy.version, pack: legacy,
    graph: { id: 'ordinary', nodes: [{ id: 'child', type: 'workflow', workflow: {
      packId: pack.id, packVersion: pack.version, graphId: 'small-change' } }] },
    input: { paperclipCompanyId: 'ordinary-company', paperclipIssueId: 'issue' } };
  const raw = { getRun: async id => id === parent.id ? parent : id === active.id ? active : null,
    startRun: async () => { starts++; return { ...active, id: 'new-pilot' }; },
    startChildWorkflow: async () => { childStarts++; } };
  const request = { packId: pack.id, packVersion: pack.version, graphId: 'small-change' };
  const ordinary = adapters.withEngine(raw, 'ordinary-company', [legacy, pack]);
  await assert.rejects(ordinary.startRun(request), /scoped Git inspection/);
  await assert.rejects(ordinary.startChildWorkflow({ runId: parent.id, nodeId: 'child' }), /scoped Git inspection/);
  assert.equal(starts, 0);
  assert.equal(childStarts, 0);
  await adapters.withEngine(raw, 'pilot-company', [pack]).startRun(request);
  assert.equal(starts, 1);

  await store.record('ordinary-company', active.id, adapters.resolve(pack).identity);
  const activeStatus = await adapters.runStatus(raw, 'ordinary-company', active);
  assert.equal(activeStatus.available, true, 'removing pilot admission does not strand an existing pinned run');
  assert.equal(activeStatus.recoverable, true);
});

test('a company workflow returns its committed run ID when adapter binding is unconfirmed', async t => {
  const bindings = runtimeStore(), adapters = registry(trustedPackAdapters, bindings);
  const core = new GraphEngine();
  await core.registerPack(installedAdlc);
  const companyId = 'company-1', catalog = [installedAdlc];
  const engine = createCompanyWorkflowEngine({ engine: adapters.withEngine(core, companyId, catalog),
    companyId, catalog, packHostAdapters: adapters });
  const dispatch = t.mock.fn();
  const runtime = createWorkflowRuntime({ engine, dispatch });
  const actor = { id: 'owner', kind: 'human', roles: ['human-owner', 'cpo', 'product-owner'], executionId: null };
  const args = { packId: installedAdlc.id, packVersion: installedAdlc.version, graphId: 'request-triage', mode: 'manual',
    actor, input: { paperclipCompanyId: companyId, source_request: { artifactId: 'request-1', version: '1' } }, idempotencyKey: 'start-once' };
  t.mock.method(bindings, 'record', async () => { throw new Error('Binding read unavailable'); }, { times: 1 });
  const committed = await runtime.start(args);
  assert.equal(committed.handle.status, 'blocked');
  assert.match(committed.bindingError, /Binding read unavailable/);
  assert.equal((await core.getRun(committed.handle.runId)).id, committed.run.id);
  assert.equal(await engine.isHostRunSupported(committed.run), false);
  assert.equal(dispatch.mock.callCount(), 0);
  assert.equal((await runtime.inspect(committed.run.id)).handle.status, 'blocked');
  const recovered = await runtime.start(args);
  assert.equal(recovered.run.id, committed.run.id);
  assert.equal(recovered.bindingError, undefined);
  assert.equal(await engine.isHostRunSupported(recovered.run), true);
  assert.equal(dispatch.mock.callCount(), 1);
});
