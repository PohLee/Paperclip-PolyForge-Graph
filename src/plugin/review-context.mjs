import { supervisorReviewRequirements } from '../core/engine.mjs';
import { modelSeatRules } from './trusted-pack-adapters.mjs';
import { latestAttemptArtifacts, artifactBody } from '../core/artifact-output.mjs';
import { continuityKernel } from './trusted-pack-adapters.mjs';
import { withholdGroomingSelfReview } from './grooming-visibility.mjs';

const copy = value => structuredClone(value);

export function exactContinuityEvidence(requirements, evidence) {
  return requirements.map(requirement => ({ requirement: copy(requirement),
    ...continuityKernel.requireExact(requirement, evidence) }));
}

export function deliveryMessage(state, viewer, now) {
  const snapshot = continuityKernel.buildSnapshot(state, viewer, now);
  return { snapshot, final: continuityKernel.renderFinal(snapshot, now) };
}

export function isIndependentReview(run, nodeId, phase = 'work') {
  const node = run.graph.nodes.find(item => item.id === nodeId);
  return Boolean(node && (phase === 'supervisor' || node.independentOf?.length));
}

// The first review sees the work product and pinned constraints, not the
// author's self-assessment, work decisions, or intermediate conversation.
export function reviewPacket(run, nodeId, phase = 'work', { includeSupervisorRequirements = true } = {}) {
  if (!isIndependentReview(run, nodeId, phase)) return null;
  // codebase-grooming: the first PE assessment never sees the LE self-review.
  run = withholdGroomingSelfReview(run);
  const node = run.graph.nodes.find(item => item.id === nodeId);
  if (phase === 'work' && run.packId === 'adlc' && run.graph.id === 'implementation' && ['0.1.14', '0.1.15', '0.1.16', '0.1.17'].includes(run.graph.version) &&
      ['council-a','council-b','council-c'].includes(nodeId)) {
    const pr = run.nodeStates['integrate-candidate']?.attempts.at(-1)?.output?.adlcProductMethods?.implementation_pr;
    return { schemaVersion: 1, runId: run.id, graphId: run.graph.id, graphVersion: run.graph.version,
      reviewNodeId: nodeId, phase, freshContextRequired: true, candidates: [], sourceArtifacts: [],
      subject: pr && { repository: pr.repository, pullNumber: pr.pullNumber, headSha: pr.headSha },
      requirementsAndConstraints: { contract_pins: copy(run.input.contract_pins) },
      note: 'Inspect the complete diff at this exact head. Submit independent findings before reading peer opinions.' };
  }
  if (phase === 'work' && run.graph.id === 'requirements-baseline' && run.packId === 'adlc' &&
      run.graph.nodes.some(item => item.id === 'judge-peer')) {
    if (nodeId === 'judge' || nodeId === 'judge-peer') {
      const source = modelSeatRules.paperclipArenaSource(run);
      return { schemaVersion: 1, reviewNodeId: nodeId, phase, freshContextRequired: true,
        instruction: node.purpose, produces: node.produces, candidates: [], sourceArtifacts: [],
        requirementsAndConstraints: modelSeatRules.blindArenaPacket(source, nodeId === 'judge-peer') };
    }
    if (nodeId === 'candidate-b') {
      const scope = run.nodeStates['classify-scope'].attempts.at(-1).output;
      return { schemaVersion: 1, reviewNodeId: nodeId, phase, freshContextRequired: true,
        instruction: node.purpose, candidates: [], sourceArtifacts: [],
        requirementsAndConstraints: { scope: copy(scope.adlcProductMethods?.product_scope ?? scope.scope_record),
          accepted_intent: copy(run.input.accepted_intent) } };
    }
  }
  const candidateIds = phase === 'supervisor' ? [nodeId] : node.independentOf;
  const candidates = candidateIds.map(id => {
    const state = run.nodeStates[id];
    const attempt = state?.attempts?.at(-1);
    const output = copy(attempt?.output ?? state?.output ?? null);
    if (run.packId === 'adlc' && run.graph.id === 'bug-fast-lane' && id === 'integrate-candidate') {
      delete output?.adlcProductMethods?.defectCaseReview;
    }
    return {
      nodeId: id, status: state?.status ?? 'pending',
      artifacts: copy(state?.artifacts ?? attempt?.artifacts ?? []),
      output,
      evidence: copy(attempt?.evidence ?? state?.evidence ?? []),
    };
  });
  const withheldPeers = new Set(phase === 'work' && node.produces?.includes('product_council_opinion')
    ? run.graph.nodes.filter(peer => peer.produces?.includes('product_council_opinion')).map(peer => peer.id) : []);
  const sourceArtifacts = Object.entries(run.nodeStates)
    .filter(([id, state]) => !candidateIds.includes(id) && !withheldPeers.has(id) && state.status === 'completed')
    .map(([id, state]) => ({ nodeId: id, artifacts: copy(state.artifacts ?? []) }))
    .filter(item => item.artifacts.length);
  const prior = run.packId === 'adlc' && run.graph.id === 'implementation' && ['0.1.16', '0.1.17'].includes(run.graph.version) &&
    phase === 'supervisor' && run.nodeStates[nodeId]?.attempts?.at(-2);
  const requirements = phase === 'supervisor' && node.review && includeSupervisorRequirements
    ? supervisorReviewRequirements(run, node) : null;
  // A supervisor child can only read its projected run. Include the final work
  // products for cited branches without copying their authors' review history.
  const acceptedSourceReports = requirements?.acceptedSourceRefs?.filter(source => source.ref).map(source => {
    const attempt = run.nodeStates[source.nodeId].attempts.at(-1);
    return { nodeId: source.nodeId, decisionId: source.decisionId,
      artifacts: latestAttemptArtifacts(attempt).map(artifact => ({
        kind: artifact.kind, id: artifact.id, version: artifact.version, body: copy(artifactBody(attempt, artifact)),
      })) };
  });
  return {
    schemaVersion: 1, runId: run.id, graphId: run.graph.id, graphVersion: run.graph.version,
    packId: run.packId, packVersion: run.packVersion, reviewNodeId: nodeId, phase,
    freshContextRequired: Boolean(node.freshContextRequired),
    requirementsAndConstraints: copy(run.input), candidates, sourceArtifacts,
    note: 'Read candidate artifacts and cited source evidence directly. Record findings with severity and location. Author self-review is available after the independent disposition.',
    ...(prior?.supervisorReview?.outcome === 'rework' && { deltaReview: {
      decisionId:prior.supervisorReview.decisionId,
      previous:latestAttemptArtifacts(prior).map(({id,version,kind})=>({id,version,kind})),
      instruction:'Compare exact revisions and verify the prior blockers and affected regressions. Report any new blocker. For scoped build rework add evidence with kind rework_scope, ticketIds and ref.'
    }}),
    ...requirements,
    ...(acceptedSourceReports && { acceptedSourceReports }),
  };
}

export function projectReviewRun(run, nodeId, phase = 'work', options) {
  const packet = reviewPacket(run, nodeId, phase, options);
  if (!packet) return run;
  return {
    id: run.id, status: run.status, packId: run.packId, packVersion: run.packVersion,
    graph: { id: run.graph.id, version: run.graph.version,
      nodes: [run.graph.nodes.find(item => item.id === nodeId)], edges: [] },
    input: packet.requirementsAndConstraints, reviewPacket: packet,
    nodeStates: Object.fromEntries(packet.candidates.map(candidate => [candidate.nodeId, candidate])),
  };
}

export function contextInventory(parts) {
  const components = Object.entries(parts).map(([name, value]) => ({
    name, characters: String(value ?? '').length,
    truncated: (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '')).includes('[truncated;') || (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '')).includes('[nested content omitted;'),
  }));
  return { unit: 'UTF-16 code units', components,
    totalCharacters: components.reduce((total, item) => total + item.characters, 0),
    modelRequestMeasured: false };
}

// Derived from the durable Graph state, so a new session can recover without
// trusting an agent-authored summary as the source of truth.
export function handoffSnapshot(run, { decisions = [], workItems = [] } = {}) {
  run = withholdGroomingSelfReview(run);
  const completed = Object.entries(run.nodeStates)
    .filter(([, state]) => state.status === 'completed')
    .map(([nodeId, state]) => ({ nodeId, artifacts: copy(state.artifacts ?? []),
      evidence: copy(state.evidence ?? state.attempts?.at(-1)?.evidence ?? []) }));
  const pending = Object.entries(run.nodeStates)
    .filter(([, state]) => state.status !== 'completed')
    .map(([nodeId, state]) => ({ nodeId, status: state.status }));
  return { runId: run.id, graphId: run.graph.id, packVersion: run.packVersion,
    goalAndConstraints: copy(run.input), completed, pending,
    decisions: decisions.map(item => ({ id: item.id, type: item.type, outcome: item.outcome,
      reason: item.reason, evidence: copy(item.evidence ?? []) })),
    nextActions: workItems.map(item => ({ nodeId: item.nodeId, phase: item.phase,
      operation: item.operation, role: item.role, reason: item.reason })),
    unresolvedHumanDecision: copy(run.pendingHuman ?? null),
    fullStateRef: `graph-run:${run.id}` };
}
