import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OBSERVATION_PURPOSES } from '../../src/plugin/grooming-closure-observation.mjs';
import { companyId, projectId, people, groomingHarness } from '../helpers/grooming-harness.mjs';
import { attestingProvider } from '../helpers/grooming-closure.mjs';
import { toHandoff } from '../helpers/grooming-flow.mjs';
import * as v from '../helpers/grooming-delivery.mjs';

// Delivery and closure on the real Graph engine, the adjacent Stacks ADLC Pack and the Graph
// grooming host. The evidence provider is an isolated double that signs the new observation
// purposes; every Core record (handoff, G5, merge request, PE review) comes from the engine.

const minutes = n => new Date(Date.now() + n * 60_000).toISOString();
const MERGE = '9'.repeat(40);

const rev = async h => (await h.services().groomingLedger.read({ projectId })).revision;
const record = async (h, actor, events, extra = {}) => h.groomingHost.recordEvents({ companyId, actor, projectId, events, expectedRevision: await rev(h), ...extra });
const ledger = async h => h.services().groomingLedger.read({ projectId });
const review = (h, runId, actor) => h.groomingHost.recordPeReview({ companyId, actor, runId, outcome: 'approve', evidenceRef: 'review://exact-head',
  reason: 'Checked the change', idempotencyKey: 'review:' + runId });

test('contracted maintenance delivery rebuilds the receipt from its admitted candidate and routed verification', async () => {
  const gh = v.pullDouble();
  const h = await groomingHarness({ config: { codebaseGrooming: { maintenanceAdmission: true } },
    adlcServices: gh.services, provider: attestingProvider() });
  h.setCapability('maintenance-admission', '0.1.0');
  const { units: [{ handoff }] } = await toHandoff(h, { destination: 'maintenance-change' });
  const m = await v.maintenanceToCandidate(h, handoff);
  const receipt = v.admissionReceipt(m.run.id, { ...m, handoff });
  const run = await v.verificationStart(h, { handoff, receipt });
  await v.verifyToG5(h, run.id);
  await review(h, run.id, people.pe2);
  await v.routeMaintenance(h, m.run.id, run.id);
  await v.g5(h, run.id, people.owner);
  await v.requestMerge(h, run.id);
  await v.completeMergeRequest(h, run.id);
  const inspected = await h.groomingHost.inspectDelivery({ companyId, projectId, runId: run.id });
  assert.equal(inspected.route, 'maintenance-contracted', inspected.delivery_unavailable);
  assert.equal(inspected.subject.admissionReceiptId, receipt.receiptId);
  await delivered(h, run.id);
  assert.equal((await ledger(h)).events.at(-1).type, 'delivery');
});

/** A verification run through exact G5 and request-merge for one confirmed finding. */
async function readyToMerge(h, gh, { destination = 'verification' } = {}) {
  const { units: [{ handoff }] } = await toHandoff(h, { destination });
  const run = await v.verificationStart(h, { handoff });
  await v.verifyToG5(h, run.id);
  await review(h, run.id, people.pe2);
  await v.g5(h, run.id, people.owner);
  await v.requestMerge(h, run.id);
  await v.completeMergeRequest(h, run.id);
  return { handoff, run };
}

const answerMerge = (h, { mergedHead = v.pull.headSha, commit = MERGE } = {}) => {
  h.provider.answers[OBSERVATION_PURPOSES.deliveryMerge] = request => ({ merged: true, mergedHeadSha: mergedHead, mergeCommitSha: commit,
    mergedAt: new Date().toISOString(), observedAt: new Date().toISOString(), evidenceRef: 'github:pull/' + request.subject.pullNumber });
};
const answerPostMerge = (h, overrides = {}) => {
  h.provider.answers[OBSERVATION_PURPOSES.closureObservation] = () => ({ onMain: true, reverted: false, regression: { ref: 'ci://regression/1', result: 'pass' },
    observationWindow: { status: 'not-required', evidenceRef: 'window://none' }, observedAt: new Date().toISOString(), ...overrides });
};
const closureClaims = (at, overrides = {}) => ({ originalCheck: 'pass', originalCheckRef: 'ci://original/1', regressions: 'pass', regressionsRef: 'ci://regression/1',
  compatibility: 'pass', compatibilityRef: 'ci://compat/1', workaroundStillPrimary: false, observationWindowElapsed: true,
  observationWindow: { status: 'not-required', evidenceRef: 'window://none' }, reviewedAt: at, ...overrides });

async function delivered(h, runId, at = new Date().toISOString()) {
  answerMerge(h);
  return record(h, people.le, [{ type: 'delivery', findingId: 'H-01', runId, at }]);
}

test('a caller cannot write fixed, delivered, closed or active states', async () => {
  const gh = v.pullDouble();
  const h = await groomingHarness({ adlcServices: gh.services, provider: attestingProvider() });
  const { run } = await readyToMerge(h, gh);
  const at = new Date().toISOString();
  const closure = { kind: 'grooming-finding-closure', version: 1 };
  await assert.rejects(record(h, people.pe, [{ type: 'finding-status', findingId: 'H-01', status: 'fixed', reason: 'done', at }]), /recognized hold or reopening status/);
  await assert.rejects(record(h, people.pe, [{ type: 'finding-status', findingId: 'H-01', status: 'verified', reason: 'done', at }]), /recognized hold or reopening status/);
  await assert.rejects(record(h, people.pe, [{ type: 'finding-status', findingId: 'H-01', status: 'closed', closure, at }]), /no recorded delivery receipt/);
  await assert.rejects(record(h, people.le, [{ type: 'delivery', findingId: 'H-01', runId: run.id, at, record: { kind: 'grooming-delivery-merge-receipt', merged: true } }]), /observed, never supplied/);
  await assert.rejects(record(h, people.le, [{ type: 'delivery', findingId: 'H-01', at, status: 'delivered' }]), /Name the finding and the verification run/);
  await assert.rejects(record(h, people.le, [{ type: 'closure', findingId: 'H-01', at }]), /only by their workflow transition/);
  await assert.rejects(record(h, people.le, [{ type: 'prevention-status', ruleId: 'r1', status: 'active', record: { status: 'active' }, at }]), /bare prevention status/);
  await assert.rejects(record(h, people.le, [{ type: 'prevention-status', ruleId: 'r1', transition: 'accept', evidence: {}, at }]), /cannot follow a rule with no verified lifecycle/);
  assert.equal((await ledger(h)).events.filter(e => ['delivery', 'prevention-status'].includes(e.type) || e.status === 'closed').length, 0);
});

test('delivery is observed: a merge, the exact head and the accepted handoff, with a replayable receipt', async () => {
  const gh = v.pullDouble();
  const provider = attestingProvider();
  const h = await groomingHarness({ adlcServices: gh.services, provider });
  const { handoff, run } = await readyToMerge(h, gh);
  const inspected = await h.groomingHost.inspectDelivery({ companyId, projectId, runId: run.id });
  assert.equal(inspected.route, 'verification');
  assert.deepEqual(inspected.findingIds, ['H-01']);
  assert.equal(inspected.subject.handoffId, handoff.id);

  // Without the provider's answer the finding stays open with an explicit hold.
  await assert.rejects(record(h, people.le, [{ type: 'delivery', findingId: 'H-01', runId: run.id, at: new Date().toISOString() }]), /merge of org\/shop#7 is unobserved/);
  // The provider must report the exact verified head.
  answerMerge(h, { mergedHead: 'e'.repeat(40) });
  await assert.rejects(record(h, people.le, [{ type: 'delivery', findingId: 'H-01', runId: run.id, at: new Date().toISOString() }]), /not the verified head/);
  provider.wrongSubject = true;
  answerMerge(h);
  await assert.rejects(record(h, people.le, [{ type: 'delivery', findingId: 'H-01', runId: run.id, at: new Date().toISOString() }]), /bound to another purpose, repository, run or subject/);
  provider.wrongSubject = false;
  provider.tamper = 'another-secret-0123456789';
  await assert.rejects(record(h, people.le, [{ type: 'delivery', findingId: 'H-01', runId: run.id, at: new Date().toISOString() }]), /signature does not verify/);
  provider.tamper = null;
  await assert.rejects(record(h, people.le, [{ type: 'delivery', findingId: 'H-02', runId: run.id, at: new Date().toISOString() }]), /applies only to a finding approved/);

  const at = new Date().toISOString();
  const dry = await record(h, people.le, [{ type: 'delivery', findingId: 'H-01', runId: run.id, at }], { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal((await ledger(h)).events.some(e => e.type === 'delivery'), false);
  const first = await record(h, people.le, [{ type: 'delivery', findingId: 'H-01', runId: run.id, at }]);
  assert.equal(first.appended.length, 1);
  const stored = (await ledger(h)).events.find(e => e.type === 'delivery');
  assert.equal(stored.record.mergeCommitSha, MERGE);
  assert.equal(stored.record.headSha, v.pull.headSha);
  assert.equal(stored.record.observation.providerId, 'flags-and-prs');
  assert.equal(stored.record.signature, undefined);
  // An idempotent retry, even by another recorder at a later time, changes nothing.
  const again = await record(h, people.pe, [{ type: 'delivery', findingId: 'H-01', runId: run.id, at: new Date().toISOString() }]);
  assert.deepEqual(again.appended, []);
  assert.equal((await ledger(h)).events.filter(e => e.type === 'delivery').length, 1);
});

test('only an independent authenticated PE closes a delivered finding, on provider-observed post-merge facts', async () => {
  const gh = v.pullDouble();
  const provider = attestingProvider();
  const h = await groomingHarness({ adlcServices: gh.services, provider });
  const { run } = await readyToMerge(h, gh);
  await delivered(h, run.id);
  const close = (actor, overrides = {}, at = new Date().toISOString()) => record(h, actor, [{ type: 'finding-status', findingId: 'H-01', status: 'closed', at,
    closure: closureClaims(at, overrides) }]);

  // Post-merge facts are unobserved, so closure holds.
  await assert.rejects(close(people.pe), /post-merge state of H-01 is unobserved/);
  answerPostMerge(h);
  // A recording LE, an author of the work and a spoofed verifier cannot close.
  await assert.rejects(close(people.le), /authenticated PE/);
  await assert.rejects(close(v.crew.pe), /cannot be an author/);
  // The PE's checks must agree with the observation.
  await assert.rejects(close(people.pe, { regressionsRef: 'ci://regression/other' }), /did not observe the delivered revision on main/);
  await assert.rejects(close(people.pe, { observationWindow: { status: 'elapsed', startedAt: minutes(-5), endedAt: minutes(-1), evidenceRef: 'window://1' } }), /observation window must be the one the provider observed/);
  await assert.rejects(close(people.pe, { compatibility: 'unknown' }), /(compatibility|recheck)/);
  await assert.rejects(close(people.pe, { compatibilityRef: 'ci://original/1' }), /distinct evidence/);
  await assert.rejects(close(people.pe, { workaroundStillPrimary: true }), /workaround still serving|Closure must identify the delivered revision/);
  provider.answers[OBSERVATION_PURPOSES.closureObservation] = () => ({ onMain: true, reverted: true, regression: { ref: 'ci://regression/1', result: 'pass' },
    observationWindow: { status: 'not-required', evidenceRef: 'window://none' }, observedAt: new Date().toISOString() });
  await assert.rejects(close(people.pe), /did not observe the delivered revision on main/);
  answerPostMerge(h);

  const at = new Date().toISOString();
  const result = await close(people.pe, {}, at);
  assert.equal(result.appended.length, 1);
  const closed = (await ledger(h)).events.find(e => e.status === 'closed');
  assert.equal(closed.closure.verifiedBy.id, people.pe.id);
  assert.equal(closed.closure.deliveredRevision, MERGE);
  assert.equal(closed.closure.signature, undefined);
  assert.match(closed.closure.postMergeObservation.digest, /^sha256:/);
  assert.equal(closed.recordedBy.id, people.pe.id);
  // Replay is a no-op, by the same PE and after the finding closed.
  assert.deepEqual((await close(people.pe, {}, at)).appended, []);
  assert.equal((await h.groomingHost.ledgerView(companyId, projectId)).findings['H-01'].status, 'closed');

  // Reopen after a failed rollout: the old receipt cannot close it again.
  await assert.rejects(record(h, people.le, [{ type: 'finding-status', findingId: 'H-01', status: 'reopened', reason: 'Rollout failed', at: new Date().toISOString() }]), /Only a PE or the human owner reopens/);
  await record(h, people.pe, [{ type: 'finding-status', findingId: 'H-01', status: 'reopened', reason: 'Rollout failed', at: new Date().toISOString() }]);
  assert.equal((await h.groomingHost.ledgerView(companyId, projectId)).findings['H-01'].status, 'reopened');
  await assert.rejects(close(people.pe2), /no recorded delivery receipt since it was last reopened/);
});

test('work handed to a destination Graph cannot follow stays on hold', async () => {
  const gh = v.pullDouble();
  const h = await groomingHarness({ adlcServices: gh.services, provider: attestingProvider() });
  const { units: [{ handoff }] } = await toHandoff(h, { destination: 'implementation' });
  assert.equal(handoff.delivery.destination, 'implementation');
  await assert.rejects(record(h, people.pe, [{ type: 'finding-status', findingId: 'H-01', status: 'closed', at: new Date().toISOString(),
    closure: closureClaims(new Date().toISOString()) }]), /no provable delivery chain on Graph/);
  const held = await record(h, people.pe, [{ type: 'finding-status', findingId: 'H-01', status: 'deferred', reason: 'Waiting for a verification handoff', at: new Date().toISOString() }]);
  assert.equal(held.appended.length, 1);
});
