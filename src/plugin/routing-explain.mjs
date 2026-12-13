import { efficiencyKernel, schedulingKernel } from './trusted-pack-adapters.mjs';

// Routing is owned by the shared kernel. Absence of that dependency is explicit,
// rather than a locally reconstructed eligibility or diversity verdict.
export function explainRouting(input, kernel = efficiencyKernel) {
  if (typeof kernel.explainSeats !== 'function') return null;
  const explanation = kernel.explainSeats(input);
  if (!explanation || typeof explanation !== 'object') throw new TypeError('Invalid routing explanation');
  if (explanation.explanationDigest) return explanation;
  return { ...explanation, explanationDigest: schedulingKernel.sha256(explanation) };
}
