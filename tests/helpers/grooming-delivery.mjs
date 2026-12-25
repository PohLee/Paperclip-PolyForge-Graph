// Delivery drivers for grooming on the real Graph engine: a maintenance-change run from its
// admitted contract to the candidate, and a real verification@0.1.12 run driven through every
// node to G5 and request-merge through createAdlcHostApi. No node state is seeded.
import { cloudflareAuditRevision } from '../../../PolyForge-Stacks/shared/adlc/runtime/engineering-principles.mjs';
import { runValidationDigest } from '../../src/core/index.mjs';
import { BASE, companyId, projectId, repository, people, digest } from './grooming-harness.mjs';

export const pull = { repository, pullNumber: 7, headSha: 'd'.repeat(40), version: 'd'.repeat(40) };
export const contractPins = ['product', 'technical'].map(section => ({ contractId: 'C-' + section, section, commit: BASE }));

const agent = (id, role) => ({ id, kind: 'agent', roles: [role], executionId: 'exec-' + id });
export const crew = {
  pe: agent('agent-verify-pe', 'principal-engineer'),
  pe2: agent('agent-verify-pe2', 'principal-engineer'),
  sec: agent('agent-sec', 'security-engineer'),
  qa: agent('agent-qa', 'qa-engineer'),
  cto: agent('agent-cto2', 'cto-caio'),
  cpo: agent('agent-cpo', 'cpo'),
  // A manual review disposition needs a human; the node's supervisor role is the CTO.
  hcto: { id: 'user-cto', kind: 'human', roles: ['cto-caio', 'human-owner'], executionId: null },
};

/** Submit one task with a work trace, as Graph dispatch records it. */
async function work(h, runId, nodeId, actor, payloads, { evidence, inputKey } = {}) {
  const artifacts = Object.entries(payloads).map(([kind, body]) => ({ kind, id: body.id, version: body.version }));
  const trace = await h.engine.recordWorkDecision({ runId, nodeId, actor, category: 'process', question: 'How is ' + nodeId + ' done?',
    options: [{ id: 'method', label: 'Follow the pinned method' }], outcome: 'method', reason: 'Recorded evidence', ruleRef: 'node:' + nodeId,
    evidence: [{ kind: 'requirement', summary: 'run input', sourceRef: { kind: 'run_input', key: inputKey } }] });
  return h.engine.submitNode({ runId, nodeId, actor, artifacts, payloads, decisionIds: [trace.id], ...(evidence && { evidence }) });
}

async function decide(h, runId, nodeId, actor, outcome, extra = {}) {
  const run = await h.engine.getRun(runId);
  const node = run.graph.nodes.find(n => n.id === nodeId);
  const rule = run.pack.decisionRules.find(r => r.type === node.decisionType && r.mode === run.mode);
  const candidates = (node.candidateNodes ?? []).flatMap(id => run.nodeStates[id]?.artifacts ?? [])
    .filter(a => (node.candidateKinds ?? []).includes(a.kind)).map(({ id, version }) => ({ artifactId: id, version }));
  const method = run.pendingHuman?.nodeId === nodeId ? 'resolveHumanGate' : 'decideNode';
  return h.engine[method]({ runId, nodeId, actor, outcome, reason: 'Checked the recorded evidence',
    ...(method === 'resolveHumanGate' && { expectedRunDigest: runValidationDigest(run), expectedDecisionId: run.pendingHuman.escalationDecisionId }),
    evidence: (rule?.requiredEvidence ?? []).map(kind => ({ kind, summary: kind, ...(candidates.length && { subjectRefs: candidates }) })), ...extra });
}

// ---- maintenance-change ----------------------------------------------------------------------

export function maintenanceContract(handoff, overrides = {}) {
  return { kind: 'maintenance-contract', version: 1, id: 'mc-1', revision: '1', handoffDigest: digest(handoff), changeKind: 'proven-private-deletion',
    baselineSha: BASE, subjectIds: handoff.origin.subjectIds, allowedPaths: ['src/upload'], excludedPaths: ['src/upload/public'], preservedBehavior: ['upload response'],
    consumers: [], compatibilityObligations: [], acceptanceIds: ['AC-1'], regressionChecks: ['replay'], risk: handoff.risk.effective, rollbackProof: 'rehearsal:1', ...overrides };
}

export const maintenanceStart = (h, handoff, { actor = people.pe, key = 'maintenance-1', mode = 'assisted' } = {}) => h.engine.startRun({
  packId: h.pack.id, packVersion: h.pack.version, graphId: 'maintenance-change', actor, mode, idempotencyKey: key,
  input: { grooming_handoff: handoff, paperclipCompanyId: companyId, paperclipIssueId: 'issue-maintenance', projectId } });

/** Prepare, admit and implement one maintenance change. Stops ready for verify-maintenance. */
export async function maintenanceToCandidate(h, handoff, { key = 'maintenance-1', pr = pull, contract = maintenanceContract(handoff),
  changedPaths = ['src/upload/format.mjs'], admitter = people.pe2 } = {}) {
  const run = await maintenanceStart(h, handoff, { key });
  await work(h, run.id, 'prepare-maintenance', people.le, { maintenance_contract: contract }, { inputKey: 'grooming_handoff' });
  await decide(h, run.id, 'admit-maintenance', admitter, 'admit', { grooming: { contractDigest: digest(contract) } });
  const admission = (await h.engine.listDecisions({ runId: run.id })).filter(d => d.nodeId === 'admit-maintenance').at(-1);
  const candidate = { id: 'candidate-1', version: '1', headSha: pr.headSha, repository: pr.repository, pullNumber: pr.pullNumber,
    admissionReceipt: admission.id, contractDigest: digest(contract), changedPaths, checks: contract.regressionChecks.map(id => ({ id, result: 'pass' })) };
  await work(h, run.id, 'implement-maintenance', people.le, { maintenance_candidate: candidate }, { inputKey: 'grooming_handoff' });
  return { run, contract, admission, candidate };
}

/** The receipt a verification run must carry, built from the admitted run's own records. */
export const admissionReceipt = (runId, { contract, admission, candidate, handoff }) => ({ kind: 'maintenance-admission-receipt', version: 1,
  receiptId: runId + ':' + admission.id, maintenanceRunId: runId, admissionDecisionId: admission.id, contractDigest: digest(contract),
  handoffId: handoff.id, handoffDigest: digest(handoff), headSha: candidate.headSha, repository: candidate.repository, pullNumber: candidate.pullNumber,
  acceptanceIds: [...contract.acceptanceIds].sort(), regressionChecks: [...contract.regressionChecks].sort(), risk: contract.risk });

export const routeMaintenance = (h, runId, verificationRunRef, outcome = 'verification-requested') =>
  decide(h, runId, 'verify-maintenance', people.le, outcome, { grooming: { verificationRunRef } });

// ---- verification@0.1.12 ----------------------------------------------------------------------

/** The product and technical contracts the pins name, recorded as Core records a contract merge. */
export async function publishContracts(h) {
  const state = await h.store.read();
  if (state.audit.some(e => e.kind === 'contract.merged' && e.projectId === projectId)) return;
  for (const pin of contractPins) state.audit.push({ kind: 'contract.merged', at: new Date().toISOString(), projectId,
    contractId: pin.contractId, section: pin.section, mergeCommitSha: pin.commit });
  state.revision += 1;
  await h.store.write(state, state.revision - 1);
}

export const verificationStart = async (h, { handoff, receipt, pr = pull, scenarios = ['AC-1', 'replay'], key = 'verify-1', mode = 'manual', actor = people.owner, extra = {} }) =>
  (await publishContracts(h), h.engine.startRun({ packId: h.pack.id, packVersion: h.pack.version, graphId: 'verification', actor, mode, idempotencyKey: key,
    input: { ...(handoff && { grooming_handoff: handoff }), ...(receipt && { maintenance_admission_receipt: receipt }), pr_head: pr, contract_pins: contractPins,
      verification_scope: { id: 'scope-' + key, version: '1', expectedScenarios: scenarios, dimensions: [] },
      paperclipCompanyId: companyId, paperclipIssueId: 'issue-verify', projectId, ...extra } }));

const guardrails = (values, role) => [{ kind: 'engineering-guardrails', subjectRefs: values.map(value => ({ artifactId: value.id, version: value.version })),
  principles: [], noneReason: 'Behavior-preserving change', cleanArchitecture: { status: 'unaffected', finding: 'No boundary change', evidenceRef: 'review' },
  ddd: { status: 'unaffected', finding: 'No domain change', evidenceRef: 'review' },
  ...(role === 'security-engineer' && { securityAudit: { mode: 'reference', referenceRevision: cloudflareAuditRevision, evidenceRef: 'audit' } }) }];

/**
 * Drive every verification node from modernize through prepare-g5 with independent actors.
 * Returns the merge context the run's own prepare-g5 recorded.
 */
export async function verifyToG5(h, runId, { pr = pull, baseSha = BASE, risk = 'low', scenarios = ['AC-1', 'replay'] } = {}) {
  const review = async (nodeId, payloads) => {
    const run = await h.engine.getRun(runId);
    const node = run.graph.nodes.find(n => n.id === nodeId);
    const rule = run.pack.decisionRules.find(r => r.type === node.review.decisionType && r.mode === run.mode);
    const attempt = run.nodeStates[nodeId].attempts.at(-1);
    await h.engine.recordSelfReview({ runId, nodeId, actor: attempt.actor, artifactVersion: Object.values(payloads).at(-1).version, findings: [] });
    await h.engine.reviewWork({ runId, nodeId, actor: rule.requiresHuman ? crew.hcto : crew.cto, outcome: 'accept', reason: 'Reviewed the head',
      evidence: rule.requiredEvidence.map(kind => ({ kind, summary: kind,
        subjectRefs: Object.values(payloads).map(p => ({ artifactId: p.id, version: p.version })) })) });
  };
  const step = async (nodeId, actor, payloads, role) => {
    await work(h, runId, nodeId, actor, payloads, { inputKey: 'pr_head', evidence: guardrails(Object.values(payloads), role) });
    await review(nodeId, payloads);
  };
  const plan = { id: 'plan-' + runId, version: '1', outcome: 'MODERNIZE', headSha: pr.headSha, baseBranch: 'main', baseSha, mergeBaseSha: baseSha,
    intent: 'Preserve callers', rationale: 'Behavior-preserving change', evidenceRefs: ['git-history'], riskProbe: { applicable: false, reason: 'Private code only' } };
  await step('modernize', crew.pe, { modernize_report: plan }, 'principal-engineer');
  await decide(h, runId, 'modernize-route', crew.pe2, 'MODERNIZE');
  const dims = { status: 'completed', findings: [], dimensions: ['security', 'performance', 'logic', 'data-migration', 'tests', 'api-maintainability'] };
  await step('security-review', crew.sec, { head_security_review: { id: 'security-' + runId, version: '1', headSha: pr.headSha, review: dims } },
    'security-engineer');
  const axis = { conclusion: 'Reviewed', evidenceRefs: ['review'] };
  await step('review-head', crew.pe, { pr_reviews: { id: 'pe-review-' + runId, version: '1', headSha: pr.headSha,
    reviews: { ...Object.fromEntries(['deep-review', 'edge-cases', 'interrogate'].map(k => [k, dims])), 'security-review': dims, council: { status: 'not-run', findings: [] } },
    assessments: { standards: axis, spec: axis } } }, 'principal-engineer');
  await decide(h, runId, 'review-route', crew.pe2, 'pass');
  await step('verify-head', crew.qa, { verification_manifest: { id: 'qa-' + runId, version: '1', checkoutSha: pr.headSha, expectedScenarios: scenarios,
    dimensions: [], regressionCheck: 'full regression',
    results: scenarios.map(scenarioId => ({ scenarioId, dimensions: {}, result: 'pass', evidenceRefs: ['receipt:' + scenarioId], environment: 'CI' })) } });
  await decide(h, runId, 'acceptance-gate', crew.cpo, 'accept');
  await step('prepare-g5', crew.pe, { merge_context: { id: 'ctx-' + runId, version: '1', modelRisk: risk },
    merge_pr_head: { id: 'pr:' + pr.repository + '#' + pr.pullNumber, version: pr.headSha } }, 'principal-engineer');
  const run = await h.engine.getRun(runId);
  return run.nodeStates['prepare-g5'].attempts.at(-1).output.adlcProductMethods.merge_context;
}

export const g5 = (h, runId, actor, outcome = 'accept', extra = {}) => decide(h, runId, 'g5', actor, outcome, extra);
export { decide, work };

export async function requestMerge(h, runId) {
  const run = await h.engine.getRun(runId);
  const { repository, pullNumber, headSha } = run.input.pr_head;
  const { merge_context: context } = run.nodeStates['prepare-g5'].attempts.at(-1).output.adlcProductMethods;
  const { verification_manifest: manifest } = run.nodeStates['verify-head'].attempts.at(-1).output.adlcProductMethods;
  const request = { id: 'merge-' + run.id, version: '1', runId, repository, pullNumber, headSha,
    decisionId: run.nodeStates.g5.attempts.at(-1).decisionId, contract_pins: run.contract_pins,
    manifest: { id: manifest.id, revisionId: manifest.version }, riskLevel: context.riskLevel,
    authorAgentId: context.authorAgentId, evidenceComplete: context.evidenceComplete, neverAutoMerge: context.neverAutoMerge };
  return work(h, run.id, 'request-merge', crew.pe, { implementation_merge_request: request },
    { inputKey: 'pr_head', evidence: guardrails([request], 'principal-engineer') });
}

/**
 * Isolated GitHub pull inspection and project configuration for ordinary ADLC services. The
 * snapshot is what Graph's inspectImplementationPull returns after reading the live PR.
 */
export function pullDouble({ authors = { [pull.headSha]: 'agent-impl' }, bases = {}, changes = [{ path: 'src/upload/format.mjs', status: 'modified' }], project = {} } = {}) {
  const double = {
    project: { automationMode: 'assisted', ...project }, changes, authors, bases, inspections: [],
    services: scope => ({
      getProjectConfig: async () => double.project,
      inspectImplementationPull: async ({ run, headSha }) => {
        double.inspections.push({ runId: run.id, headSha });
        return { headSha, baseRef: 'main', baseSha: double.bases[headSha] ?? BASE, upToDate: true, checksPassed: true, currentPins: run.contract_pins, prPins: run.input.contract_pins,
          changes: double.changes, dependencyChanges: [], changedFiles: double.changes.map(c => c.path), majorDependencyBump: false, neverAutoMerge: [],
          authorAgentId: double.authors[headSha] ?? null };
      },
    }),
  };
  return double;
}

/** Self-review and independent review of the merge request, as dispatch completes it. */
export async function completeMergeRequest(h, runId) {
  const run = await h.engine.getRun(runId);
  const node = run.graph.nodes.find(n => n.id === 'request-merge');
  const rule = run.pack.decisionRules.find(r => r.type === node.review.decisionType && r.mode === run.mode);
  const attempt = run.nodeStates['request-merge'].attempts.at(-1);
  const request = attempt.output.adlcProductMethods.implementation_merge_request;
  await h.engine.recordSelfReview({ runId, nodeId: 'request-merge', actor: attempt.actor, artifactVersion: request.version, findings: [] });
  const subjectRefs = attempt.artifacts.map(item => ({ artifactId: item.id, version: item.version }));
  await h.engine.reviewWork({ runId, nodeId: 'request-merge', actor: rule.requiresHuman ? crew.hcto : crew.cto, outcome: 'accept', reason: 'Reviewed the request',
    evidence: rule.requiredEvidence.map(kind => ({ kind, summary: kind, subjectRefs })) });
}
