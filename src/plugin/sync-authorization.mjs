import { resolvePureSyncMapping } from './branch-sync-store.mjs';
import { continuityKernel } from './trusted-pack-adapters.mjs';
import { isDeepStrictEqual } from 'node:util';

const { syncSubject, syncGrant, reconcileSync } = continuityKernel;
const value = (run, node, kind) => {
  const state = run.nodeStates[node];
  if (state?.status !== 'completed') throw Error('Missing current ' + node);
  return state.attempts.at(-1)?.output?.adlcProductMethods?.[kind];
};

function subject(run, project) {
  const context = value(run, 'prepare-g5', 'merge_context');
  const plan = value(run, 'modernize', 'modernize_report');
  const pull = run.input.pr_head;
  if (run.graph.id !== 'verification' || !project.ownerId || !project.githubRepositoryId ||
      project.repository?.toLowerCase() !== pull.repository.toLowerCase() ||
      plan.baseBranch !== 'main' || plan.mergeBaseSha !== plan.baseSha || plan.headSha !== pull.headSha ||
      plan.outcome !== 'MODERNIZE' || context.modelRisk !== 'low' || context.riskLevel !== 'low' ||
      !isDeepStrictEqual(run.contract_pins, run.input.contract_pins))
    throw Error('Clean sync requires a current approved project and verification context');
  return syncSubject({
    project: JSON.stringify([run.input.paperclipCompanyId,run.input.projectId,project.githubRepositoryId]),
    pull, base: plan.baseSha, pins: run.contract_pins, scope: run.input.verification_scope,
    policy: [run.packId, run.packVersion, run.graph.version, project.automationMode,
      project.riskRules ?? [], project.ciPaths ?? [], project.neverAutoMerge ?? {},
      project.requiredChecks ?? [], project.regressionCheck ?? null, project.evidenceAppId ?? null],
    manifest: value(run, 'verify-head', 'verification_manifest'), risk: context.risk,
    exception: !!run.nodeStates['verification-exception']?.attempts?.length
  });
}

export function offerHostedSync(run, project, escalation, now = Date.now(), maxAgeHours = 24) {
  if (run.mode !== 'manual' || project?.syncApprovalEnabled !== true ||
      project.implementationBranchSyncEnabled !== true || project.implementationMergeEnabled !== true || !['assisted','full-auto'].includes(project.automationMode) ||
      (project.automationMode === 'full-auto' && project.allowFullAuto !== true) ||
      escalation?.nodeId !== 'g5' || escalation.runId !== run.id ||
      escalation.evidence?.some(e => e.kind === 'clean_sync_grant')) return null;
  const handoff = run.input.grooming_handoff;
  if (handoff && (project.codebaseGrooming?.mergeDelegation !== true || !handoff.delivery ||
      handoff.risk?.effective !== 'low' || handoff.delivery.deliveryGroupMembers?.length !== 1 ||
      run.input.maintenance_admission_receipt ||
      run.nodeStates['prepare-g5']?.attempts?.at(-1)?.output?.adlcProductMethods?.merge_context?.authorAgentId === project.ownerId)) return null;
  if (!Number.isInteger(maxAgeHours) || maxAgeHours < 1 || maxAgeHours > 24) return null;
  const issuedAt = Date.parse(escalation.at), expiresAt = issuedAt + maxAgeHours * 3600000;
  if (!(issuedAt <= now && now < expiresAt)) return null;
  try {
    return syncGrant({subject:subject(run, project), issuer:project.ownerId, sourceRun:run.id, issuedAt, expiresAt});
  } catch { return null; }
}

// Read the original authenticated choice from host state. A request payload
// or an agent's escalation evidence can never supply the delegation itself.
export function hostedGrant(source, decisions, project, now = Date.now()) {
  const gate = source.nodeStates.g5;
  const decision = decisions.find(d => d.id === gate?.attempts.at(-1)?.decisionId);
  if (gate?.status !== 'completed' || decision?.runId !== source.id || decision.nodeId !== 'g5' ||
      decision.status !== 'decided' || decision.outcome !== 'accept' || decision.actor?.kind !== 'human' ||
      decision.actor.id !== project.ownerId || !decision.actor.roles?.includes('human-owner') ||
      decisions.some(d => d.supersedes === decision.id) || ['paused','stopped'].includes(source.status)) return null;
  const escalation = decisions.find(d => d.id === decision.supersedes);
  const grants = decision.evidence.filter(e => e.kind === 'clean_sync_grant');
  if (grants.length !== 1) return null;
  const maxAgeHours = source.input.grooming_handoff ? (grants[0].grant?.expiresAt - Date.parse(escalation?.at)) / 3600000 : 24;
  const offer = offerHostedSync(source, project, escalation, now, maxAgeHours);
  if (!offer || project.revokedSyncGrants?.includes(offer.id) || !isDeepStrictEqual(grants[0].grant, offer) ||
      !decision.evidence.some(e => e.kind === 'paperclip_decision' && e.interactionId === grants[0].interactionId))
    return null;
  return offer;
}

export function hostedSyncAuthorization({ source, decisions, project, run, chain, now = Date.now() }) {
  const grant = hostedGrant(source, decisions, project, now);
  if (!grant || run.mode !== 'assisted' || run.input.paperclipIssueId !== source.input.paperclipIssueId ||
      ['paused','stopped'].includes(run.status)) throw Error('Clean sync permission expired or withdrawn');
  const result = reconcileSync({ grant, original: subject(source,project), issuer:project.ownerId,
    sourceRun:source.id, current:subject(run,project), chain, now, checks:'pass',
    revoked:false, stopped:false, effect:'absent' });
  if (result.action !== 'authorize') throw Error('Refresh the merge decision: ' + result.reason);
  return result;
}

export async function syncPermissionForSuccessor({ engine, db, run, project, headSha, syncId }) {
  const previous = run.input.branch_sync?.grant;
  if (project?.syncApprovalEnabled !== true || (!previous && run.mode !== 'manual')) return null;
  const source = previous ? await engine.getRun(previous.sourceRun) : run;
  if (!source || source.input.paperclipCompanyId !== run.input.paperclipCompanyId ||
      source.input.projectId !== run.input.projectId) return null;
  const decisions = await engine.listDecisions({runId:source.id});
  const grant = hostedGrant(source, decisions, project);
  if (!grant || (previous && grant.id !== previous.id)) return null;
  const mapping = await resolvePureSyncMapping(db, { companyId:source.input.paperclipCompanyId,
    repositoryId:project.githubRepositoryId, pullNumber:grant.subject.number,
    fromHeadSha:grant.subject.head, toHeadSha:headSha });
  if (!mapping?.syncOnlyEligible || mapping.steps.at(-1)?.syncId !== syncId ||
      mapping.steps.at(-1).sourceRunId !== run.id || mapping.steps[0].sourceRunId !== source.id ||
      mapping.steps[0].oldBaseSha !== grant.subject.base ||
      !mapping.steps.every((step,i) => (!i || mapping.steps[i-1].successorRunId === step.sourceRunId) &&
        step.mapping.documentationOnly === true && step.mapping.repository.toLowerCase() === grant.subject.repository)) return null;
  return { id:grant.id, sourceRun:source.id };
}

export async function checkHostedDelegation({ db, run, project, state, now }) {
  const ref = run.input.branch_sync?.grant;
  if (!ref) return;
  const source = state.runs[ref.sourceRun];
  if (!source || !source.startedBy?.id || !isDeepStrictEqual(run.startedBy, source.startedBy) ||
      source.input.paperclipCompanyId !== run.input.paperclipCompanyId ||
      source.input.projectId !== run.input.projectId) throw Error('Untrusted sync source');
  const mapping = await resolvePureSyncMapping(db, { companyId:run.input.paperclipCompanyId,
    repositoryId:project.githubRepositoryId, pullNumber:run.input.pr_head.pullNumber,
    fromHeadSha:source.input.pr_head.headSha, toHeadSha:run.input.pr_head.headSha });
  if (!mapping?.syncOnlyEligible || mapping.steps.at(-1)?.successorRunId !== run.id ||
      mapping.steps[0].sourceRunId !== source.id || !mapping.steps.every((step,i) =>
        (!i || mapping.steps[i-1].successorRunId === step.sourceRunId) &&
        step.mapping.documentationOnly === true && step.mapping.repository.toLowerCase() === project.repository.toLowerCase() &&
        state.runs[step.sourceRunId] && !['paused','stopped'].includes(state.runs[step.sourceRunId].status)))
    throw Error('Incomplete clean sync history');
  const resolution = hostedSyncAuthorization({source,decisions:state.decisions,project,run,chain:mapping.chain,now});
  if (resolution.grantId !== ref.id) throw Error('Original sync grant changed');
  return resolution;
}
