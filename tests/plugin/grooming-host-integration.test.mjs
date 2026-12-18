import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BASE, MAIN, HEAD, companyId, projectId, repository, people, groomingHarness, providerConfig, evidenceProviderDouble,
  groomingRequest, auditScope, finding, report, digest,
} from '../helpers/grooming-harness.mjs';
import { driver, startGrooming, auditToReviewedReport, toRevalidation, toHandoff, minutesAgo, strip } from '../helpers/grooming-flow.mjs';
import { foldLedger } from '../../../PolyForge-Stacks/shared/adlc/runtime/grooming.mjs';

// Real GraphEngine + adjacent Stacks ADLC adapter + Graph grooming host. External services
// are isolated doubles: no GitHub call, PR merge or production data is touched.

test('an audit-only grooming run reaches a reviewed report on the real engine without delivery writes', async () => {
  const h = await groomingHarness();
  const run = await startGrooming(h, { request: groomingRequest({ auditIntent: 'audit-only' }) });
  const { d } = await auditToReviewedReport(h, run);
  await d.decide('intent-route', people.le, 'report-only');
  assert.equal(await d.finish(), 'audit-reported');
  const finished = await h.engine.getRun(run.id);
  assert.equal(finished.status, 'completed');
  const ledger = await h.services().groomingLedger.read({ projectId });
  assert.equal(ledger.repository, repository);
  assert.ok(ledger.events.length > 0);
  assert.equal(h.provider.calls.length, 0, 'an audit-only run never asks for external evidence');
});

test('revalidation holds every batch without a trusted provider and passes only on a signed fresh observation', async () => {
  const h = await groomingHarness({ providers: [] });
  const caps = await h.groomingHost.capabilities(companyId);
  assert.equal(caps['downstream-grooming-enforcement'].enabled, false);
  assert.match(caps['grooming-remediation'].limits, /grooming-observation evidence provider/);
  const ctx = await toRevalidation(h);
  // The recording actor proposes facts; the host replaces them with its own observation.
  await assert.rejects(ctx.d.decide('revalidate-approval', people.le, 'pass', { revalidations: [{ batchId: 'B-H-01', outcome: 'retain',
    facts: { baselineSha: BASE, currentSha: BASE, decisions: [], externalEvidence: { observedAt: minutesAgo(1), complete: true } } }] }), /must record hold/);
  assert.equal(h.provider.calls.length, 0);

  // A provider configured for the project, but signing with the wrong secret, still holds.
  h.setProviders([providerConfig()]);
  h.provider.tamper = 'attacker-chosen-secret-value-0000';
  await assert.rejects(ctx.d.decide('revalidate-approval', people.le, 'pass'), /must record hold/);
  h.provider.tamper = null;
  // A replayed answer for another run is refused too.
  h.provider.wrongRun = true;
  await assert.rejects(ctx.d.decide('revalidate-approval', people.le, 'pass'), /must record hold/);
  h.provider.wrongRun = false;
  // An observation older than the provider's maximum age holds.
  const clock = h.provider.now;
  h.provider.now = () => minutesAgo(60);
  await assert.rejects(ctx.d.decide('revalidate-approval', people.le, 'pass'), /must record hold/);
  h.provider.now = clock;

  const passed = await ctx.d.decide('revalidate-approval', people.le, 'pass');
  const recorded = passed.decision.grooming.revalidations[0];
  assert.equal(recorded.outcome, 'retain');
  assert.equal(recorded.facts.currentSha, MAIN, 'the head comes from the host, not the provider');
  assert.equal(recorded.facts.evidenceReceipt.providerId, 'flags-and-prs');
  const request = h.provider.calls.at(-1).request;
  assert.deepEqual([request.runId, request.batchId, request.purpose, request.currentSha], [ctx.run.id, 'B-H-01', 'revalidate-approval', MAIN]);
});

test('a flag change observed by the provider reopens the finding instead of handing it off', async () => {
  const h = await groomingHarness();
  const ctx = await toRevalidation(h);
  h.provider.extraFacts = {};
  const facts = h.provider.facts;
  h.provider.facts = request => { const value = facts(request); value.externalEvidence.flagChanged = true; return value; };
  await assert.rejects(ctx.d.decide('revalidate-approval', people.le, 'pass'), /must record reopen/);
  const reopened = await ctx.d.decide('revalidate-approval', people.le, 'reopen');
  assert.equal(reopened.decision.grooming.revalidations[0].outcome, 'reopen-finding');
});

const triageStart = (h, handoff, { actor = people.owner, key = 'triage-1', extra = {} } = {}) => h.engine.startRun({ packId: h.pack.id, packVersion: h.pack.version,
  graphId: 'request-triage', actor, mode: 'manual', idempotencyKey: key,
  input: { source_request: { id: 'TICKET-B-H-01', version: '1' }, grooming_handoff: handoff, paperclipCompanyId: companyId, paperclipIssueId: 'issue-triage', projectId, ...extra } });

test('downstream admission verifies the carried handoff, records one receipt and refuses stale or untrusted copies', async () => {
  const h = await groomingHarness();
  const ctx = await toHandoff(h, { destination: 'request-triage' });
  const handoff = ctx.units[0].handoff;
  const receipts = async () => Object.values(foldLedger(await h.services().groomingLedger.read({ projectId })).handoffs)
    .flatMap(entry => entry.receipts ?? []);
  assert.equal((await receipts()).length, 0);

  // The host binds the start to the issue's project before the adapter runs.
  await assert.rejects(h.groomingHost.assertStart({ companyId, issueProjectId: 'project-other', graphId: 'request-triage',
    input: { grooming_handoff: handoff } }), /origin.projectId must be the project of this issue/);
  // The lead engineer cannot start request-triage, with or without grooming work.
  await assert.rejects(triageStart(h, handoff, { actor: people.le, key: 'triage-le' }), /may accept grooming work for request-triage/);
  // A modified copy of the handoff is refused.
  await assert.rejects(triageStart(h, { ...handoff, delivery: { ...handoff.delivery, scope: 'wider' } }, { key: 'triage-wide' }), /exact handoff|did not record/);

  // Without trusted evidence the admission cannot revalidate and stays blocked.
  h.setProviders([]);
  await assert.rejects(triageStart(h, handoff, { key: 'triage-no-evidence' }), /downstream-grooming-enforcement is not active on this host/);
  h.setProviders([providerConfig()]);
  const calls = h.provider.calls.length;
  const run = await triageStart(h, handoff);
  assert.equal(h.provider.calls.at(-1).request.purpose, 'downstream-admission');
  assert.ok(h.provider.calls.length > calls);
  assert.equal((await receipts()).length, 1);
  // A retried start with the same key returns the same run and records no second receipt.
  const again = await triageStart(h, handoff);
  assert.equal(again.id, run.id);
  assert.equal((await receipts()).length, 1);
});

// ---- Exact-head PE review and the G5 / merge-write guard ------------------------------------

const prHead = { repository, pullNumber: 7, headSha: HEAD, version: HEAD };
const verificationStart = (h, handoff, { key = 'verify-1', extra = {} } = {}) => h.engine.startRun({ packId: h.pack.id, packVersion: h.pack.version,
  graphId: 'verification', actor: people.owner, mode: 'manual', idempotencyKey: key,
  input: { grooming_handoff: handoff, pr_head: prHead, contract_pins: ['product', 'technical'].map(section => ({ contractId: 'C-' + section, section, commit: BASE })),
    verification_scope: { expectedScenarios: ['BDD-1'], dimensions: [] }, paperclipCompanyId: companyId, paperclipIssueId: 'issue-verify', projectId, ...extra } });

/**
 * The Verification graph's own prepare-g5 node rates the head; driving every Verification
 * node is covered by Stacks. Here the stored run gets a completed prepare-g5 merge_context
 * (and optionally a G5 decision) so the Graph guard runs against a real stored run.
 */
async function seedVerification(h, runId, { risk = 'low', author = 'agent-impl', g5Actor = null, submitter = people.owner } = {}) {
  const state = await h.store.read();
  const run = state.runs[runId];
  const ref = { kind: 'merge_context', id: 'merge-context', version: 'v-' + risk + '-' + author };
  const output = { adlcProductMethods: { merge_context: { id: ref.id, version: ref.version, riskLevel: risk, authorAgentId: author } } };
  run.nodeStates['prepare-g5'] = { ...run.nodeStates['prepare-g5'], status: 'completed', artifacts: [ref], output,
    attempts: [{ actor: submitter, artifacts: [ref], output }] };
  if (g5Actor) {
    const decision = { id: 'g5-' + runId + '-' + g5Actor.id, runId, nodeId: 'g5', outcome: 'accept', status: 'decided', actor: g5Actor, at: new Date().toISOString() };
    state.decisions.push(decision);
    run.nodeStates.g5 = { ...run.nodeStates.g5, status: 'completed', attempts: [{ actor: g5Actor, decisionId: decision.id }] };
  }
  state.revision += 1;
  await h.store.write(state, state.revision - 1);
}

async function guard(h, runId, stage, actor = null) {
  const state = await h.store.read();
  return h.groomingHost.assertMergeAllowed({ companyId, run: state.runs[runId], state, stage, actor });
}
const review = (h, runId, actor, outcome = 'approve', key = 'pe-' + actor.id + '-' + outcome) =>
  h.groomingHost.recordPeReview({ companyId, actor, runId, outcome, evidenceRef: 'review://' + key, reason: 'Reviewed the exact head', idempotencyKey: key });

test('G5 and merge-write need a Core-recorded PE review of the exact head and use the exact path only', async () => {
  const h = await groomingHarness();
  const ctx = await toHandoff(h);
  const handoff = ctx.units[0].handoff;
  const run = await verificationStart(h, handoff);
  // Starting the run bound the PR to this grooming delivery in the project ledger.
  assert.equal((await h.services().groomingPrBindings(prHead)).length, 1);
  await seedVerification(h, run.id);

  await assert.rejects(guard(h, run.id, 'g5', people.owner), /Missing grooming_pe_review_receipt/);
  // Only an authenticated PE may record the review; the run, not the caller, names the head.
  await assert.rejects(review(h, run.id, people.le), /Only an authenticated PE/);
  await assert.rejects(review(h, run.id, people.pe2, 'maybe'), /approve or revoke/);
  await assert.rejects(review(h, run.id, people.pe2, 'revoke'), /No PE review of this head to revoke/);
  await review(h, run.id, people.pe2);
  const receipt = await h.groomingHost.resolvePeReceipt(companyId, { handoff, ...prHead });
  assert.equal(receipt.kind, 'grooming_pe_review_receipt');
  assert.equal(receipt.headSha, HEAD);
  assert.equal(receipt.reviewer.id, people.pe2.id);
  // The receipt binds one head only.
  assert.equal(await h.groomingHost.resolvePeReceipt(companyId, { handoff, ...prHead, headSha: 'e'.repeat(40) }), undefined);

  const decision = await guard(h, run.id, 'g5', people.pe);
  assert.equal(decision.path, 'exact');
  assert.equal(decision.effective, 'low');
  // Each guard call repeats the trusted observation with purpose merge.
  assert.equal(h.provider.calls.at(-1).request.purpose, 'merge');

  // A tampered observation blocks G5 again, even with the receipt in place.
  h.provider.tamper = 'attacker-chosen-secret-value-0000';
  await assert.rejects(guard(h, run.id, 'g5', people.owner), /cannot merge/);
  h.provider.tamper = null;
  // Without trusted evidence the guard is closed.
  h.setProviders([]);
  await assert.rejects(guard(h, run.id, 'g5', people.owner), /Configure a grooming-observation evidence provider/);
  h.setProviders([providerConfig()]);

  // Revoking the review removes the receipt and blocks the merge write.
  await review(h, run.id, people.pe2, 'revoke');
  assert.equal(await h.groomingHost.resolvePeReceipt(companyId, { handoff, ...prHead }), undefined);
  await assert.rejects(guard(h, run.id, 'merge-write'), /Missing grooming_pe_review_receipt/);
});

test('the author of the implementation cannot be the PE reviewer of its head', async () => {
  const h = await groomingHarness();
  const ctx = await toHandoff(h);
  const run = await verificationStart(h, ctx.units[0].handoff);
  await seedVerification(h, run.id, { author: people.pe2.id });
  await review(h, run.id, people.pe2);
  await assert.rejects(guard(h, run.id, 'g5', people.owner), /cannot merge/);
  // The host refuses a reviewer who submitted work on the downstream run.
  const other = await verificationStart(h, ctx.units[0].handoff, { key: 'verify-author' });
  await seedVerification(h, other.id, { submitter: people.pe });
  await assert.rejects(review(h, other.id, people.pe), /An author of this grooming work cannot review it/);
});

test('high-risk grooming work and a carried sync grant need the human owner at G5 and at the merge write', async () => {
  const h = await groomingHarness();
  const ctx = await toHandoff(h);
  const handoff = ctx.units[0].handoff;
  // Verification rated the head higher than the approved batch risk: back to remediation approval.
  const risen = await verificationStart(h, handoff, { key: 'verify-high' });
  await seedVerification(h, risen.id, { risk: 'high' });
  await review(h, risen.id, people.pe2);
  await assert.rejects(guard(h, risen.id, 'g5', people.owner), /Risk rose to high/);

  // A carried branch-sync grant is withheld: only the exact path results, and only the human
  // owner may approve this head.
  const grant = { id: 'grant-1', sourceRun: 'run-earlier' };
  const synced = await verificationStart(h, handoff, { key: 'verify-grant', extra: { branch_sync: { grant } } });
  await seedVerification(h, synced.id);
  await review(h, synced.id, people.pe2, 'approve', 'pe-grant');
  await assert.rejects(guard(h, synced.id, 'g5', people.pe), /human owner must approve this exact head/);
  assert.equal((await guard(h, synced.id, 'g5', people.owner)).path, 'exact');
  // The merge write re-checks who approved G5.
  await assert.rejects(guard(h, synced.id, 'merge-write'), /human owner to approve the exact head at G5/);
  await seedVerification(h, synced.id, { g5Actor: people.pe });
  await assert.rejects(guard(h, synced.id, 'merge-write'), /human owner to approve the exact head at G5/);
  await seedVerification(h, synced.id, { g5Actor: people.owner });
  assert.equal((await guard(h, synced.id, 'merge-write')).path, 'exact');
});

test('a carried handoff that no longer validates blocks both G5 and the merge write', async () => {
  const h = await groomingHarness();
  const ctx = await toHandoff(h);
  const run = await verificationStart(h, ctx.units[0].handoff);
  await seedVerification(h, run.id);
  await review(h, run.id, people.pe2);
  const state = await h.store.read();
  const forged = structuredClone(state.runs[run.id]);
  forged.input.grooming_handoff = { ...forged.input.grooming_handoff, kind: 'other' };
  await assert.rejects(h.groomingHost.assertMergeAllowed({ companyId, run: forged, state, stage: 'merge-write' }), /no authenticated grooming_handoff/);
  const moved = structuredClone(state.runs[run.id]);
  await assert.rejects(h.groomingHost.assertMergeAllowed({ companyId, run: moved, state, stage: 'merge-write', pr: { ...prHead, headSha: 'e'.repeat(40) } }),
    /differs from the approved verification run/);
});

// ---- Architecture follow-up offers: persistent retry ------------------------------------------

/** A completed architecture-improvement run, stored as Core stores it after its end node. */
async function finishRun(h, runId, status) {
  const state = await h.store.read();
  state.runs[runId].status = status;
  state.revision += 1;
  await h.store.write(state, state.revision - 1);
}

async function seedArchitectureRun(h) {
  const state = await h.store.read();
  const template = Object.values(state.runs)[0];
  const graph = h.pack.graphs.find(g => g.id === 'architecture-improvement');
  const id = 'arch-run-1';
  const at = new Date(Date.now() - 3_600_000).toISOString();
  state.runs[id] = { ...structuredClone(template), id, graph, status: 'completed', completedAt: at, updatedAt: at, startedBy: people.owner,
    input: { paperclipCompanyId: companyId, paperclipIssueId: 'issue-architecture', projectId },
    nodeStates: { 'architecture-work-authorized': { status: 'completed', attempts: [] }, 'authorize-tech-debt': { status: 'completed', attempts: [{ decisionId: 'decision-arch' }] } } };
  state.revision += 1;
  await h.store.write(state, state.revision - 1);
  return id;
}

test('an interrupted offer start stays claimed, is reminded once and resumes for its operator only', async () => {
  const h = await groomingHarness();
  const earlier = await startGrooming(h, { request: groomingRequest({ auditIntent: 'audit-only' }) });
  const archId = await seedArchitectureRun(h);
  const offer = await h.groomingHost.recordCompletion(companyId, archId);
  assert.ok(offer?.offerId, 'the completed architecture run records one offer');
  assert.equal((await h.groomingHost.recordCompletion(companyId, archId)).offerId, offer.offerId, 'repeating the completion is idempotent');
  assert.equal((await h.groomingHost.listOffers(companyId, projectId)).length, 1);

  const answer = { choice: 'start-full', answerId: 'answer-1', baselineSha: BASE };
  // An active review of the same project is offered for continuation instead of a second audit.
  const busy = await h.groomingHost.answerOffer({ companyId, actor: people.owner, hostActor: people.owner, projectId, offerId: offer.offerId,
    answer: { ...answer, answerId: 'answer-0' } });
  assert.equal(busy.status, 'active-review-exists');
  assert.deepEqual(busy.matching.map(m => m.runId), [earlier.id]);
  await finishRun(h, earlier.id, 'cancelled');
  await assert.rejects(h.groomingHost.answerOffer({ companyId, actor: people.pe, hostActor: people.owner, projectId, offerId: offer.offerId, answer }),
    /Only the human operator/);
  // The run start fails after the claim: the offer stays `starting`, no run is linked.
  h.control.failStart = 'Paperclip issue service unavailable';
  await assert.rejects(h.groomingHost.answerOffer({ companyId, actor: people.owner, hostActor: people.owner, projectId, offerId: offer.offerId, answer }),
    /issue service unavailable/);
  const view = await h.groomingHost.ledgerView(companyId, projectId);
  assert.equal(view.offers[offer.offerId].status, 'starting');
  const due = view.due.filter(item => item.kind === 'architecture-offer-start');
  assert.deepEqual(due.map(item => [item.owner, item.answerId]), [[people.owner.id, 'answer-1']]);

  // The reminder goes once to the architecture issue and names the operator who can resume.
  await h.groomingHost.remindDue(companyId);
  await h.groomingHost.remindDue(companyId);
  const notes = h.host.comments.filter(c => c.body.includes('was interrupted'));
  assert.equal(notes.length, 1);
  assert.equal(notes[0].issueId, 'issue-architecture');
  assert.match(notes[0].body, /Resume audit start/);

  // Another operator cannot take over the claimed start.
  await assert.rejects(h.groomingHost.answerOffer({ companyId, actor: people.owner2, hostActor: people.owner2, projectId, offerId: offer.offerId, answer }),
    /Only the operator who claimed the offer/);
  // The same operator retrying the same answer starts exactly one audit-only run.
  const resumed = await h.groomingHost.answerOffer({ companyId, actor: people.owner, hostActor: people.owner, projectId, offerId: offer.offerId, answer });
  assert.equal(resumed.status, 'started');
  const run = await h.engine.getRun(resumed.runId);
  assert.equal(run.input.grooming_request.auditIntent, 'audit-only');
  assert.equal(run.input.grooming_request.source.offerId, offer.offerId);
  assert.equal(new Set(h.starts.map(s => s.idempotencyKey)).size, 1, 'every retry reuses the Core idempotency key');
  const after = await h.groomingHost.ledgerView(companyId, projectId);
  assert.equal(after.offers[offer.offerId].status, 'started');
  assert.equal(after.due.filter(item => item.kind === 'architecture-offer-start').length, 0);
  // A start request that did not come from answering the offer is refused.
  await assert.rejects(h.groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'codebase-grooming', input: run.input }),
    /only by answering the offer/);
});

// ---- Maintenance admission ----------------------------------------------------------------------

const maintenanceStart = (h, handoff, { actor = people.pe, key = 'maintenance-1' } = {}) => h.engine.startRun({ packId: h.pack.id, packVersion: h.pack.version,
  graphId: 'maintenance-change', actor, mode: 'manual', idempotencyKey: key,
  input: { grooming_handoff: handoff, paperclipCompanyId: companyId, paperclipIssueId: 'issue-maintenance', projectId } });

test('maintenance admission stays blocked until the operator opts in and trusted evidence is configured', async () => {
  const optIn = { codebaseGrooming: { maintenanceAdmission: true } };
  const closed = await groomingHarness();
  const caps = await closed.groomingHost.capabilities(companyId);
  assert.equal(caps['maintenance-admission'].enabled, false);
  assert.match(caps['maintenance-admission'].reason, /has not enabled codebaseGrooming.maintenanceAdmission/);
  assert.equal(caps['grooming-merge-delegation'].enabled, false);
  const ctx = await toHandoff(closed, { destination: 'maintenance-change' });
  const handoff = ctx.units[0].handoff;
  await assert.rejects(closed.groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'maintenance-change', input: { grooming_handoff: handoff } }),
    /has not enabled codebaseGrooming.maintenanceAdmission/);
  // A verification start that carries a maintenance receipt is refused for the same reason.
  await assert.rejects(closed.groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'verification',
    input: { grooming_handoff: handoff, maintenance_admission_receipt: { receiptId: 'r-1' } } }), /maintenanceAdmission/);

  const noEvidence = await groomingHarness({ providers: [], config: optIn });
  const without = await noEvidence.groomingHost.capabilities(companyId);
  assert.equal(without['maintenance-admission'].enabled, false);
  assert.match(without['maintenance-admission'].reason, /needs downstream grooming enforcement/);

  const open = await groomingHarness({ config: optIn });
  assert.equal((await open.groomingHost.capabilities(companyId))['maintenance-admission'].enabled, true);
  const admitted = await toHandoff(open, { destination: 'maintenance-change' });
  const carried = admitted.units[0].handoff;
  await open.groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'maintenance-change', input: { grooming_handoff: carried } });
  // Core runs maintenance-change only when the worker advertises the capability, which it
  // does only while the host enables it.
  await assert.rejects(maintenanceStart(open, carried, { key: 'maintenance-core' }), /requires capability maintenance-admission/);
  open.setCapability('maintenance-admission', '0.1.0');
  await assert.rejects(maintenanceStart(open, carried, { actor: people.le, key: 'maintenance-le' }), /PE or the human owner/);
  const run = await maintenanceStart(open, carried);
  assert.equal(run.graph.id, 'maintenance-change');
  assert.equal(open.provider.calls.at(-1).request.purpose, 'downstream-admission');
});

// ---- Roles and visibility -----------------------------------------------------------------------

import { withholdGroomingSelfReview } from '../../src/plugin/grooming-visibility.mjs';

test('the LE self-review stays withheld until the PE first assessment, and ledger writes need grooming roles', async () => {
  const h = await groomingHarness();
  const run = await startGrooming(h, { request: groomingRequest({ auditIntent: 'audit-only' }) });
  const d = driver(h, run.id);
  const request = run.input.grooming_request;
  const findings = [finding('H-01')];
  await d.decide('entry-route', people.le, 'audit');
  await d.submit('inventory', people.le, { audit_scope: auditScope(request) });
  await d.submit('inspect', people.le, { check_manifest: { checks: [{ id: 'chk-defects', status: 'run', evidenceRefs: ['log:defects'] }] },
    grooming_candidates: { candidates: findings.map(f => ({ id: f.id, category: 'defect', status: 'lead' })) } });
  await d.submit('confirm', people.le, { grooming_confirmation: { findings: findings.map(strip), protected: [], observing: [], unresolved: [], disproved: [] } });
  const published = d.prepare('grooming_report', report(findings));
  await d.submit('publish-report', people.le, { grooming_report: report(findings), le_self_review: { reportDigest: digest(published), notes: ['Private reasoning'] } });

  const masked = withholdGroomingSelfReview(await h.engine.getRun(run.id));
  const shown = masked.nodeStates['publish-report'].attempts.at(-1).output.adlcProductMethods.le_self_review;
  assert.equal(shown.withheld, true);
  assert.equal(JSON.stringify(masked).includes('Private reasoning'), false, 'the self-review text never reaches the PE before first-assessment');
  assert.equal(JSON.stringify(masked.nodeStates['publish-report'].attempts.at(-1).output.adlcProductMethods.grooming_report).includes('H-01'), true);

  const first = { reportDigest: digest(published), assessments: published.findings.map(f => ({ findingId: f.id, result: 'traced' })), selfReviewRead: false, coverage: 'complete' };
  await assert.rejects(d.submit('first-assessment', people.le, { pe_first_assessment: first }));
  await d.submit('first-assessment', people.pe, { pe_first_assessment: first });
  const visible = withholdGroomingSelfReview(await h.engine.getRun(run.id));
  assert.equal(JSON.stringify(visible).includes('Private reasoning'), true);

  // Ledger observations: only the LE, PE or human owner, and never workflow-owned records.
  const { revision } = await h.services().groomingLedger.read({ projectId });
  const at = new Date().toISOString();
  await assert.rejects(h.groomingHost.recordEvents({ companyId, actor: people.member, projectId, expectedRevision: revision,
    events: [{ type: 'observation', eventId: 'o-1', at }] }), /Only the LE, PE or human owner/);
  await assert.rejects(h.groomingHost.recordEvents({ companyId, actor: people.le, projectId, expectedRevision: revision,
    events: [{ type: 'architecture-offer', eventId: 'forged-offer', at, offer: {} }] }), /written only by their workflow transition/);
  await assert.rejects(h.groomingHost.recordEvents({ companyId, actor: people.le, projectId, expectedRevision: revision,
    events: [{ type: 'exemption', exemptionId: 'x-1', eventId: 'x-1', at, record: {} }] }), /A named exemption requires PE review/);
});

test('manual-origin grooming work needs a fresh human PE review of the downstream head', async () => {
  const h = await groomingHarness();
  const ctx = await toHandoff(h, { mode: 'manual' });
  const handoff = ctx.units[0].handoff;
  assert.equal(handoff.origin.humanPeReviewRequired, true);
  const run = await verificationStart(h, handoff);
  await seedVerification(h, run.id);
  await assert.rejects(review(h, run.id, people.pe2), /fresh human PE review/);
  await review(h, run.id, people.hpe);
  assert.equal((await h.groomingHost.resolvePeReceipt(companyId, { handoff, ...prHead })).reviewer.kind, 'human');
  assert.equal((await guard(h, run.id, 'g5', people.owner)).path, 'exact');
});
