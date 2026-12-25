// Standalone maintenance on Graph (docs/grooming-standalone.md): a private, behavior-preserving cleanup in a project with no
// product or technical contracts reaches verification@0.1.12 with empty pins only on the host's own live observations.
// Real GraphEngine, the adjacent Stacks ADLC Pack and the Graph grooming host; the provider, the contract layout and the pull request
// are isolated doubles. Nothing is seeded into a run.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAIN, companyId, projectId, people, digest, activatableCapabilities } from '../helpers/grooming-harness.mjs';
import { toHandoff } from '../helpers/grooming-flow.mjs';
import * as v from '../helpers/grooming-delivery.mjs';
import { pullPins, standalonePullPins } from '../../src/plugin/adlc-implementation.mjs';
import { standaloneHarness, standaloneActivation, standaloneConfig, previewInventory, standaloneCapability,
  standaloneMaintenanceAdmission } from '../helpers/grooming-standalone.mjs';

import { hasStandaloneMaintenanceAdmission } from '../../src/core/standalone-maintenance.mjs';

const applicability = { kind: 'standalone-maintenance', version: 1, productContracts: 'none', technicalContracts: 'none',
  visibility: 'private', behaviorChange: 'none', rationale: 'Unused private format helper' };

async function guard(h, runId, stage, actor) {
  const state = await h.store.read();
  return h.groomingHost.assertMergeAllowed({ companyId, run: state.runs[runId], state, stage, actor });
}
const review = (h, runId, actor, outcome = 'approve') => h.groomingHost.recordPeReview({
  companyId, actor, runId, outcome, evidenceRef: 'review://exact-head', reason: 'Checked the change', idempotencyKey: outcome + ':' + runId });

/** A standalone harness and a delivered maintenance handoff. */
async function setup(options = {}) {
  const gh = v.pullDouble();
  const h = await standaloneHarness({ adlcServices: gh.services, ...options });
  const { units: [{ handoff }] } = await toHandoff(h, { destination: 'maintenance-change' });
  return { h, gh, handoff };
}

/** Prepare, show the PE the host's baseline inventory, admit with its digest and implement; stops before verification. */
async function toCandidate(h, handoff, { key = 'standalone-1', contract = v.maintenanceContract(handoff, { applicability }), pr = v.pull, admitter = people.pe2,
  admit = true } = {}) {
  const run = await v.maintenanceStart(h, handoff, { key });
  await v.work(h, run.id, 'prepare-maintenance', people.le, { maintenance_contract: contract }, { inputKey: 'grooming_handoff' });
  const { inventory, applicabilityDigest } = await h.groomingHost.maintenanceEvidence({
    companyId, projectId, runId: run.id, actor: admitter, operation: 'grooming-maintenance-inventory',
  });
  assert.equal(applicabilityDigest, digest(inventory));
  if (!admit) return { run, contract, inventory };
  await v.decide(h, run.id, 'admit-maintenance', admitter, 'admit', { grooming: { contractDigest: digest(contract),
    standalone: { kind: 'standalone-maintenance-admission', version: 1, applicabilityDigest: digest(inventory) } } });
  const admission = (await h.engine.listDecisions({ runId: run.id })).filter(d => d.nodeId === 'admit-maintenance').at(-1);
  const candidate = { id: 'candidate-1', version: '1', headSha: pr.headSha, repository: pr.repository, pullNumber: pr.pullNumber,
    admissionReceipt: admission.id, contractDigest: digest(contract), changedPaths: ['src/upload/format.mjs'],
    checks: contract.regressionChecks.map(id => ({ id, result: 'pass' })) };
  await v.work(h, run.id, 'implement-maintenance', people.le, { maintenance_candidate: candidate }, { inputKey: 'grooming_handoff' });
  return { run, contract, inventory, admission, candidate };
}

/** The standalone admission a verification run carries, rebuilt from the maintenance run's own records. */
async function carried(h, handoff, m) {
  const receipt = v.admissionReceipt(m.run.id, { ...m, handoff });
  const run = await h.engine.getRun(m.run.id);
  const change = run.nodeStates['implement-maintenance'].attempts.at(-1).output.groomingStandalone.change;
  const admission = (await h.engine.listDecisions({ runId: m.run.id })).filter(d => d.nodeId === 'admit-maintenance').at(-1);
  return { receipt, change, standalone: standaloneMaintenanceAdmission({ receipt, contract: m.contract, admission, applicability: admission.grooming.hostObserved.contractInventory, change }) };
}

const startVerification = (h, { handoff, receipt, standalone, key = 'verify-standalone', pins = [], extra = {} }) => h.engine.startRun({
  packId: h.pack.id, packVersion: h.pack.version, graphId: 'verification', actor: people.owner, mode: 'manual', idempotencyKey: key,
  input: { grooming_handoff: handoff, maintenance_admission_receipt: receipt, ...(standalone && { standalone_maintenance_admission: standalone }), pr_head: v.pull,
    contract_pins: pins, verification_scope: { id: 'scope-' + key, version: '1', expectedScenarios: ['AC-1', 'replay'], dimensions: [] },
    paperclipCompanyId: companyId, paperclipIssueId: 'issue-verify', projectId, ...extra } });

test('standalone maintenance stays off without the company opt-in, the observing service or an activation that names it', async () => {
  const resolved = async options => (await (await standaloneHarness({ adlcServices: v.pullDouble().services, ...options })).groomingHost.resolveCapabilities(companyId))[standaloneCapability];
  const on = await resolved();
  assert.equal(on.enabled, true);
  assert.equal(on.level, 'experimental');
  const optOut = await resolved({ config: standaloneConfig({ standaloneMaintenance: undefined }) });
  assert.equal(optOut.enabled, false);
  assert.match(optOut.reason ?? '', /standaloneMaintenance/);
  assert.equal((await resolved({ config: standaloneConfig({ maintenanceAdmission: false }) })).enabled, false);
  assert.equal((await resolved({ activation: false })).enabled, false);
  assert.equal((await resolved({ activation: activatableCapabilities.filter(name => name !== standaloneCapability) })).enabled, false,
    'an activation that does not name the capability leaves it off');
});

test('a proven private cleanup with no contracts reaches verification, G5, the merge request and the merge-write guard with empty pins', async () => {
  const { h, handoff } = await setup();
  const m = await toCandidate(h, handoff);
  assert.equal(m.inventory.complete, true);
  assert.deepEqual([m.inventory.product, m.inventory.technical], [[], []]);
  assert.ok(m.inventory.sources.includes('paperclip-core-audit') && m.inventory.sources.some(source => source.startsWith('github-tree:')));
  const { receipt, standalone } = await carried(h, handoff, m);
  const observed = await h.groomingHost.maintenanceEvidence({
    companyId, projectId, runId: m.run.id, actor: people.pe2, operation: 'grooming-maintenance-receipt',
  });
  assert.deepEqual(observed, { maintenance_admission_receipt: receipt, standalone_maintenance_admission: standalone });
  const verify = await startVerification(h, { handoff, receipt, standalone });
  assert.equal(verify.graph.version, '0.1.13');
  assert.deepEqual(verify.contract_pins, []);
  assert.equal(hasStandaloneMaintenanceAdmission(verify), true);
  for (const input of [
    { grooming_handoff: undefined },
    { maintenance_admission_receipt: undefined },
    { standalone_maintenance_admission: { ...standalone, receiptId: 'another' } },
    { pr_head: { ...v.pull, pullNumber: 9 } },
    { contract_pins: v.contractPins },
  ]) assert.equal(hasStandaloneMaintenanceAdmission({ ...verify, input: { ...verify.input, ...input } }), false);
  assert.equal(hasStandaloneMaintenanceAdmission({ ...verify, graph: { ...verify.graph, id: 'implementation' } }), false);
  assert.equal(hasStandaloneMaintenanceAdmission({ ...verify, packId: 'other' }), false);
  await v.verifyToG5(h, verify.id);
  await review(h, verify.id, people.pe2);
  await v.routeMaintenance(h, m.run.id, verify.id);
  await assert.rejects(guard(h, verify.id, 'g5', people.cto), /human owner approval of the exact head/);
  assert.equal((await v.g5(h, verify.id, people.owner)).decision.outcome, 'accept');
  await v.requestMerge(h, verify.id);
  assert.equal((await guard(h, verify.id, 'merge-write')).path, 'exact');
  await v.completeMergeRequest(h, verify.id);
  const delivery = await h.groomingHost.inspectDelivery({ companyId, projectId, runId: verify.id });
  assert.equal(delivery.route, 'maintenance-standalone', delivery.delivery_unavailable);
  assert.equal(delivery.subject.standaloneAdmissionDigest, digest(standalone));
});

const admit = (h, m, standalone, { actor = people.pe2, extra = {} } = {}) => v.decide(h, m.run.id, 'admit-maintenance', actor, 'admit',
  { grooming: { contractDigest: digest(m.contract), ...(standalone && { standalone }), ...extra } });
const approves = inventory => ({ kind: 'standalone-maintenance-admission', version: 1, applicabilityDigest: digest(inventory) });
const preview = (h, m) => previewInventory(h, m.run, m.contract.baselineSha);

test('the PE admission holds unless the host observed a complete, contract-free inventory that the PE saw and approved', async () => {
  const { h, handoff } = await setup();
  const m = await toCandidate(h, handoff, { admit: false });
  const { provider, layout } = h;
  await assert.rejects(admit(h, m), /standalone_maintenance_evidence_missing.*host observed/);
  // An inventory the host never showed the PE, such as the PE's own edited copy, cannot be recalled.
  await assert.rejects(admit(h, m, approves({ ...m.inventory, sources: ['the PE says so'] })), /standalone_maintenance_evidence_missing/);
  // A signed claim of a contract, a contract in the repository, or a published contract each end the standalone path.
  provider.standalone.inventory = { product: [{ contractId: 'checkout' }] };
  const withContract = await preview(h, m);
  assert.deepEqual(withContract.product.map(item => item.contractId), ['checkout']);
  await assert.rejects(admit(h, m, approves(withContract)), /standalone_maintenance_not_applicable.*checkout/);
  provider.standalone.inventory = {};
  layout.state.paths = ['knowledge/contracts/payments/technical/spec.md'];
  const inTree = await preview(h, m);
  assert.deepEqual(inTree.product.map(item => item.contractId), ['repository:knowledge/contracts/payments/technical/spec.md']);
  await assert.rejects(admit(h, m, approves(inTree)), /standalone_maintenance_not_applicable.*repository:knowledge\/contracts/);
  layout.state.paths = [];
  // A truncated tree or an incomplete provider search cannot show that no contract applies.
  layout.state.complete = false;
  await assert.rejects(admit(h, m, approves(await preview(h, m))), /standalone_maintenance_evidence_incomplete/);
  layout.state.complete = true;
  provider.standalone.inventory = { complete: false };
  await assert.rejects(admit(h, m, approves(await preview(h, m))), /standalone_maintenance_evidence_incomplete/);
  provider.standalone.inventory = {};
  await v.publishContracts(h);
  await assert.rejects(admit(h, m, approves(await preview(h, m))), /standalone_maintenance_not_applicable/);
  // The independent PE admits the inventory the host kept. The caller's own hostObserved record is dropped.
  const state = await h.store.read();
  state.audit = state.audit.filter(event => event.kind !== 'contract.merged');
  await h.store.write(state, state.revision);
  const seen = await preview(h, m);
  assert.deepEqual([seen.product, seen.technical, seen.complete], [[], [], true]);
  await assert.rejects(admit(h, m, approves(seen), { actor: people.le }), /./);
  await admit(h, m, approves(seen), { extra: { hostObserved: { contractInventory: { ...seen, sources: ['forged'], observedAt: new Date().toISOString() } } } });
  const admission = (await h.engine.listDecisions({ runId: m.run.id })).filter(item => item.nodeId === 'admit-maintenance').at(-1);
  assert.deepEqual(admission.grooming.hostObserved.contractInventory, seen);
});

/** An admitted standalone run, ready for implement-maintenance. */
async function admitted(options = {}) {
  const { h, gh, handoff } = await setup(options);
  const m = await toCandidate(h, handoff, { admit: false });
  await admit(h, m, approves(m.inventory));
  const admission = (await h.engine.listDecisions({ runId: m.run.id })).filter(item => item.nodeId === 'admit-maintenance').at(-1);
  const candidate = { id: 'candidate-1', version: '1', headSha: v.pull.headSha, repository: v.pull.repository, pullNumber: v.pull.pullNumber,
    admissionReceipt: admission.id, contractDigest: digest(m.contract), changedPaths: ['src/upload/format.mjs'], checks: [{ id: 'replay', result: 'pass' }] };
  const implement = (recorded = candidate) => v.work(h, m.run.id, 'implement-maintenance', people.le, { maintenance_candidate: recorded }, { inputKey: 'grooming_handoff' });
  return { h, gh, handoff, m: { ...m, admission, candidate }, candidate, implement };
}

test('implementation holds unless the host observed the real diff, the admitted baseline and no contract, behavior or visibility change', async () => {
  const { h, gh, m, candidate, implement } = await admitted();
  const { provider, layout } = h;
  const head = v.pull.headSha;
  const change = patch => { provider.standalone.change = patch; };
  const reset = () => { provider.standalone.change = {}; provider.standalone.inventory = {}; provider.standalone.observedAgo = 1000;
    provider.standalone.unavailable = false; provider.standalone.tamper = null; layout.state.paths = []; gh.bases = {}; };
  const holds = async (setUp, pattern) => { setUp(); await assert.rejects(implement(), pattern); reset(); };

  await holds(() => change({ behaviorChange: 'changed' }), /standalone_maintenance_not_applicable.*behavior change/);
  await holds(() => change({ visibility: 'public' }), /standalone_maintenance_not_applicable.*private/);
  await holds(() => change({ contractImpact: { product: 'none', technical: 'changed' } }), /standalone_maintenance_not_applicable.*contract impact/);
  await holds(() => change({ behaviorChange: undefined }), /standalone_maintenance_not_applicable.*behavior change/);
  // The provider cannot widen or narrow the diff GitHub reports.
  await holds(() => change({ changedPaths: ['src/upload/other.mjs'] }), /standalone_maintenance_evidence_mismatch.*GitHub/);
  // Main moved since the admitted baseline, so the merge base is not the baseline.
  await holds(() => { gh.bases[head] = MAIN; }, /current target and candidate merge base/);
  // A contract at the head, in the signed inventory or in the repository tree.
  await holds(() => { provider.standalone.inventory = request => request.commitSha === head ? { technical: [{ contractId: 'shop' }] } : {}; }, /standalone_maintenance_not_applicable.*shop/);
  await holds(() => { layout.state.paths = commit => commit === head ? ['knowledge/contracts/shop/product/spec.md'] : []; }, /standalone_maintenance_not_applicable/);
  await holds(() => { provider.standalone.observedAgo = 25 * 3_600_000; }, /standalone_maintenance_evidence_stale/);
  await holds(() => { provider.standalone.unavailable = true; }, /standalone_maintenance_evidence_missing|unavailable/i);
  await holds(() => { provider.standalone.tamper = 'another-secret-0123456789abcdef'; }, /standalone_maintenance_evidence_missing|signature/i);
  // The candidate's own record of the diff must equal the observed one.
  await assert.rejects(implement({ ...candidate, changedPaths: ['src/upload/other.mjs'] }), /recorded diff differs from the observed diff|Scope expansion/);
  // Only the host's own observation is recorded; the caller's output cannot supply one.
  await implement();
  const recorded = (await h.engine.getRun(m.run.id)).nodeStates['implement-maintenance'].attempts.at(-1).output.groomingStandalone.change;
  assert.deepEqual([recorded.kind, recorded.headSha, recorded.mergeBaseSha, recorded.targetSha, recorded.changedPaths],
    ['maintenance-change-observation', head, m.contract.baselineSha, m.contract.baselineSha, ['src/upload/format.mjs']]);
  assert.deepEqual([recorded.visibility, recorded.behaviorChange, recorded.contractImpact], ['private', 'none', { product: 'none', technical: 'none' }]);
  assert.equal(recorded.inventory.commitSha, head);
  assert.ok(recorded.evidenceRefs.includes('github-pull:' + v.pull.repository + '#' + v.pull.pullNumber + '@' + head));
});

test('verification starts only with the admission the host rebuilt and empty pins, and ordinary verification keeps requiring pins', async () => {
  const { h, handoff, m, implement } = await admitted();
  await implement();
  const { receipt, standalone } = await carried(h, handoff, m);
  const start = options => startVerification(h, { handoff, receipt, ...options });
  await assert.rejects(start({ key: 'no-marker' }), /Expected contract_pins with contract IDs/);
  await assert.rejects(start({ key: 'forged', standalone: { ...standalone, changedPaths: [] } }), /does not match the admitted maintenance run/);
  await assert.rejects(start({ key: 'another-head', standalone: { ...standalone, headSha: 'e'.repeat(40) } }), /does not match the admitted maintenance run/);
  await assert.rejects(start({ key: 'with-pins', standalone, pins: v.contractPins }), /requires empty contract_pins/);
  // Standalone maintenance is not a way to avoid pins: the ordinary start with pins, or with none, still needs what it always needed.
  await assert.rejects(startVerification(h, { handoff, receipt: undefined, key: 'unrelated-empty-pins' }), /Expected contract_pins with contract IDs/);
  await assert.rejects(startVerification(h, { handoff: undefined, receipt: undefined, key: 'bare-empty-pins', extra: { standalone_maintenance_admission: undefined } }), /Expected contract_pins with contract IDs/);
  // The operator's activation and the company's opt-in are checked at the start.
  h.host.setActivation(activatableCapabilities.filter(name => name !== standaloneCapability));
  await assert.rejects(start({ key: 'not-activated', standalone }), /standalone-maintenance-admission|activat/i);
  h.host.setActivation(standaloneActivation());
  const run = await start({ key: 'verified', standalone });
  assert.deepEqual([run.graph.id, run.graph.version, run.contract_pins], ['verification', '0.1.13', []]);
  // The ordinary start, which publishes its contracts first, cannot use the standalone maintenance receipt.
  await assert.rejects(v.verificationStart(h, { handoff, receipt, key: 'ordinary-with-pins' }), /standalone_maintenance_admission must be a versioned/);
});

test('G5, the merge request and the final write each observe the contracts, diff and baseline again and hold on any change', async () => {
  const { h, gh, handoff, m, implement } = await admitted();
  await implement();
  const { receipt, standalone } = await carried(h, handoff, m);
  const verify = await startVerification(h, { handoff, receipt, standalone });
  await v.verifyToG5(h, verify.id);
  await review(h, verify.id, people.pe2);
  await v.routeMaintenance(h, m.run.id, verify.id);
  const { provider, layout } = h;
  const head = v.pull.headSha;
  const drifts = {
    'a contract is published for the project': { reason: /standalone_maintenance_not_applicable: Contracts govern/, apply: async () => { await v.publishContracts(h); }, undo: async () => {
      const state = await h.store.read();
      state.audit = state.audit.filter(event => event.kind !== 'contract.merged');
      await h.store.write(state, state.revision);
    } },
    'a contract appears in the repository': { reason: /standalone_maintenance_not_applicable: Contracts govern.*repository:/, apply: () => { layout.state.paths = ['knowledge/contracts/shop/technical/spec.md']; }, undo: () => { layout.state.paths = []; } },
    'the provider reports a contract at the head': { reason: /standalone_maintenance_not_applicable: Contracts govern/, apply: () => { provider.standalone.inventory = { technical: [{ contractId: 'shop' }] }; }, undo: () => { provider.standalone.inventory = {}; } },
    'the diff changes': { reason: /standalone_maintenance_evidence_mismatch: The provider and GitHub disagree/, apply: () => { gh.changes = [{ path: 'src/upload/other.mjs', status: 'modified' }]; }, undo: () => { gh.changes = [{ path: 'src/upload/format.mjs', status: 'modified' }]; } },
    'main moves past the admitted baseline': { reason: /standalone_maintenance_evidence_mismatch: The current target and candidate merge base/, apply: () => { gh.bases[head] = MAIN; }, undo: () => { gh.bases = {}; } },
    'the provider reports a behavior change': { reason: /standalone_maintenance_not_applicable: The observer reports a behavior change/, apply: () => { provider.standalone.change = { behaviorChange: 'changed' }; }, undo: () => { provider.standalone.change = {}; } },
    'the provider is unavailable': { reason: /standalone_maintenance_evidence_missing/, apply: () => { provider.standalone.unavailable = true; }, undo: () => { provider.standalone.unavailable = false; } },
    'the observation is stale': { reason: /standalone_maintenance_evidence_stale/, apply: () => { provider.standalone.observedAgo = 25 * 3_600_000; }, undo: () => { provider.standalone.observedAgo = 1000; } },
  };
  const holdsAt = async (action, name) => {
    const start = provider.standalone.calls.length;
    for (const [label, drift] of Object.entries(drifts)) {
      await drift.apply();
      await assert.rejects(action(), drift.reason, name + ' must hold when ' + label);
      await drift.undo();
    }
    // A failed inventory stops before reading the diff. Check both live observations per gate,
    // without assuming every rejected inventory should have requested a change observation.
    const requests = provider.standalone.calls.slice(start);
    for (const purpose of ['standalone-inventory', 'standalone-change'])
      assert.ok(requests.some(call => call.purpose === purpose), name + ' needs a fresh ' + purpose);
  };
  await holdsAt(() => v.g5(h, verify.id, people.owner), 'G5');
  await holdsAt(() => guard(h, verify.id, 'g5', people.owner), 'the G5 guard');
  assert.equal((await v.g5(h, verify.id, people.owner)).decision.outcome, 'accept');
  await holdsAt(() => v.requestMerge(h, verify.id), 'request-merge');
  await v.requestMerge(h, verify.id);
  await holdsAt(() => guard(h, verify.id, 'merge-write'), 'the merge-write guard');
  assert.equal((await guard(h, verify.id, 'merge-write')).path, 'exact');
  // Withdrawing the activation or the company opt-in holds the accepted run as well.
  h.host.setActivation(activatableCapabilities.filter(name => name !== standaloneCapability));
  await assert.rejects(guard(h, verify.id, 'merge-write'), /standalone-maintenance-admission|activat/i);
  h.host.removeActivation();
  await assert.rejects(guard(h, verify.id, 'merge-write'), /activat/i);
  h.host.setActivation(standaloneActivation());
  assert.equal((await guard(h, verify.id, 'merge-write')).path, 'exact');
});

test('a standalone pull request may omit or empty the contract-pins block, and any pin or a second block is refused', () => {
  const block = body => '```polyforge-contract-pins\n' + body + '\n```\n';
  assert.deepEqual(standalonePullPins('Removes the unused format helper.'), []);
  assert.deepEqual(standalonePullPins('Cleanup\n' + block('[]')), []);
  assert.throws(() => standalonePullPins(block(JSON.stringify(v.contractPins))), /must not carry contract pins/);
  assert.throws(() => standalonePullPins(block('[]') + block('[]')), /at most one/);
  assert.throws(() => standalonePullPins(block('{}')), /must not carry contract pins/);
  // The ordinary reader is unchanged: it still wants exactly one block with valid pins.
  assert.throws(() => pullPins('Removes the unused format helper.'), /Expected one polyforge-contract-pins block/);
  assert.throws(() => pullPins(block('[]')), /Invalid PR contract pins/);
  assert.deepEqual(pullPins(block(JSON.stringify(v.contractPins))), v.contractPins);
});
