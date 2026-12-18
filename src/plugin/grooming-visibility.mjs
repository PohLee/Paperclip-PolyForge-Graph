import { createHash } from 'node:crypto';
import { canonical } from '../core/canonical.mjs';

// codebase-grooming withholds the LE self-review from the PE until the PE records
// pe_first_assessment. This mirrors groomingVisibleArtifacts in the shared ADLC Host API:
// first-assessment runs in a fresh context and never receives le_self_review.

const GROOMING = 'codebase-grooming';
const HIDDEN_KIND = 'le_self_review';
const digest = value => 'sha256:' + createHash('sha256').update(canonical(value ?? null)).digest('hex');
const withheld = value => ({ withheld: true, digest: digest(value), reason: 'Withheld until the PE records pe_first_assessment' });

/** Artifact kinds a viewer of this grooming run may not see yet, and whether the node needs a fresh context. */
export function groomingVisibility(run, nodeId = null) {
  if (run?.packId !== 'adlc' || run.graph?.id !== GROOMING) return { hidden: [], freshContext: false };
  const firstDone = run.nodeStates?.['first-assessment']?.status === 'completed';
  return { hidden: firstDone ? [] : [HIDDEN_KIND], freshContext: nodeId === 'first-assessment' };
}

function maskOutput(output) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return output;
  const next = { ...output };
  if (Object.hasOwn(next, HIDDEN_KIND)) next[HIDDEN_KIND] = withheld(next[HIDDEN_KIND]);
  for (const key of ['adlcProductMethods', 'payloads']) {
    if (next[key] && typeof next[key] === 'object' && Object.hasOwn(next[key], HIDDEN_KIND))
      next[key] = { ...next[key], [HIDDEN_KIND]: withheld(next[key][HIDDEN_KIND]) };
  }
  return next;
}

function maskArtifacts(artifacts) {
  if (!Array.isArray(artifacts)) return artifacts;
  return artifacts.map(item => item?.kind === HIDDEN_KIND
    ? { kind: item.kind, id: item.id, version: item.version, ...withheld(item) } : item);
}

function maskAttempt(attempt) {
  if (!attempt || typeof attempt !== 'object') return attempt;
  return { ...attempt, output: maskOutput(attempt.output), artifacts: maskArtifacts(attempt.artifacts),
    ...(attempt.outputRevisions && { outputRevisions: attempt.outputRevisions.map(maskAttempt) }),
    ...(attempt.revisedOutput !== undefined && { revisedOutput: maskOutput(attempt.revisedOutput) }) };
}

/** Return a copy of the run with le_self_review replaced by its digest while it must stay hidden. */
export function withholdGroomingSelfReview(run) {
  if (!groomingVisibility(run).hidden.length) return run;
  const nodeStates = Object.fromEntries(Object.entries(run.nodeStates ?? {}).map(([id, state]) => [id, {
    ...state, output: maskOutput(state.output), artifacts: maskArtifacts(state.artifacts),
    attempts: (state.attempts ?? []).map(maskAttempt),
    ...(state.selfReviews && { selfReviews: state.selfReviews.map(maskAttempt) }),
  }]));
  return { ...run, nodeStates };
}
