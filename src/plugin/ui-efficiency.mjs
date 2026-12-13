// Only aggregate values from a report explicitly bound to the requested project
// may cross into the UI. Never forward the underlying ledger or scheduler rows.
export function efficiencyView(efficiency, scope) {
  if (!scope?.companyId || !scope?.projectId ||
      efficiency?.scope?.companyId !== scope.companyId || efficiency?.scope?.projectId !== scope.projectId) return null;
  const value = item => {
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (typeof item === 'string' && /^-?\d+(?:\.\d+)?$/.test(item) && Number.isFinite(Number(item))) return Number(item);
    if (!item || typeof item !== 'object') return null;
    if (Number.isFinite(item.num) && Number.isFinite(item.den) && item.den > 0) return { num: item.num, den: item.den };
    if (item.state === 'no-sample') return { state: 'no-sample' };
    if (item.state === 'unknown') return { state: 'unknown' };
    return null;
  };
  const metrics = efficiency.views?.efficiency ?? efficiency.metrics ?? {};
  const review = efficiency.views?.reviewCosts ?? efficiency.reviewCosts ?? {};
  const advice = efficiency.quotaAdvice;
  return {
    metrics: Object.fromEntries(['directMedian', 'allocatedMedian', 'allocatedMean', 'zeroDelivery', 'utilization'].map(key => [key, value(metrics[key])])),
    reviewCosts: {
      ...Object.fromEntries(['ticketsPerThousandTokens', 'duplicateShare', 'teamCostPerClosedBlocker'].map(key => [key, value(review[key])])),
      matrix: { missingProof: value(review.matrix?.missingProof), failed: value(review.matrix?.failed) },
    },
    coverage: { attempts: { total: value(efficiency.coverage?.attempts?.total), withUsage: value(efficiency.coverage?.attempts?.withUsage) }, tickets: { completed: value(efficiency.coverage?.tickets?.completed), fullUsage: value(efficiency.coverage?.tickets?.fullUsage), excludedForUsage: value(efficiency.coverage?.tickets?.excludedForUsage) } },
    denominators: Object.fromEntries(['completedTickets','fullUsageTickets','attempts'].map(key => [key, value(efficiency.denominators?.[key])])),
    cohorts: { projectId: efficiency.cohorts?.projectId === scope.projectId ? scope.projectId : null },
    quotaAdvice: advice ? {
      applies: false,
      effective: value(advice.parallel?.effective),
      ceiling: value(advice.parallel?.ceiling),
      proposed: value(advice.recommendation?.proposed),
    } : null,
  };
}

