import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { startSuccessorRun } from '../../src/plugin/branch-sync.mjs';
import { offerHostedSync } from '../../src/plugin/sync-authorization.mjs';
import { BASE, MAIN, companyId, projectId, repository, people, finding, groomingHarness, groomingRequest } from '../helpers/grooming-harness.mjs';
import { toHandoff } from '../helpers/grooming-flow.mjs';
import * as v from '../helpers/grooming-delivery.mjs';

async function guard(h, runId, stage, actor) {
  const state = await h.store.read();
  return h.groomingHost.assertMergeAllowed({ companyId, run: state.runs[runId], state, stage, actor });
}

const review = (h, runId, actor, outcome = 'approve') => h.groomingHost.recordPeReview({
  companyId, actor, runId, outcome, evidenceRef: 'review://exact-head', reason: 'Checked the change', idempotencyKey: outcome + ':' + runId,
});

test('a maintenance contract and its exact candidate reach real Verification, G5 and the merge-write guard', async () => {
  const gh = v.pullDouble();
  const h = await groomingHarness({ config: { codebaseGrooming: { maintenanceAdmission: true } }, adlcServices: gh.services });
  h.setCapability('maintenance-admission', '0.1.0');
  const { units: [{ handoff }] } = await toHandoff(h, { destination: 'maintenance-change' });
  await assert.rejects(v.maintenanceToCandidate(h, handoff, { key: 'out-of-scope', changedPaths: ['src/upload/public/index.mjs'] }), /Scope expansion/);
  const m = await v.maintenanceToCandidate(h, handoff);
  const receipt = v.admissionReceipt(m.run.id, { ...m, handoff });
  const evidence = { companyId, projectId, runId: m.run.id, actor: people.pe, operation: 'grooming-maintenance-receipt' };
  assert.deepEqual(await h.groomingHost.maintenanceEvidence(evidence), { maintenance_admission_receipt: receipt });
  await assert.rejects(h.groomingHost.maintenanceEvidence({ ...evidence, projectId: 'another-project' }), /not found/);
  await assert.rejects(v.verificationStart(h, { handoff, receipt: { ...receipt, acceptanceIds: ['other'] } }), /does not match the admitted maintenance run/);
  const verify = await v.verificationStart(h, { handoff, receipt });
  assert.equal(verify.graph.version, '0.1.13');
  await assert.rejects(v.routeMaintenance(h, m.run.id, 'unrelated-run'), /verificationRunRef must name a verification run/);
  assert.equal((await v.verifyToG5(h, verify.id)).riskLevel, 'low');
  await review(h, verify.id, people.pe2);
  await assert.rejects(v.g5(h, verify.id, people.owner), /verify-maintenance has not routed/);
  await v.routeMaintenance(h, m.run.id, verify.id);
  const changes = gh.changes;
  gh.changes = [{ path: changes[0].path, previousPath: 'src/upload/public/index.mjs', status: 'renamed' }];
  await assert.rejects(v.g5(h, verify.id, people.owner), /Scope expansion/);
  gh.changes = changes;
  assert.equal((await v.g5(h, verify.id, people.owner)).decision.outcome, 'accept');
  await v.requestMerge(h, verify.id);
  assert.equal((await guard(h, verify.id, 'merge-write')).path, 'exact');
  // Neither the accepted G5 nor the receipt can outlive the operator's activation.
  h.host.setActivation(['grooming-audit', 'grooming-remediation', 'downstream-grooming-enforcement']);
  await assert.rejects(guard(h, verify.id, 'merge-write'), /maintenance-admission/);
  h.host.removeActivation();
  await assert.rejects(guard(h, verify.id, 'merge-write'), /activat/i);
  h.host.setActivation(true);
  assert.equal((await guard(h, verify.id, 'merge-write')).path, 'exact');
  const recorded = (await h.services().groomingLedger.read({ projectId })).events.filter(event => event.type === 'maintenance-admission');
  assert.deepEqual(recorded.map(event => event.record.verificationRunId), [verify.id]);
  h.provider.issuedAt = new Date(Date.now() - 3_600_000).toISOString();
  await assert.rejects(guard(h, verify.id, 'merge-write'), /cannot merge/);
  h.provider.issuedAt = null;
  await review(h, verify.id, people.pe2, 'revoke');
  await assert.rejects(guard(h, verify.id, 'merge-write'), /Missing grooming_pe_review_receipt/);
});

const nextHead = 'e'.repeat(40);
const syncedPr = { ...v.pull, headSha: nextHead, version: nextHead };
const project = { id: projectId, repository, githubRepositoryId: 123, ownerId: people.owner.id, automationMode: 'assisted',
  implementationBranchSyncEnabled: true, implementationMergeEnabled: true, syncApprovalEnabled: true, codebaseGrooming: { mergeDelegation: true } };

function recordSync(h, sourceId) {
  const row = { sync_id: 'integration-sync', company_id: companyId, project_id: projectId, repository_id: project.githubRepositoryId, pull_number: v.pull.pullNumber,
    source_run_id: sourceId, authorized_head_sha: v.pull.headSha, result_head_sha: nextHead, base_sha: BASE, result_base_sha: MAIN,
    generation: 1, state: 'synced', mapping: { kind: 'pure-branch-sync', repository, fromHeadSha: v.pull.headSha, toHeadSha: nextHead,
      oldBaseSha: BASE, newBaseSha: MAIN, parents: [v.pull.headSha, MAIN], treeSha: 't', expectedTreeSha: 't', documentationOnly: true,
      mainPathCount: 1, mainPathDigest: createHash('sha256').update(JSON.stringify(['docs/guide.md'])).digest('hex'), overlapCount: 0, syncOnlyEligible: true } };
  h.host.db.branchSyncRows = [row];
  return row;
}

test('a fresh human PE review and signed GitHub-bound documentation observation authorize one delegated grooming merge', async () => {
  const settings = structuredClone(project);
  const gh = v.pullDouble({ authors: { [v.pull.headSha]: 'agent-impl', [nextHead]: 'agent-impl' }, bases: { [nextHead]: MAIN }, project: settings });
  const h = await groomingHarness({ config: { adlcProjects: { [projectId]: settings } }, adlcServices: gh.services });
  assert.equal((await h.groomingHost.capabilities(companyId))['grooming-merge-delegation'].enabled, false);
  const change = { from: {}, to: { syncGrantMaxAgeHours: 12 }, effectiveAt: new Date().toISOString(), justification: 'Shorter review window' };
  const approved = await h.groomingHost.recordSettingsDecision({ companyId, projectId, actor: people.hpe, change, role: 'pe',
    outcome: 'approve', reason: 'Reviewed the stricter deadline', idempotencyKey: 'short-grant-window' });
  const request = groomingRequest({ settings: change.to, settingsChange: { ...change, decisions: { pe: {
    actor: approved.actor.id, roles: approved.actor.roles, ref: approved.id, decidedAt: approved.at,
  } } } });
  const { units: [{ handoff }] } = await toHandoff(h, { mode: 'manual', request });
  const source = await v.verificationStart(h, { handoff });
  await v.verifyToG5(h, source.id);
  await review(h, source.id, people.hpe);
  const row = recordSync(h, source.id);
  assert.equal((await h.groomingHost.capabilities(companyId))['grooming-merge-delegation'].enabled, true);
  const brief = { id: 'prepare-owner-g5', risk: 'An unexpected caller might still use the removed branch', impact: 'Uploads may fail',
    affected: 'Upload clients', safeguards: 'Replay and caller inventory', evidence: 'Current verification manifest', residualRisk: 'Unreported external callers',
    approveEffect: 'Authorize merge of the verified head', declineEffect: 'Keep the current code', recommendation: 'Approve after review',
    rationale: 'Regression check passed', approver: 'Human owner', whyAsked: 'Run is in manual mode', started: false };
  await v.g5(h, source.id, people.cto, 'human', { evidence: [{ kind: 'risk_brief', summary: JSON.stringify(brief) }] });
  const pending = await h.engine.getRun(source.id);
  const escalation = (await h.engine.listDecisions({ runId: source.id })).find(d => d.id === pending.pendingHuman.escalationDecisionId);
  const maxAge = await h.groomingHost.grantMaxAgeHours(companyId, pending, settings);
  assert.equal(maxAge, 12);
  const grant = offerHostedSync(pending, settings, escalation, Date.now(), maxAge);
  assert.ok(grant);
  assert.equal(grant.expiresAt - grant.issuedAt, 12 * 3_600_000);
  assert.equal(offerHostedSync(pending, settings, escalation, grant.expiresAt, maxAge), null);
  const author = structuredClone(pending);
  author.nodeStates['prepare-g5'].attempts.at(-1).output.adlcProductMethods.merge_context.authorAgentId = people.owner.id;
  assert.equal(offerHostedSync(author, settings, escalation), null);
  const candidateRefs = ['prepare-g5', 'verify-head'].flatMap(node => pending.nodeStates[node].artifacts)
    .filter(value => ['merge_pr_head', 'verification_manifest'].includes(value.kind)).map(value => ({ artifactId: value.id, version: value.version }));
  const evidence = [...escalation.evidence, { kind: 'merge_evidence', summary: 'Reviewed the exact head and QA', subjectRefs: candidateRefs },
    { kind: 'paperclip_decision', interactionId: 'native-card', subjectRefs: candidateRefs },
    { kind: 'clean_sync_grant', interactionId: 'native-card', grant }];
  await v.g5(h, source.id, people.owner, 'accept', { evidence });
  const successor = await startSuccessorRun({ engine: h.engine, host: h.host, run: await h.engine.getRun(source.id), project: settings,
    headSha: nextHead, syncId: row.sync_id, kind: 'verification', groomingDelegation: (_, p) => h.groomingHost.delegationAllowed(companyId, p.id) });
  row.successor_run_id = successor;
  row.state = 'completed';
  const run = await h.engine.getRun(successor);
  assert.equal(run.mode, 'assisted');
  assert.deepEqual(run.input.branch_sync.grant, { id: grant.id, sourceRun: source.id });
  await v.verifyToG5(h, successor, { pr: syncedPr, baseSha: MAIN });
  await assert.rejects(v.g5(h, successor, people.cto), /Missing grooming_pe_review_receipt/);
  await assert.rejects(review(h, successor, people.pe2), /fresh human PE review/);
  await review(h, successor, people.hpe);

  const signedSyncs = h.provider.syncs;
  h.provider.syncs = request => signedSyncs(request).map(step => ({ ...step, protectedAfter: ['docs/guide.md'] }));
  await assert.rejects(v.g5(h, successor, people.cto), /protected build, runtime, policy or evidence input/);
  h.provider.syncs = request => signedSyncs(request).map(step => ({ ...step, changes: [{ status: 'modified', path: 'docs/unrelated.md' }] }));
  await assert.rejects(v.g5(h, successor, people.cto), /discovery is incomplete/);
  h.provider.syncs = signedSyncs;
  row.mapping.documentationOnly = false;
  await assert.rejects(v.g5(h, successor, people.cto), /Incomplete clean sync history/);
  row.mapping.documentationOnly = true;
  settings.codebaseGrooming.mergeDelegation = false;
  await assert.rejects(v.g5(h, successor, people.cto), /human owner must approve this exact head/);
  settings.codebaseGrooming.mergeDelegation = true;
  settings.revokedSyncGrants = [grant.id];
  await assert.rejects(v.g5(h, successor, people.cto), /expired, withdrawn or unverified/);
  assert.equal((await guard(h, successor, 'g5', people.owner)).path, 'exact');
  settings.revokedSyncGrants = [];
  h.provider.extraFacts = { externalEvidence: { ...h.provider.facts().externalEvidence, flagChanged: true } };
  await assert.rejects(v.g5(h, successor, people.cto), /flag|renewed protection/i);
  h.provider.extraFacts = {};
  assert.equal((await v.g5(h, successor, people.cto)).decision.outcome, 'accept');
  await v.requestMerge(h, successor);
  const preWrite = (await guard(h, successor, 'merge-write'));
  assert.equal(preWrite.path, 'delegated');
  assert.equal(preWrite.effective, 'low');
  assert.deepEqual(h.provider.calls.filter(call => call.request.purpose === 'protected-inputs').at(-1).request.grant,
    { id: grant.id, approvedHeadSha: v.pull.headSha });

  h.provider.extraFacts = { externalEvidence: { ...h.provider.facts().externalEvidence, flagChanged: true } };
  await assert.rejects(guard(h, successor, 'merge-write'), /flag|renewed protection/i);
  h.provider.extraFacts = {};
  settings.revokedSyncGrants = [grant.id];
  await assert.rejects(guard(h, successor, 'merge-write'), /human owner to approve the exact head at G5/);
  settings.revokedSyncGrants = [];

  const state = await h.store.read();
  state.runs[successor].implementationMerges = [{ syncAuthorization: { grantId: grant.id } }];
  await assert.rejects(h.groomingHost.assertMergeAllowed({ companyId, run: state.runs[successor], state, stage: 'g5', actor: people.cto }), /consumed/);
});

test('ordered grooming requires the next approved member and observed intermediate verification', async () => {
  const gh = v.pullDouble();
  const h = await groomingHarness({ adlcServices: gh.services });
  const findings = [finding('H-01'), finding('H-02')];
  const { units: [{ handoff }] } = await toHandoff(h, { findings, batches: [{ id: 'G-1', kind: 'group', members: findings.map(item => item.id) }],
    pulls: [6, v.pull.pullNumber] });
  const run = await v.verificationStart(h, { handoff });
  await v.verifyToG5(h, run.id);
  await review(h, run.id, people.pe2);
  const { delivery } = handoff;
  h.provider.group = { groupId: delivery.deliveryGroupId, groupRevision: handoff.revision, groupPlanRef: delivery.groupPlanRef,
    groupRisk: handoff.risk.effective, groupRevalidated: true, priorMergeUnknown: false, failures: [], receipts: [],
    stages: delivery.deliveryGroupMembers.map(member => ({ ...member, headSha: member.stage === 2 ? v.pull.headSha : 'f'.repeat(40),
      compatibilityCheck: 'compat:' + member.memberId, rollbackRehearsal: 'rollback:' + member.memberId })) };
  await assert.rejects(v.g5(h, run.id, people.owner), /not the next authorized delivery stage/);
  h.provider.group.receipts = [{ memberId: 'H-01', repository, pullNumber: 6, groupRevision: handoff.revision, status: 'merged',
    mergeSha: '1'.repeat(40), intermediateVerified: true, verificationRef: 'checks:stage-1' }];
  assert.equal((await v.g5(h, run.id, people.owner)).decision.outcome, 'accept');
  await v.requestMerge(h, run.id);
  assert.equal((await guard(h, run.id, 'merge-write')).path, 'exact');
  h.provider.group.failures.push({ memberId: 'H-01', reason: 'Regression in integration' });
  await assert.rejects(guard(h, run.id, 'merge-write'), /Ordered delivery requires recover/);
  h.provider.group.failures = [];
  const risen = await v.verificationStart(h, { handoff, key: 'group-risk-increased' });
  await v.verifyToG5(h, risen.id, { risk: 'high' });
  await assert.rejects(v.g5(h, risen.id, people.owner), /Risk rose to high/);
});
