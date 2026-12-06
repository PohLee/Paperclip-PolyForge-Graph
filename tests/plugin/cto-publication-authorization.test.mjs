import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizedDecision } from '../../src/host/contract-publication-authorization.mjs';
import manifest from '../../src/plugin/manifest.mjs';

function fixture(role) {
  const node = { id: 'g4', role, type: 'decision', decisionType: 'technical-contract-approval',
    candidateNodes: ['prepare-g4'], candidateKinds: ['technical_approval_manifest'] };
  const graph = { id: 'technical-design', version: '0.1.1', nodes: [node] };
  const pack = { id: 'adlc', version: '1.0.0', graphs: [graph], decisionRules: [{ type: node.decisionType,
    mode: 'manual', allowedKinds: ['agent'], allowedRoles: [role] }] };
  const run = { packId: 'adlc', packVersion: '1.0.0', pack, graph, mode: 'manual', nodeStates: {
    'prepare-g4': { status: 'completed', artifacts: [{ id: 'manifest', version: 'v1', kind: 'technical_approval_manifest' }] },
    g4: { status: 'completed', attempts: [{ decisionId: 'decision' }] } } };
  const decision = { id: 'decision', nodeId: 'g4', type: node.decisionType, status: 'decided', outcome: 'accept',
    actor: { id: 'configured-cto', kind: 'agent', roles: [role] },
    evidence: [{ subjectRefs: [{ artifactId: 'manifest', version: 'v1' }] }] };
  const project = { ctoId: 'configured-cto' };
  const authorize = () => authorizedDecision(run, [decision], project, 'technical', 'decision',
    { id: 'manifest', revisionId: 'v1' }, 'manual');
  return { run, graph, pack, node, decision, project, authorize };
}

test('G4 binds the configured CTO to the exact role in the pinned Pack', () => {
  for (const role of ['cto', 'cto-caio']) {
    const f = fixture(role);
    assert.doesNotThrow(f.authorize);
    f.decision.actor.roles = [role === 'cto' ? 'cto-caio' : 'cto'];
    assert.throws(f.authorize, /authoriz/i);
    f.decision.actor.roles = [role];
    f.project.ctoId = 'another-agent';
    assert.throws(f.authorize, /authoriz/i);
    f.project.ctoId = 'configured-cto';
    f.run.graph = { ...f.graph, nodes: [{ ...f.node, role: role === 'cto' ? 'cto-caio' : 'cto' }] };
    assert.throws(f.authorize, /authoriz/i);
    f.run.graph = f.graph;
    f.run.packVersion = 'different-release';
    assert.throws(f.authorize, /authoriz/i);
    f.run.packVersion = f.pack.version;
    f.decision.actor.kind = 'human';
    assert.throws(f.authorize, /authoriz/i);
    f.decision.actor.kind = 'agent';
    f.pack.decisionRules[0].allowedRoles = ['unrelated-role'];
    assert.throws(f.authorize, /authoriz/i);
  }
});

test('the managed CTO has the exact requested display name and title', () => {
  const cto = manifest.agents.find(agent => agent.agentKey === 'adlc:cto-caio');
  assert.ok(cto);
  assert.equal(cto.displayName, 'Chief Technology Officer');
  assert.equal(cto.title, 'Chief Technology Officer');
});
