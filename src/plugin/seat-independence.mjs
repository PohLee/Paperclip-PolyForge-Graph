import { efficiencyKernel } from './trusted-pack-adapters.mjs';

// Missing kernel functions must never turn missing evidence into a successful proof.
export function createReviewIndependenceCheck({ loadTeam, kernel = efficiencyKernel }) {
  if (typeof loadTeam !== 'function') throw new TypeError('A trusted team loader is required');
  return async context => {
    if (typeof kernel.proveTeamIndependence !== 'function') return false;
    const team = await loadTeam(context);
    if (!team || !Array.isArray(team.receipts) || !Array.isArray(team.declarations) || !team.receipts.length) return false;
    const text = value => typeof value === 'string' && !!value.trim();
    const author = team.authorAgentId;
    const current = team.currentExecution;
    if (team.executionReceiptsVerified !== true || !context?.verifiedExecution ||
        current?.agentId !== context.verifiedExecution.agentId || current?.executionId !== context.verifiedExecution.executionId) return false;
    if (!text(author) || !text(current?.agentId) || !text(current?.executionId)) return false;
    if (team.receipts.some(r => {
      const identity = r.executed ?? r.identity;
      const trusted = identity?.source === 'harness-receipt' && identity?.state !== 'unverified' && identity?.verified !== false && team.capabilities?.executedModelReceipt === true;
      return !text(r.seat ?? r.name) || !text(r.agentId) || !text(r.executionId) || !text(r.sessionId) || !r.isolationEvidence || r.agentId === author || !trusted;
    })) return false;
    if (new Set(team.receipts.map(r => r.seat ?? r.name)).size !== team.receipts.length) return false;
    for (const key of ['agentId', 'executionId', 'sessionId'])
      if (new Set(team.receipts.map(r => r[key])).size !== team.receipts.length) return false;
    if (!team.receipts.some(r => r.agentId === current.agentId && r.executionId === current.executionId)) return false;
    return kernel.proveTeamIndependence(team.receipts, team.declarations, {
      executionReceiptsVerified: true, authorAgentId: author, currentExecution: current,
    })?.status === 'proven';
  };
}

export function executionProvenance(selection, observation, inventory, kernel = efficiencyKernel) {
  if (typeof kernel.resolveExecutedIdentity !== 'function') return {
    requested: selection?.requested ?? null, executed: null, relation: 'unknown', attributedTo: null,
    independence: 'unproven', reasons: ['identity_unknown'],
  };
  const executed = kernel.resolveExecutedIdentity(observation, inventory);
  const requestedRef = selection?.provenance?.requested?.modelRef ?? selection?.requested?.modelRef ?? null;
  const ref = executed?.ref ?? null;
  const relation = requestedRef && ref ? (requestedRef === ref ? 'same' : 'different') : 'unknown';
  return { requested: selection?.provenance?.requested ?? selection?.requested ?? null, executed,
    relation, attributedTo: ref, independence: 'unproven', reasons: relation === 'different' ? ['executed_differs'] : [] };
}
