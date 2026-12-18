import { continuityKernel } from './trusted-pack-adapters.mjs';

// The caller must persist the returned budget state atomically before dispatch.
export function planScreenshotMatrix(inputs, plan, budgetState, operation, policy = {}) {
  const applicability = continuityKernel.decideApplicability(inputs);
  if (applicability.decision !== 'applicable') return { applicability, status: applicability.decision };
  const runPlan = continuityKernel.createRunPlan(applicability, inputs, plan);
  if (runPlan.status === 'unverified') return { applicability, ...runPlan };
  if (!operation?.matrixId || !operation.operationId || !operation.buildDigest ||
      !Number.isSafeInteger(policy.matrixRuns) || policy.matrixRuns < 0) throw new Error('Invalid matrix operation or budget');
  const budget = continuityKernel.chargeMatrixStart(budgetState, operation,
    { maxStartsPerDelivery: policy.matrixRuns, maxStartsPerBuild: policy.maxStartsPerBuild });
  return { applicability, plan: runPlan, ...budget };
}

// These labels describe evidence, not an assumed Paperclip lifecycle.
export function normalizeDispatchState(row, { admitted = false, assignment, executionFinished = false } = {}) {
  if (row?.state === 'checkpointed') return 'checkpointed';
  if (row?.state === 'reserved') return 'reserved';
  if (executionFinished && row?.agent_run_id) return 'stalled';
  if (row?.checkout_verified_at && row.agent_run_id) return 'started';
  if (row?.issue_id && (row.state === 'woken' || row.agent_run_id || assignment?.outcome === 'confirmed_success')) return 'dispatched';
  if (admitted || row) return 'admitted';
  return 'requested';
}
