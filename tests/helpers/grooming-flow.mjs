// Shared drivers for grooming integration tests on the real Graph engine (moved from
// grooming-host-integration.test.mjs so the delivery tests reuse the same audit path).
import { people, companyId, projectId, repository, groomingRequest, auditScope, finding, report, digest } from './grooming-harness.mjs';
import { groomingRunAdapter, approvalSubjectDigest, remedyRoutes, routeOutcome, handoffSourceEventId, decisionExpiry,
  validateGroomingRequest } from '../../../PolyForge-Stacks/shared/adlc/runtime/grooming.mjs';

export const strip = f => { const { priority: _p, leRisk: _l, remedy: _r, ...rest } = f; return rest; };
export const issueId = 'issue-grooming';

export function driver(h, runId) {
  const { engine, pack } = h;
  let counter = 0;
  const stored = {};
  const env = (kind, value) => ({ artifact: { kind, id: kind, version: 'v' + (++counter) }, payload: { id: kind, version: 'v' + counter, ...value } });
  return {
    // Graph stores the payload with its envelope identity; digests bind that stored value.
    payload: kind => stored[kind],
    prepare: (kind, value) => { const item = env(kind, value); stored[kind] = item.payload; counter--; return item.payload; },
    async submit(nodeId, who, values) {
      const items = Object.entries(values).map(([kind, value]) => env(kind, value));
      for (const item of items) stored[item.artifact.kind] = item.payload;
      const trace = await engine.recordWorkDecision({ runId, nodeId, actor: who, category: 'process', question: 'How is ' + nodeId + ' done?',
        options: [{ id: 'method', label: 'Follow the grooming method' }], outcome: 'method', reason: 'Recorded evidence', ruleRef: 'node:' + nodeId,
        evidence: [{ kind: 'requirement', summary: 'grooming request', sourceRef: { kind: 'run_input', key: 'grooming_request' } }] });
      return engine.submitNode({ runId, nodeId, actor: who, artifacts: items.map(i => i.artifact),
        payloads: Object.fromEntries(items.map(i => [i.artifact.kind, i.payload])), decisionIds: [trace.id] });
    },
    async decide(nodeId, who, outcome, grooming, extra = {}) {
      const run = await engine.getRun(runId);
      const node = run.graph.nodes.find(n => n.id === nodeId);
      const rule = run.pack.decisionRules.find(r => r.type === node.decisionType && r.mode === run.mode);
      const candidates = (node.candidateNodes ?? []).flatMap(id => run.nodeStates[id]?.artifacts ?? [])
        .filter(a => (node.candidateKinds ?? []).includes(a.kind)).map(({ id, version }) => ({ artifactId: id, version }));
      const method = run.pendingHuman?.nodeId === nodeId ? 'resolveHumanGate' : 'decideNode';
      return engine[method]({ runId, nodeId, actor: who, outcome, reason: 'Checked the recorded evidence',
        evidence: (rule?.requiredEvidence ?? []).map(kind => ({ kind, summary: kind, ...(candidates.length && { subjectRefs: candidates }) })),
        ...(grooming && { grooming }), ...extra });
    },
    /** Complete the ready end node with the host system actor, as Graph dispatch does. */
    async finish() {
      const ready = await engine.getReadyNodes(runId);
      const end = ready.find(n => n.type === 'end');
      if (!end) throw new Error('No end node is ready: ' + ready.map(n => n.id).join(', '));
      await engine.submitNode({ runId, nodeId: end.id, actor: system });
      return end.id;
    },
    pack,
  };
}
export const system = { id: 'graph-system', kind: 'system', roles: [], executionId: null };

export async function startGrooming(h, { request = groomingRequest(), mode = 'assisted', actor = people.le } = {}) {
  const input = { grooming_request: request, paperclipCompanyId: companyId, paperclipIssueId: issueId, projectId };
  await h.groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'codebase-grooming', input });
  return h.engine.startRun({ packId: h.pack.id, packVersion: h.pack.version, graphId: 'codebase-grooming', actor, mode, input,
    idempotencyKey: 'start-' + Math.random() });
}

export async function auditToReviewedReport(h, run, { findings = [finding('H-01')], batches, risk = 'low', pe = people.pe } = {}) {
  const d = driver(h, run.id);
  const request = run.input.grooming_request;
  await d.decide('entry-route', people.le, 'audit');
  await d.submit('inventory', people.le, { audit_scope: auditScope(request) });
  await d.submit('inspect', people.le, { check_manifest: { checks: [{ id: 'chk-defects', status: 'run', evidenceRefs: ['log:defects'] }] },
    grooming_candidates: { candidates: findings.map(f => ({ id: f.id, category: 'defect', status: 'lead' })) } });
  await d.submit('confirm', people.le, { grooming_confirmation: { findings: findings.map(strip), protected: [], observing: [], unresolved: [], disproved: [] } });
  const reportBody = { ...report(findings, risk), ...(batches && { batches }) };
  const published = d.prepare('grooming_report', reportBody);
  const selfReview = { reportDigest: digest(published), notes: ['Checked replay'] };
  await d.submit('publish-report', people.le, { grooming_report: reportBody, le_self_review: selfReview });
  const storedSelf = d.payload('le_self_review');
  const first = { reportDigest: digest(published), assessments: published.findings.map(f => ({ findingId: f.id, result: 'traced' })), selfReviewRead: false, coverage: 'complete' };
  await d.submit('first-assessment', pe, { pe_first_assessment: first });
  const review = { reportDigest: digest(published), firstAssessmentDigest: digest(d.payload('pe_first_assessment')), selfReviewDigest: digest(storedSelf),
    findingDecisions: published.findings.map(f => ({ findingId: f.id, decision: 'confirm', reason: 'Traced independently' })),
    batches: published.batches.map(b => ({ batchId: b.id, peRisk: risk, groupConfirmed: true })), coverage: 'complete' };
  await d.submit('review-report', pe, { pe_report_review: review });
  const storedReview = d.payload('pe_report_review');
  await d.decide('report-disposition', pe, 'continue');
  await d.submit('prevent-recurrence', people.le, { prevention_proposals: { ledgerRevision: (await h.services().groomingLedger.read({ projectId })).revision, patterns: [] } });
  await d.decide('prevention-route', people.le, 'none');
  const reviewed = { reportDigest: digest(published), reviewDigest: digest(storedReview), status: 'complete',
    selectableBatches: published.batches.map(b => b.id).sort(), pendingHumanDecisions: [] };
  await d.submit('publish-reviewed-report', people.le, { reviewed_grooming_report: reviewed });
  return { d, published, review: storedReview, reviewed: d.payload('reviewed_grooming_report') };
}


/** The shared grooming view of a Graph run, built the way createAdlcHostApi builds it. */
export async function adapterFor(h, runId) {
  const run = await h.engine.getRun(runId);
  const producers = new Map(run.graph.nodes.flatMap(n => (n.produces ?? []).map(kind => [kind, n.id])));
  const nodeOf = new Map(Object.entries(run.nodeStates).flatMap(([id, s]) => (s.attempts ?? []).filter(a => a.decisionId).map(a => [a.decisionId, id])));
  const rows = await h.engine.listDecisions({ runId });
  return groomingRunAdapter({ graphId: run.graph.id, runId, mode: run.mode, now: new Date().toISOString(), input: run.input,
    artifacts: kind => { const state = run.nodeStates[producers.get(kind)]; return state?.status === 'completed' ? state.attempts.at(-1)?.output?.adlcProductMethods?.[kind] : undefined; },
    authors: nodeId => { const a = run.nodeStates[nodeId]?.attempts?.at(-1)?.actor; return a && { id: a.id, session: a.executionId }; },
    decisions: rows.filter(r => r.status !== 'superseded').map(r => ({ id: r.id, nodeId: r.nodeId ?? nodeOf.get(r.id), outcome: r.outcome,
      actor: r.actor?.id, session: r.actor?.executionId, kind: r.actor?.kind, roles: r.actor?.roles, grooming: r.grooming })).filter(r => r.nodeId) });
}

export const minutesAgo = n => new Date(Date.now() - n * 60_000).toISOString();

/** Audit, select, approve and route one or more batches. Stops ready for revalidate-approval. */
export async function toRevalidation(h, { mode = 'assisted', request, findings = [finding('H-01')], batches, risk = 'low', selector = people.owner, approver = mode === 'manual' ? people.hpe : people.pe } = {}) {
  const run = await startGrooming(h, { mode, request });
  const audit = await auditToReviewedReport(h, run, { findings, batches, risk, pe: mode === 'manual' ? people.hpe : people.pe });
  const { d } = audit;
  await d.decide('intent-route', people.le, 'remediate');
  const batchIds = audit.reviewed.selectableBatches;
  await d.decide('select-remedies', selector, 'selected', { selection: { reportDigest: digest(audit.reviewed), batchIds } });
  await d.submit('revise-remedy', people.le, { remedy_revision: { batches: batchIds.map(batchId => ({ batchId, revision: 'r1' })) } });
  const view = await adapterFor(h, run.id);
  await d.decide('approve-remedy', approver, 'route', { batches: batchIds.map(batchId => ({ batchId, decision: 'approve', reason: 'Proof reviewed',
    peRisk: risk, membershipConfirmed: true, issuedAt: minutesAgo(1), subjectDigest: approvalSubjectDigest(view, batchId) })) });
  const routed = await adapterFor(h, run.id);
  const routes = remedyRoutes(routed);
  await d.decide('route-remedy', people.le, routeOutcome(routes), { routes });
  return { run, d, audit, batchIds };
}

/** The exact grooming_handoff document a unit carries, built from the Graph run's own records. */
export async function handoffFor(h, runId, batchId, { destination = 'verification', members = ['H-01'], pulls } = {}) {
  const run = await h.engine.getRun(runId);
  const view = await adapterFor(h, runId);
  const request = validateGroomingRequest(run.input.grooming_request);
  const approve = view.decision('approve-remedy');
  const row = approve.grooming.batches.find(b => b.batchId === batchId);
  const revalidation = view.decision('revalidate-approval');
  const scope = view.artifact('audit_scope');
  return { kind: 'grooming-handoff', version: 1, id: 'handoff-' + runId + '-' + batchId, revision: '1',
    origin: { projectId, repository, sourceRunId: runId, auditIntent: 'audit-and-remediate', originalMode: run.mode,
      humanPeReviewRequired: run.mode === 'manual', subjectIds: members, reportDigest: digest(view.artifact('reviewed_grooming_report')), proposalRevision: 'r1' },
    delivery: { scope: 'approved batch ' + batchId, contractRefs: [], batchId, destination, recoveryEvidence: 'rehearsal:' + batchId,
      deliveryGroupMembers: members.map((memberId, index) => ({ memberId, repository, stage: index + 1,
        ...(pulls && { pullNumber: pulls[index] }) })),
      ...(members.length > 1 && { deliveryGroupId: batchId, groupPlanRef: 'group-plan:' + batchId }) },
    risk: { policyFloor: 'low', leRating: row.peRisk, peRating: row.peRisk, effective: row.peRisk, memberRisks: [],
      protectedInputDigest: scope.protectedInputs.digest, protectedInventoryRef: 'audit_scope' },
    authority: { decisions: [{ id: approve.id + ':' + batchId, subjectDigest: row.subjectDigest,
      expiresAt: decisionExpiry({ kind: 'remedy', issuedAt: row.issuedAt }, request.settings) }], latestRevalidation: revalidation.id } };
}

export async function handOff(h, ctx, { destination = 'verification', pulls } = {}) {
  const run = await h.engine.getRun(ctx.run.id);
  const request = validateGroomingRequest(run.input.grooming_request);
  const units = [];
  for (const batchId of ctx.batchIds) units.push({ batchId, status: 'pending', destination, starterRole: 'human-owner', workRef: 'TICKET-' + batchId,
    sourceEventId: handoffSourceEventId(request, batchId), owner: 'le', nextAction: 'Start ' + destination,
    handoff: await handoffFor(h, ctx.run.id, batchId, { destination, pulls, members: ctx.audit?.published.batches.find(batch => batch.id === batchId)?.members }) });
  await ctx.d.submit('handoff', people.le, { grooming_handoffs: { units } });
  await ctx.d.finish();
  return units;
}


export async function toHandoff(h, options = {}) {
  const ctx = await toRevalidation(h, options);
  await ctx.d.decide('revalidate-approval', people.le, 'pass');
  ctx.units = await handOff(h, ctx, options);
  return ctx;
}
