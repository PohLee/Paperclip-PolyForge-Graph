import { createPublicKey, verify } from 'node:crypto';
import { schedulingKernel } from './trusted-pack-adapters.mjs';
import { canonical } from '../core/canonical.mjs';

const { plannedCandidateObligations, verifyCandidateObligations } = schedulingKernel;
const fail = () => { throw Error('Scheduled candidate obligation verification is unavailable'); };

// The independent host signs a short-lived snapshot of its CURRENT receipts.
// The graph supplies the approved plan and execution lineage. Neither the
// submitted report nor a scheduler flag can establish an approval.
export function verifyScheduledCandidate({ companyId, run, lineage, decisions, project, now = Date.now() }) {
  const pull = run.input?.pr_head;
  const approved = lineage.filter(r => r.nodeStates?.['schedule-gate']?.status === 'completed');
  if (!project?.scheduleEvidencePublicKey || !pull || approved.length !== 1 ||
      lineage.some(r => r.input?.paperclipCompanyId !== companyId || r.input?.projectId !== run.input.projectId ||
        ['paused','stopped'].includes(r.status))) fail();
  const parent = approved[0], gate = parent.nodeStates['schedule-gate'];
  const planNode = parent.nodeStates['plan-tickets'];
  const approvedPlan = planNode?.attempts?.at(-1)?.output?.adlcProductMethods?.scheduling_plan;
  const find = (state, runId, nodeId) => {
    const d = decisions.find(row => row.id === state?.attempts?.at(-1)?.decisionId);
    if (!d || d.runId !== runId || d.nodeId !== nodeId || d.status !== 'decided' ||
        decisions.some(row => row.supersedes === d.id)) fail();
    return d;
  };
  const approval = find(gate,parent.id,'schedule-gate');
  if (gate.outcome !== 'approve' || approval.outcome !== 'approve' || planNode?.status !== 'completed' ||
      !approvedPlan?.id || !approvedPlan.version || !approval.evidence.some(item => item.kind === 'scheduling_plan' &&
        item.subjectRefs?.some(ref => ref.artifactId === approvedPlan.id && ref.version === approvedPlan.version))) fail();
  const decision = find(run.nodeStates.g5,run.id,'g5');
  const records = decision.evidence.filter(e => e.kind === 'scheduled_candidate_receipts');
  if (records.length !== 1 || decision.outcome !== 'accept') fail();
  const { snapshot, signature } = records[0];
  const key = createPublicKey(project.scheduleEvidencePublicKey);
  if (!snapshot || key.asymmetricKeyType !== 'ed25519' || typeof signature !== 'string' ||
      !verify(null, Buffer.from(canonical(snapshot)), key, Buffer.from(signature,'base64'))) fail();
  const { candidate, receipts, independence, issuedAt, expiresAt } = snapshot;
  if (snapshot.schema !== 'polyforge.scheduled-candidate/1' || snapshot.companyId !== companyId ||
      snapshot.projectId !== run.input.projectId || snapshot.runId !== run.id ||
      snapshot.scheduleDecisionId !== approval.id || snapshot.repository !== pull.repository ||
      snapshot.pullNumber !== pull.pullNumber || candidate?.sha !== pull.headSha ||
      !Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) ||
      !(issuedAt <= now && now < expiresAt && expiresAt - issuedAt <= 3600000) ||
      snapshot.legacyExcluded !== true || snapshot.current !== true) fail();
  const report = plannedCandidateObligations(approvedPlan);
  if (report.status !== 'planned' || report.tickets.length !== candidate?.members?.length) fail();
  const result = verifyCandidateObligations({ approvedPlan, report, candidate, receipts, independence });
  if (result.status !== 'accept') fail();
  return result;
}
