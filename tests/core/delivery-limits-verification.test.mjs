import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DELIVERY_LIMITS,
  DELIVERY_LIMIT_HARD_MAX,
  GraphEngine,
  runValidationDigest,
} from '../../src/core/index.mjs';
import { consumeDeliveryReset, initDelivery } from '../../src/core/delivery-limits.mjs';
import { hasStandaloneMaintenanceAdmission } from '../../src/core/standalone-maintenance.mjs';

const owner = { id: 'owner', kind: 'human', roles: ['human-owner', 'maker'] };
const maker = { id: 'maker', kind: 'agent', roles: ['maker'] };

function verificationPack(version, { maxReworks = 7, maxRunResets } = {}) {
  return {
    id: 'adlc',
    version,
    graphs: [{
      id: 'verification',
      version,
      start: 'verify',
      ...(maxRunResets !== undefined && { maxRunResets }),
      nodes: [
        { id: 'verify', type: 'task', role: 'maker' },
        { id: 'review-route', type: 'decision', role: 'human-owner', decisionType: 'review-route', reworkTarget: 'verify', maxReworks },
        { id: 'end', type: 'end' },
      ],
      edges: [
        { from: 'verify', to: 'review-route' },
        { from: 'review-route', to: 'end', when: 'accept' },
      ],
    }],
    decisionRules: [{ type: 'review-route', mode: 'manual', allowedKinds: ['human'], allowedRoles: ['human-owner'], outcomes: ['accept', 'rework'] }],
  };
}

function makeState(graph, deliveryLimits) {
  const run = { id: 'run-1', status: 'running', input: { deliveryId: 'd-1' }, graph };
  const state = { runs: { [run.id]: run }, deliveries: {}, audit: [] };
  initDelivery(state, run, '2026-01-01T00:00:00Z', deliveryLimits);
  return { state, run };
}

function standaloneRun(version) {
  const pr = { repository: 'acme/repo', pullNumber: 12, headSha: 'a'.repeat(40) };
  const common = {
    receiptId: 'rcpt-1',
    maintenanceRunId: 'maint-1',
    admissionDecisionId: 'dec-1',
    contractDigest: 'digest-1',
    ...pr,
  };
  return {
    packId: 'adlc',
    graph: { id: 'verification', version },
    input: {
      contract_pins: [],
      pr_head: pr,
      grooming_handoff: { id: 'handoff-1', delivery: { destination: 'maintenance-change' } },
      standalone_maintenance_admission: { kind: 'standalone-maintenance-admission', version: 1, ...common },
      maintenance_admission_receipt: { kind: 'maintenance-admission-receipt', version: 1, handoffId: 'handoff-1', ...common },
    },
  };
}

test('ordinary graph without maxRunResets or high maxReworks stays capped at 6 resets', () => {
  const { state, run } = makeState({
    nodes: [
      { id: 'work', type: 'task' },
      { id: 'gate', type: 'decision', maxReworks: 3 },
    ],
  });
  for (let i = 1; i <= DELIVERY_LIMITS.runResets; i++) {
    const result = consumeDeliveryReset(state, run);
    assert.deepEqual(result, { allowed: true, count: i, limit: 6 });
  }
  assert.deepEqual(consumeDeliveryReset(state, run), { allowed: false, count: 6, limit: 6 });
});

test('verification graph with review-route maxReworks 7 reaches round 8 escalation via GraphEngine', async () => {
  const engine = new GraphEngine();
  await engine.registerPack(verificationPack('0.1.13', { maxReworks: 7, maxRunResets: 12 }));
  const run = await engine.startRun({
    packId: 'adlc',
    packVersion: '0.1.13',
    graphId: 'verification',
    actor: owner,
    input: { deliveryId: 'ver-1' },
  });

  for (let round = 1; round <= 7; round++) {
    await engine.submitNode({ runId: run.id, nodeId: 'verify', actor: { ...maker, executionId: `exec-${round}` }, artifacts: [{ id: 'manifest', version: `v${round}` }] });
    await engine.decideNode({ runId: run.id, nodeId: 'review-route', actor: owner, outcome: 'rework', reason: `Round ${round}` });
    const current = await engine.getRun(run.id);
    assert.equal(current.status, 'running', `round ${round} should remain running instead of stopping with run_reset_limit`);
    assert.equal(current.resetCount, round);
  }

  await engine.submitNode({ runId: run.id, nodeId: 'verify', actor: { ...maker, executionId: 'exec-8' }, artifacts: [{ id: 'manifest', version: 'v8' }] });
  await engine.decideNode({ runId: run.id, nodeId: 'review-route', actor: owner, outcome: 'rework', reason: 'Round 8 escalation' });
  const escalated = await engine.getRun(run.id);
  assert.equal(escalated.status, 'paused');
  assert.equal(escalated.pendingHuman?.kind, 'rework_limit');
  assert.equal(escalated.resetCount, 7);

  await engine.resolveReworkLimit({
    runId: run.id,
    expectedRunDigest: runValidationDigest(escalated),
    expectedDecisionId: escalated.pendingHuman.decisionId,
    actor: owner,
    outcome: 'continue',
    reason: 'Grant one final attempt after round 8 escalation',
  });
  const resumed = await engine.getRun(run.id);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.resetCount, 8);
});

test('explicit operator limits, including six, cap a graph reset allowance', () => {
  const { state, run } = makeState({
    nodes: [{ id: 'review-route', type: 'decision', maxReworks: 7 }],
  }, { runResets: 4 });
  for (let i = 1; i <= 4; i++) {
    assert.deepEqual(consumeDeliveryReset(state, run), { allowed: true, count: i, limit: 4 });
  }
  assert.deepEqual(consumeDeliveryReset(state, run), { allowed: false, count: 4, limit: 4 });

  const cappedByOperator = makeState({
    maxRunResets: 12,
    nodes: [{ id: 'review-route', type: 'decision', maxReworks: 7 }],
  }, { runResets: 4 });
  cappedByOperator.run.resetCount = 4;
  assert.deepEqual(consumeDeliveryReset(cappedByOperator.state, cappedByOperator.run), { allowed: false, count: 4, limit: 4 });

  const explicitDefault = makeState({ maxRunResets: 12, nodes: [] }, { runResets: 6 });
  explicitDefault.run.resetCount = 6;
  assert.deepEqual(consumeDeliveryReset(explicitDefault.state, explicitDefault.run),
    { allowed: false, count: 6, limit: 6 });

  const cappedByGraph = makeState({
    maxRunResets: 12,
    nodes: [],
  }, { runResets: 15 });
  cappedByGraph.run.resetCount = 12;
  assert.deepEqual(consumeDeliveryReset(cappedByGraph.state, cappedByGraph.run), { allowed: false, count: 12, limit: 12 });
});

test('explicit graph.maxRunResets allows up to 12 when operator has not overridden', () => {
  const { state, run } = makeState({
    maxRunResets: 12,
    nodes: [],
  });
  for (let i = 1; i <= 12; i++) {
    assert.deepEqual(consumeDeliveryReset(state, run), { allowed: true, count: i, limit: 12 });
  }
  assert.deepEqual(consumeDeliveryReset(state, run), { allowed: false, count: 12, limit: 12 });
});

test('effective reset limit never exceeds hard max 20', () => {
  const fromNodes = makeState({
    maxRunResets: DELIVERY_LIMIT_HARD_MAX.runResets,
    nodes: [{ id: 'review-route', type: 'decision', maxReworks: 25 }],
  });
  for (let i = 1; i <= DELIVERY_LIMIT_HARD_MAX.runResets; i++) {
    assert.deepEqual(consumeDeliveryReset(fromNodes.state, fromNodes.run), { allowed: true, count: i, limit: 20 });
  }
  assert.deepEqual(consumeDeliveryReset(fromNodes.state, fromNodes.run), { allowed: false, count: 20, limit: 20 });

  const fromGraph = makeState({
    maxRunResets: 99,
    nodes: [],
  });
  fromGraph.run.resetCount = 20;
  assert.deepEqual(consumeDeliveryReset(fromGraph.state, fromGraph.run), { allowed: false, count: 20, limit: 20 });
});

test('standalone-maintenance accepts verification 0.1.12 and 0.1.13 and rejects others', () => {
  assert.equal(hasStandaloneMaintenanceAdmission(standaloneRun('0.1.12')), true);
  assert.equal(hasStandaloneMaintenanceAdmission(standaloneRun('0.1.13')), true);
  assert.equal(hasStandaloneMaintenanceAdmission(standaloneRun('0.1.11')), false);
  assert.equal(hasStandaloneMaintenanceAdmission(standaloneRun('0.1.14')), false);
});
