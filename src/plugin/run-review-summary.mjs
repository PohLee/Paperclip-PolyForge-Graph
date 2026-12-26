import { triageSummary } from './trusted-pack-adapters.mjs';

export function runReviewSummary(run, decisions, reviewScope) {
  if (reviewScope || run?.packId !== 'adlc') return {};
  const nodes = run.nodeStates;
  if (run.graph.id === 'request-triage') {
    const gate = nodes['triage-disposition'];
    const attempt = gate?.attempts?.at(-1);
    if (gate?.status !== 'completed' || !attempt?.decisionId || attempt.outcome !== gate.outcome) return {};
    const record = decisions.find(row => row.id === attempt.decisionId && row.runId === run.id &&
      row.nodeId === 'triage-disposition' && row.type === 'request-triage' && row.status === 'decided' &&
      row.outcome === gate.outcome);
    if (!record) return {};
    const summary = triageSummary(nodes['assess-request']?.output, record.outcome, record.reason);
    if (!summary) return {};
    if (summary.disposition === 'ready') {
      if (nodes.g1?.outcome === 'hold') summary.deliveryStatus = 'held';
      else if (['paused', 'stopped'].includes(run.status)) summary.deliveryStatus = run.status;
    }
    return { triageSummary: summary };
  }
  if (run.graph.id !== 'bug-fast-lane' || !['0.1.1', '0.1.2'].includes(run.graph.version)) return {};
  const integration = nodes['integrate-candidate'];
  if (!['awaiting_self_review', 'awaiting_supervisor_review', 'completed'].includes(integration?.status)) return {};
  const methods = integration.output?.adlcProductMethods;
  const review = methods?.defectCaseReview, pr = methods?.implementation_pr;
  if (!pr || !review || review.source !== 'github-check' || review.repository !== pr.repository ||
      review.pullNumber !== pr.pullNumber || review.headSha !== pr.headSha) return {};
  return { defectCaseReview: review };
}
