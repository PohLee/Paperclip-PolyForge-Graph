import { efficiencyKernel } from './trusted-pack-adapters.mjs';

// Missing kernel functions must never turn missing evidence into a successful proof.
export function createReviewIndependenceCheck({ loadTeam, kernel = efficiencyKernel }) {
  if (typeof loadTeam !== 'function') throw new TypeError('A trusted team loader is required');
  return async context => {
    if (typeof kernel.proveTeamIndependence !== 'function') return false;
    const team = await loadTeam(context);
    if (!team || !Array.isArray(team.receipts) || !Array.isArray(team.declarations) || !team.receipts.length) return false;
    return kernel.proveTeamIndependence(team.receipts, team.declarations)?.status === 'proven';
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
