import { groomingKernel } from './trusted-pack-adapters.mjs';
import { AuthorizationError } from './auth-error.mjs';
import { GroomingEvidenceUnavailable } from './grooming-evidence.mjs';
import { OBSERVATION_PURPOSES } from './grooming-closure-observation.mjs';
import { scannerAdapter, validateRule, sameDiagnostic } from './grooming-prevention-scan.mjs';

// Lint prevention closed loop on Graph (Stacks PR #38, docs/grooming-prevention.md). A rule is
// `active` only after every stage was verified with evidence the caller cannot author:
//   approve   an authenticated PE approves the exact proposal an authenticated LE recorded in
//             Core, bound to the handoff, batch and approval subject of the source run
//   install   the project evidence provider observed the merged install PR, the commit and every
//             approved file at the commit and at the default branch head
//   ci-verify the provider observed a required check without bypass, a failing violating
//             sample, passing correct samples, an exempted pass and a rollback rehearsal
//   validate  the provider's scan report; when the host has the scanner it re-runs the
//             installed rule itself and the report must agree
//   accept    an authenticated PE independent of the proposer, approver and installer, with the
//             install re-observed at the head
// A caller-supplied status, record, time or revision is refused; the event is rebuilt here.
// The pure rules mirror runtime/grooming-prevention.mjs, which Graph does not bundle.

const {
  GroomingBlocked, requireThat, present, isObject, time, stableJson, groomingDigest, foldLedger, riskLevels, highestRisk,
  expiryOf, expired, resolveGroomingSettings, prBindingKey, preventionTransitions,
} = groomingKernel;

const DAY = 86_400_000;
const GIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const requiredFileRoles = ['rule', 'fixture', 'config', 'ci'];
const acceptanceChecks = ['approved', 'installed', 'ciBlocks', 'violationHit', 'correctClean', 'exemptionControl', 'rollbackControl'];
export const PROPOSAL_DECISION_TYPE = 'grooming_prevention_proposal';
// A selected Pack can omit grooming. Loading the worker must not depend on an optional lifecycle.
export const preventionTransitionNames = Object.freeze(Object.keys(preventionTransitions ?? {}));
const dispositions = ['rollback', 'reopen', 'decline', 'defer'];
const closedStatuses = ['rolled-back', 'declined', 'deferred', 'reopened'];

const blocked = (code, message) => { throw new GroomingBlocked(code, message); };
const safePath = file => {
  requireThat(present(file) && !file.startsWith('/') && !file.includes('\\') && !file.split('/').some(part => part === '' || part === '..' || part === '.' || part === '.git'),
    'Unsafe repository path ' + file);
  return file;
};
const sortedFiles = files => [...files].map(f => ({ path: f.path, digest: f.digest })).sort((a, b) => a.path.localeCompare(b.path));
const diagKey = d => stableJson({ ruleId: d.ruleId, path: d.path, line: d.line });
const executionOf = (actor, label) => actor.executionId ?? 'paperclip-actor:' + actor.id + ':' + label;

const preventionEvents = (ledger, ruleId) => ledger.events.filter(e => e.type === 'prevention-status' && e.ruleId === ruleId && e.record?.kind === 'prevention-lifecycle');
function chainOf(ledger, ruleId, generation) {
  const byTransition = {};
  for (const e of preventionEvents(ledger, ruleId)) if (e.record.generation === generation) byTransition[e.record.transition] = e.record;
  return byTransition;
}

function planFor(transition, current) {
  const spec = preventionTransitions[transition];
  const known = current?.verified === true;
  if (known && spec.from.includes(current.status))
    return { continuing: true, generation: current.generation, sequence: current.sequence + 1, from: current.status, prev: current.chainDigest };
  requireThat(spec.from.includes(null) && (!known || closedStatuses.includes(current.status)),
    'A ' + transition + ' cannot follow ' + (known ? current.status : 'a rule with no verified lifecycle') +
    '. Rules advance approve, install, ci-verify, validate, accept in order.');
  return { continuing: false, generation: known ? current.generation + 1 : 1, sequence: 1, from: null, prev: known ? current.chainDigest : null };
}

function stamp(value, name, ctx, notBefore) {
  const at = time(value, name);
  requireThat(at <= time(ctx.now, 'now'), name + ' is in the future');
  requireThat(notBefore === undefined || at >= time(notBefore, 'earlier stage'), name + ' predates the previous stage');
  return at;
}

/** The LE's proposal as recorded in Core: structure, bindings and the controls an installed rule needs. */
export function checkProposal(p, { key, ruleId, generation }) {
  requireThat(isObject(p) && p.kind === 'prevention-proposal' && p.version === 1 && p.projectId === key.projectId && p.repository === key.repository &&
    p.ruleId === ruleId && p.generation === generation, 'The rule proposal is for another project, repository, rule or generation');
  requireThat(present(p.patternId) && Array.isArray(p.findingIds) && p.findingIds.length > 0 && p.findingIds.every(present) && present(p.standardRef) &&
    ['existing-rule', 'configured-rule', 'generated-rule', 'regression-check'].includes(p.ruleKind) && riskLevels.includes(p.risk) &&
    typeof p.humanPeReviewRequired === 'boolean' && present(p.proposalsDigest) && p.autofix !== true && p.ambiguous !== true,
  'The rule proposal needs its pattern, findings, standard, kind, risk and the reviewed proposals digest, and no autofix or ambiguity');
  if (p.ruleKind === 'regression-check') requireThat(present(p.lintGapReason), 'A regression check records why lint cannot distinguish the defect');
  time(p.preparedAt, 'preparedAt');
  requireThat(isObject(p.scanner) && present(p.scanner.adapter) && isObject(p.ci) && present(p.ci.checkName) && present(p.ci.branch), 'The proposal names its scanner adapter and CI check');
  requireThat(isObject(p.exemptions) && p.exemptions.requireOwner === true && p.exemptions.requireExpiry === true && Number.isSafeInteger(p.exemptions.maxDays) && p.exemptions.maxDays > 0,
    'Exemptions need an owner, an expiry and a maximum duration');
  requireThat(isObject(p.rollback) && p.rollback.viable === true && present(p.rollback.owner) && Array.isArray(p.rollback.steps) && p.rollback.steps.length > 0,
    'The proposal needs a viable rollback with an owner and steps');
  requireThat(Array.isArray(p.files) && p.files.length > 0, 'The proposal lists the files the rule delivery installs');
  const seen = new Set();
  for (const file of p.files) {
    requireThat(requiredFileRoles.includes(file.role) && digestPattern.test(file.digest) && !seen.has(safePath(file.path)), 'Every installed file needs a unique path, role and digest');
    seen.add(file.path);
  }
  for (const role of requiredFileRoles) requireThat(p.files.some(f => f.role === role), 'The delivery must install a ' + role + ' file');
  requireThat(p.files.filter(f => f.role === 'rule').length === 1, 'Name exactly one rule file');
  requireThat(isObject(p.samples) && Array.isArray(p.samples.violating) && p.samples.violating.length > 0 && Array.isArray(p.samples.correct) && p.samples.correct.length > 0,
    'The proposal carries violating and correct samples');
  const ids = new Set();
  for (const sample of [...p.samples.violating, ...p.samples.correct]) {
    requireThat(present(sample.id) && !ids.has(sample.id) && typeof sample.content === 'string', 'Every sample needs a unique id and content');
    ids.add(sample.id);
    const file = p.files.find(f => f.path === safePath(sample.path));
    requireThat(file?.role === 'fixture' && file.digest === groomingDigest(sample.content), 'Sample ' + sample.id + ' must be an installed fixture with the same content');
  }
  for (const sample of p.samples.violating)
    requireThat(Array.isArray(sample.expect) && sample.expect.length > 0 && sample.expect.every(x => present(x.ruleId)),
      'Violating sample ' + sample.id + ' declares the diagnostics it must produce');
  return p;
}

/** An exemption needs an owner and an expiry within the rule's approved maximum, on a rule whose installation was verified. */
export function checkPreventionExemption(ledger, exemption) {
  const state = foldLedger(ledger);
  const rule = state.prevention[exemption?.ruleId];
  requireThat(rule?.verified === true && ['installed', 'ci-verified', 'validated', 'active'].includes(rule.status), 'Exemptions apply only to a rule whose installation was verified');
  const { proposal } = chainOf(ledger, exemption.ruleId, rule.generation).approve.evidence;
  requireThat(present(exemption.owner) && present(exemption.grantedAt) && present(exemption.expiresAt) &&
    time(exemption.expiresAt, 'expiresAt') > time(exemption.grantedAt, 'grantedAt') &&
    time(exemption.expiresAt, 'expiresAt') - time(exemption.grantedAt, 'grantedAt') <= proposal.exemptions.maxDays * DAY,
  'An exemption needs an owner and an expiry within ' + proposal.exemptions.maxDays + ' days');
  return true;
}

export function createGroomingPrevention({ engineFor, attestor, now = () => new Date().toISOString() }) {
  async function observe(args, what) {
    try { return await attestor.observe(args); }
    catch (error) {
      if (error instanceof GroomingEvidenceUnavailable) throw blocked('grooming_evidence_unobserved', what + ' is unobserved: ' + error.message +
        '. Configure the project grooming-observation evidence provider and answer the ' + args.purpose + ' purpose; the rule stays below active.');
      throw error;
    }
  }

  // ---- The LE's proposal, recorded as an authenticated Core decision ------------------------

  /** Record the LE's proposal. It is not a ledger event: the PE approves it by decision id. */
  async function recordProposal({ companyId, key, ledger, actor, event }) {
    if (!actor?.roles?.includes('lead-engineer')) throw new AuthorizationError('Only the authenticated LE records a prevention proposal');
    requireThat(present(event.ruleId) && isObject(event.proposal), 'Name the ruleId and its proposal');
    const current = foldLedger(ledger).prevention[event.ruleId];
    const generation = planFor('approve', current).generation;
    const proposal = checkProposal({ ...event.proposal, generation }, { key, ruleId: event.ruleId, generation });
    const { engine } = await engineFor(companyId);
    const proposalDigest = groomingDigest(proposal);
    return engine.recordDecision({ type: PROPOSAL_DECISION_TYPE, status: 'proposed', outcome: 'propose', reason: 'Prevention proposal for rule ' + event.ruleId,
      actor, projectId: key.projectId, idempotencyKey: 'prevention-proposal:' + key.projectId + ':' + event.ruleId + ':' + proposalDigest,
      evidence: [{ kind: PROPOSAL_DECISION_TYPE, projectId: key.projectId, repository: key.repository, ruleId: event.ruleId, generation, proposalDigest, proposal }] });
  }

  async function loadProposal(companyId, key, ruleId, decisionId) {
    const { engine } = await engineFor(companyId);
    const decisions = await engine.listDecisions();
    const row = decisions.find(d => d.id === decisionId);
    const bound = row?.evidence?.find(item => item.kind === PROPOSAL_DECISION_TYPE);
    requireThat(row?.type === PROPOSAL_DECISION_TYPE && row.status === 'proposed' && row.projectId === key.projectId && bound?.repository === key.repository &&
      bound.ruleId === ruleId && !decisions.some(d => d.supersedes === row.id) && row.actor?.roles?.includes('lead-engineer') &&
      groomingDigest(bound.proposal) === bound.proposalDigest, 'The proposal decision is not a current LE proposal for this rule');
    return { proposal: bound.proposal, proposer: { id: row.actor.id, kind: row.actor.kind, executionId: row.actor.executionId ?? 'paperclip-decision:' + row.id }, decisionId: row.id };
  }

  // ---- Stage handlers -------------------------------------------------------------------

  async function approve(ctx) {
    const { evidence, actor, companyId, key } = ctx;
    requireThat(present(evidence.proposalDecisionId) && present(evidence.workRef) && present(evidence.batchId) && digestPattern.test(evidence.approvalSubjectDigest ?? '') &&
      riskLevels.includes(evidence.peRisk), 'Approval names the LE proposal decision, the handoff work reference, batch, approval subject and PE risk');
    if (!actor.roles?.includes('principal-engineer')) throw new AuthorizationError('Only an authenticated PE approves a prevention rule');
    const loaded = await loadProposal(companyId, key, ctx.ruleId, evidence.proposalDecisionId);
    const proposal = checkProposal(loaded.proposal, { key, ruleId: ctx.ruleId, generation: ctx.plan.generation });
    const risk = highestRisk(proposal.risk, evidence.peRisk);
    const human = proposal.humanPeReviewRequired === true || risk === 'high';
    if (human && actor.kind !== 'human') throw new AuthorizationError('Prevention approval needs a human PE: the rule is high risk or the origin requires human review');
    const approvedBy = { id: actor.id, kind: actor.kind, executionId: executionOf(actor, 'approve:' + ctx.ruleId + ':' + ctx.plan.generation) };
    requireThat(approvedBy.id !== loaded.proposer.id && approvedBy.executionId !== loaded.proposer.executionId, 'The PE approval must be independent of the proposer');
    const handoff = ctx.state.handoffs[evidence.workRef];
    requireThat(handoff?.batchId === evidence.batchId && handoff.prevention?.rules.some(row => row.ruleId === ctx.ruleId && row.patternId === proposal.patternId) &&
      handoff.prevention.proposalsDigest === proposal.proposalsDigest && handoff.prevention.decisions.every(d => d.subjectDigest === evidence.approvalSubjectDigest) &&
      handoff.prevention.humanPeReviewRequired === proposal.humanPeReviewRequired,
    'The accepted handoff for batch ' + evidence.batchId + ' does not authorize this rule, proposals digest and approval subject');
    stamp(ctx.at, 'PE approval time', ctx, proposal.preparedAt);
    const expiresAt = expiryOf({ issuedAt: ctx.at, maxAgeDays: resolveGroomingSettings(ctx.state.settings.at(-1)?.to).remediationApprovalMaxAgeDays });
    const approval = { kind: 'prevention-approval', version: 1, projectId: key.projectId, repository: key.repository, ruleId: ctx.ruleId, generation: ctx.plan.generation,
      prev: ctx.plan.prev, proposalDigest: groomingDigest(proposal), proposalDecisionId: loaded.decisionId, patternId: proposal.patternId, decision: 'approve',
      workRef: evidence.workRef, batchId: evidence.batchId, approvalSubjectDigest: evidence.approvalSubjectDigest, peRisk: evidence.peRisk,
      reviewedAt: ctx.at, approvedBy, proposer: loaded.proposer };
    return { evidence: { proposal, approval }, evidenceIds: ['decision:' + loaded.decisionId, 'digest:' + groomingDigest(approval)], at: ctx.at,
      summary: { patternId: proposal.patternId, standardRef: proposal.standardRef, ruleKind: proposal.ruleKind, risk, humanRequired: human, batchId: evidence.batchId,
        workRef: evidence.workRef, approvalSubjectDigest: evidence.approvalSubjectDigest, proposalDigest: approval.proposalDigest,
        approvalExpiresAt: expiresAt, ruleConfigDigest: proposal.files.find(f => f.role === 'rule').digest } };
  }

  function checkInstalledFiles(result, proposal, { atHead }) {
    requireThat(stableJson(sortedFiles(result.files ?? [])) === stableJson(sortedFiles(proposal.files)),
      'The installed files must be exactly the approved rule, fixtures, configuration and CI integration at the merge commit');
    if (atHead) requireThat(result.mergeCommitOnHead === true && GIT_ID.test(result.headSha ?? '') && stableJson(sortedFiles(result.headFiles ?? [])) === stableJson(sortedFiles(proposal.files)),
      'The merge commit must be part of the default branch history and every approved file unchanged at its head');
  }

  async function install(ctx) {
    const { evidence, companyId, key } = ctx;
    const { proposal, approval } = ctx.chain.approve.evidence;
    requireThat(Number.isSafeInteger(evidence.pullNumber), 'Install names the pull request that delivered the rule');
    const risk = ctx.current.risk;
    const handoff = ctx.state.handoffs[approval.workRef];
    requireThat(ctx.state.prBindings[prBindingKey(key.repository, evidence.pullNumber)]?.workRef === approval.workRef,
      'Pull request #' + evidence.pullNumber + ' is not bound to the approved delivery. Only the authorized delivery can install the rule.');
    const binding = handoff?.prevention;
    requireThat(binding?.rules.some(row => row.ruleId === ctx.ruleId && row.patternId === proposal.patternId) && binding.proposalsDigest === proposal.proposalsDigest &&
      binding.risk === risk && binding.humanPeReviewRequired === proposal.humanPeReviewRequired && binding.decisions.length === (risk === 'high' ? 2 : 1) &&
      binding.decisions.every(d => d.subjectDigest === approval.approvalSubjectDigest),
    'The verified handoff must authorize this rule, proposal digest, risk and review mode');
    const observation = await observe({ companyId, projectId: key.projectId, repository: key.repository, purpose: OBSERVATION_PURPOSES.preventionInstall,
      subject: { ruleId: ctx.ruleId, generation: ctx.plan.generation, pullNumber: evidence.pullNumber, proposalDigest: approval.proposalDigest, files: sortedFiles(proposal.files) } },
    'install of ' + ctx.ruleId);
    const seen = observation.result;
    requireThat(seen.merged === true && GIT_ID.test(seen.mergeCommitSha ?? '') && present(seen.evidenceRef) && isObject(seen.installedBy) && present(seen.installedBy.id) &&
      present(seen.installedBy.executionId), 'The install observation must bind the actual merged pull request and merge commit, and its author');
    requireThat(seen.installedBy.id !== approval.approvedBy.id, 'The approving PE cannot be the author of the installing pull request');
    stamp(seen.mergedAt, 'merge time', ctx, ctx.current.lastEvidenceAt);
    stamp(seen.observedAt, 'observation time', ctx, seen.mergedAt);
    requireThat(!expired(ctx.current.approvalExpiresAt, seen.mergedAt), 'The PE approval did not cover the merge time. Reapprove the rule.');
    checkInstalledFiles(seen, proposal, { atHead: true });
    const doc = { kind: 'prevention-install', version: 1, ruleId: ctx.ruleId, generation: ctx.plan.generation, prev: ctx.plan.prev, proposalDigest: approval.proposalDigest,
      pullNumber: evidence.pullNumber, workRef: approval.workRef, merged: true, mergeCommitSha: seen.mergeCommitSha, mergedAt: seen.mergedAt, observedAt: seen.observedAt,
      evidenceRef: seen.evidenceRef, installedBy: seen.installedBy, files: sortedFiles(seen.files), headSha: seen.headSha,
      observation: { providerId: observation.receipt.providerId, receiptId: observation.receipt.id, digest: observation.receipt.digest, issuedAt: observation.receipt.issuedAt } };
    return { evidence: { install: doc }, evidenceIds: ['merge:' + key.repository + '#' + evidence.pullNumber, 'commit:' + seen.mergeCommitSha], at: seen.observedAt,
      summary: { installCommitSha: seen.mergeCommitSha, pullNumber: evidence.pullNumber, workRef: approval.workRef } };
  }

  async function ciVerify(ctx) {
    const { companyId, key } = ctx;
    const { proposal } = ctx.chain.approve.evidence;
    const { install: installed } = ctx.chain.install.evidence;
    const observation = await observe({ companyId, projectId: key.projectId, repository: key.repository, purpose: OBSERVATION_PURPOSES.preventionCi,
      subject: { ruleId: ctx.ruleId, generation: ctx.plan.generation, installCommitSha: installed.mergeCommitSha, checkName: proposal.ci.checkName, branch: proposal.ci.branch,
        violating: proposal.samples.violating.map(s => s.id), correct: proposal.samples.correct.map(s => s.id), maxExemptionDays: proposal.exemptions.maxDays } },
    'CI controls of ' + ctx.ruleId);
    const doc = observation.result;
    requireThat(doc.installCommitSha === installed.mergeCommitSha && doc.checkName === proposal.ci.checkName && present(doc.evidenceRef), 'The CI observation is for another commit or check');
    stamp(doc.observedAt, 'CI observation time', ctx, ctx.current.lastEvidenceAt);
    const protection = doc.protection;
    requireThat(isObject(protection) && protection.branch === proposal.ci.branch && Array.isArray(protection.requiredChecks) && protection.requiredChecks.includes(proposal.ci.checkName) &&
      protection.enforceAdmins === true && Array.isArray(protection.bypassActors) && protection.bypassActors.length === 0,
    'The check must be required on ' + proposal.ci.branch + ' for everyone, with no bypass actors');
    const runs = doc.runs ?? {};
    const names = ['block', 'pass', 'exempt', 'rollback'];
    for (const name of names) requireThat(isObject(runs[name]) && present(runs[name].runId) && GIT_ID.test(runs[name].headSha ?? ''), 'Observe the ' + name + ' CI run');
    requireThat(new Set(names.map(n => runs[n].runId)).size === names.length, 'Each CI probe needs its own run');
    const expected = proposal.samples.violating.flatMap(s => s.expect.map(x => ({ ...x, path: s.path })));
    requireThat(runs.block.conclusion === 'failure' && runs.block.mergeBlocked === true && Array.isArray(runs.block.diagnostics) && expected.every(x => runs.block.diagnostics.some(d => sameDiagnostic(x, d))),
      'CI must fail and block the merge when the violating sample is introduced, reporting the expected diagnostics');
    requireThat(runs.pass.conclusion === 'success' && runs.pass.mergeBlocked === false && Array.isArray(runs.pass.diagnostics) && runs.pass.diagnostics.length === 0,
      'CI must pass the correct samples without diagnostics');
    const ex = runs.exempt;
    requireThat(ex.conclusion === 'success' && present(ex.exemptionId) && present(ex.owner) && time(ex.expiresAt, 'exemption expiresAt') > time(doc.observedAt, 'observedAt') &&
      time(ex.expiresAt, 'exemption expiresAt') - time(ex.grantedAt, 'exemption grantedAt') <= proposal.exemptions.maxDays * DAY,
    'An exempted occurrence must pass CI under a ledger exemption with an owner and an expiry within ' + proposal.exemptions.maxDays + ' days');
    requireThat(runs.rollback.conclusion === 'success' && runs.rollback.revertedCommitSha === installed.mergeCommitSha,
      'The rollback rehearsal must revert the installed commit and leave CI passing');
    const ci = { ...doc, kind: 'prevention-ci', version: 1, ruleId: ctx.ruleId, generation: ctx.plan.generation, prev: ctx.plan.prev,
      observation: { providerId: observation.receipt.providerId, receiptId: observation.receipt.id, digest: observation.receipt.digest, issuedAt: observation.receipt.issuedAt } };
    return { evidence: { ci }, evidenceIds: names.map(n => 'run:' + runs[n].runId), at: doc.observedAt, summary: { ciObservedAt: doc.observedAt } };
  }

  async function validate(ctx) {
    const { companyId, key } = ctx;
    const { proposal } = ctx.chain.approve.evidence;
    const { install: installed } = ctx.chain.install.evidence;
    const ruleFile = proposal.files.find(f => f.role === 'rule');
    const observation = await observe({ companyId, projectId: key.projectId, repository: key.repository, purpose: OBSERVATION_PURPOSES.preventionScan,
      subject: { ruleId: ctx.ruleId, generation: ctx.plan.generation, installCommitSha: installed.mergeCommitSha, adapter: proposal.scanner.adapter, ruleConfigDigest: ruleFile.digest } },
    'scan of ' + ctx.ruleId);
    const doc = observation.result;
    requireThat(doc.installCommitSha === installed.mergeCommitSha && doc.adapter?.id === proposal.scanner.adapter && doc.ruleConfigDigest === ruleFile.digest && present(doc.evidenceRef),
      'The scan report is for another commit, scanner or rule configuration');
    stamp(doc.observedAt, 'scan observation time', ctx, ctx.current.lastEvidenceAt);
    const results = doc.results;
    requireThat(isObject(results) && Array.isArray(results.violating) && Array.isArray(results.correct), 'The scan report lists violating and correct sample results');
    for (const sample of proposal.samples.violating) {
      const row = results.violating.find(r => r.id === sample.id);
      const expected = sample.expect.map(x => ({ ...x, path: sample.path }));
      requireThat(row && Array.isArray(row.diagnostics) && expected.every(x => row.diagnostics.some(d => sameDiagnostic(x, d))) &&
        row.diagnostics.every(d => expected.some(x => sameDiagnostic(x, d))), 'The rule must hit violating sample ' + sample.id + ' with exactly the expected diagnostics');
    }
    for (const sample of proposal.samples.correct) {
      const row = results.correct.find(r => r.id === sample.id);
      requireThat(row && Array.isArray(row.diagnostics) && row.diagnostics.length === 0, 'The rule must not flag correct sample ' + sample.id);
    }
    const baseline = doc.baseline;
    requireThat(isObject(baseline) && Array.isArray(baseline.scope) && baseline.scope.length > 0 && Number.isSafeInteger(baseline.filesScanned) && baseline.filesScanned > 0 &&
      baseline.unexpected === 0 && present(baseline.evidenceRef), 'Scan the scoped baseline and resolve every unexpected match before activation');
    // Re-run the installed rule when the host has the scanner. The provider report must agree.
    const adapter = scannerAdapter(proposal.scanner.adapter);
    let rerun = false;
    if (adapter) {
      requireThat(typeof doc.ruleText === 'string' && groomingDigest(doc.ruleText) === ruleFile.digest,
        'The scan observation must carry the installed rule file so the host can re-run it');
      const local = validateRule({ adapter, ruleText: doc.ruleText, violating: proposal.samples.violating, correct: proposal.samples.correct });
      requireThat(local.passed, 'The installed rule does not hit the violating samples or flags a correct sample when run by the host');
      for (const row of local.violating) {
        const reported = results.violating.find(r => r.id === row.id).diagnostics.map(diagKey).sort();
        requireThat(stableJson(reported) === stableJson(row.diagnostics.map(diagKey).sort()), 'The scan report disagrees with the host run for sample ' + row.id);
      }
      rerun = true;
    }
    const { ruleText: _ruleText, ...stored } = doc;
    const scan = { ...stored, kind: 'prevention-scan', version: 1, ruleId: ctx.ruleId, generation: ctx.plan.generation, prev: ctx.plan.prev,
      observation: { providerId: observation.receipt.providerId, receiptId: observation.receipt.id, digest: observation.receipt.digest, issuedAt: observation.receipt.issuedAt } };
    return { evidence: { scan }, evidenceIds: ['scan:' + doc.evidenceRef, 'baseline:' + baseline.evidenceRef], at: doc.observedAt,
      summary: { scanObservedAt: doc.observedAt, hostRerun: rerun, scanner: proposal.scanner.adapter } };
  }

  /** The install, observed again at the default branch head, for acceptance and for reliance. */
  async function reobserveInstall({ companyId, key, ruleId, generation, proposal, approval, installed }) {
    const observation = await observe({ companyId, projectId: key.projectId, repository: key.repository, purpose: OBSERVATION_PURPOSES.preventionInstall,
      subject: { ruleId, generation, pullNumber: installed.pullNumber, proposalDigest: approval.proposalDigest, files: sortedFiles(proposal.files) } }, 'current install of ' + ruleId);
    const seen = observation.result;
    requireThat(seen.merged === true && seen.mergeCommitSha === installed.mergeCommitSha, 'The rule was installed by another commit than the one verified');
    checkInstalledFiles(seen, proposal, { atHead: true });
    return seen;
  }

  async function accept(ctx) {
    const { evidence, actor, companyId, key } = ctx;
    const { proposal, approval } = ctx.chain.approve.evidence;
    const { install: installed } = ctx.chain.install.evidence;
    if (!actor.roles?.includes('principal-engineer')) throw new AuthorizationError('Only an authenticated PE accepts a prevention rule');
    if (ctx.current.humanRequired === true && actor.kind !== 'human') throw new AuthorizationError('Prevention acceptance needs a human PE: the rule is high risk or the origin requires human review');
    requireThat(present(evidence.evidenceRef) && isObject(evidence.checks) && acceptanceChecks.every(k => evidence.checks[k] === true) &&
      Object.keys(evidence.checks).length === acceptanceChecks.length, 'The PE must confirm each control: ' + acceptanceChecks.join(', ') + ' (and name evidenceRef)');
    const executionId = executionOf(actor, 'accept:' + ctx.ruleId + ':' + ctx.plan.generation);
    requireThat(![approval.proposer.id, installed.installedBy.id].includes(actor.id) &&
      ![approval.proposer.executionId, approval.approvedBy.executionId, installed.installedBy.executionId].includes(executionId),
    'The acceptance must come from a PE and a fresh execution independent of the proposer, the approval and the installing author');
    stamp(ctx.at, 'PE acceptance time', ctx, ctx.current.lastEvidenceAt);
    requireThat(!expired(ctx.current.approvalExpiresAt, ctx.now), 'The PE approval expired before activation. Reapprove the rule.');
    await reobserveInstall({ companyId, key, ruleId: ctx.ruleId, generation: ctx.plan.generation, proposal, approval, installed });
    const acceptance = { kind: 'prevention-acceptance', version: 1, ruleId: ctx.ruleId, generation: ctx.plan.generation, prev: ctx.plan.prev,
      installCommitSha: installed.mergeCommitSha, ruleConfigDigest: ctx.current.ruleConfigDigest, checks: evidence.checks, evidenceRef: evidence.evidenceRef,
      reviewedAt: ctx.at, acceptedBy: { id: actor.id, kind: actor.kind, executionId } };
    return { evidence: { acceptance }, evidenceIds: ['digest:' + groomingDigest(acceptance)], at: ctx.at, summary: { acceptedBy: actor.id, activatedAt: ctx.at } };
  }

  function disposition(ctx) {
    const { evidence, actor } = ctx;
    if (!actor.roles?.includes('principal-engineer')) throw new AuthorizationError('Only an authenticated PE records a prevention disposition');
    requireThat(present(evidence.reason) && present(evidence.owner) && present(evidence.evidenceRef), 'The disposition needs its reason, owner and evidence');
    if (['decline', 'defer'].includes(ctx.transition)) requireThat(present(evidence.revisitCondition), 'A ' + ctx.transition + ' records the condition for revisiting it');
    if (ctx.transition === 'rollback') requireThat(present(evidence.revertRef), 'A rollback names the revert it applied');
    stamp(ctx.at, 'PE disposition time', ctx, ctx.current?.lastEvidenceAt);
    const doc = { kind: 'prevention-disposition', version: 1, ruleId: ctx.ruleId, generation: ctx.plan.generation, prev: ctx.plan.prev, action: ctx.transition,
      reason: evidence.reason, owner: evidence.owner, evidenceRef: evidence.evidenceRef, ...(evidence.revisitCondition && { revisitCondition: evidence.revisitCondition }),
      ...(evidence.revertRef && { revertRef: evidence.revertRef }), reviewedAt: ctx.at, reviewedBy: { id: actor.id, kind: actor.kind, executionId: executionOf(actor, ctx.transition + ':' + ctx.ruleId) } };
    return { evidence: { disposition: doc }, evidenceIds: ['digest:' + groomingDigest(doc)], at: ctx.at,
      summary: { dispositionReason: doc.reason, dispositionOwner: doc.owner, revisitCondition: doc.revisitCondition } };
  }

  const handlers = { approve, install, 'ci-verify': ciVerify, validate, accept, rollback: disposition, reopen: disposition, decline: disposition, defer: disposition };
  const requiresChain = { install: ['approve'], 'ci-verify': ['approve', 'install'], validate: ['approve', 'install'], accept: ['approve', 'install'] };

  /**
   * Verify one prevention-status event against the staged ledger and return the event to append,
   * rebuilt from verified evidence. Replaying the same evidence returns the stored event.
   * event: { type: 'prevention-status', ruleId, transition, evidence, at }
   */
  async function prepareEvent({ companyId, key, ledger, event, actor }) {
    requireThat(isObject(event) && event.type === 'prevention-status' && present(event.ruleId), 'A prevention event needs a ruleId');
    if (!present(event.transition) || !isObject(event.evidence) || event.record !== undefined || event.status !== undefined)
      blocked('prevention_unverified', 'A bare prevention status cannot be recorded. Submit a lifecycle transition (' + preventionTransitionNames.join(', ') + ') with its evidence; only a rule that passed every stage becomes active.');
    const { ruleId, transition, evidence } = event;
    requireThat(Object.hasOwn(handlers, transition), 'Unknown prevention transition ' + transition);
    const replay = preventionEvents(ledger, ruleId).find(e => e.record.transition === transition && e.record.callerDigest === groomingDigest({ transition, evidence }));
    if (replay) return { ...replay, at: event.at };
    const state = foldLedger(ledger);
    const current = state.prevention[ruleId];
    const plan = planFor(transition, current);
    const chain = plan.continuing ? chainOf(ledger, ruleId, plan.generation) : {};
    for (const needed of requiresChain[transition] ?? []) requireThat(chain[needed], 'Missing verified ' + needed + ' stage for ' + ruleId);
    const ctx = { companyId, key, ledger, state, ruleId, transition, evidence, actor, now: now(), at: event.at, plan, chain, current };
    const built = await handlers[transition](ctx);
    // One piece of evidence serves one rule: runs, merges and decisions cannot be reused anywhere in the ledger.
    const used = new Set(ledger.events.filter(e => e.type === 'prevention-status').flatMap(e => e.record?.evidenceIds ?? []));
    const reused = built.evidenceIds.find(id => used.has(id));
    requireThat(!reused, 'Evidence ' + reused + ' was already used by the ledger. Replayed evidence is refused.');
    const to = preventionTransitions[transition].to;
    const record = { kind: 'prevention-lifecycle', version: 1, ruleId, projectId: ledger.projectId, repository: ledger.repository,
      transition, from: plan.from, to, generation: plan.generation, sequence: plan.sequence, prev: plan.prev, evidenceDigest: groomingDigest(built.evidence),
      callerDigest: groomingDigest({ transition, evidence }), evidenceIds: built.evidenceIds, evidence: built.evidence,
      summary: { ...built.summary, lastEvidenceAt: built.at } };
    const prepared = { type: 'prevention-status', eventId: 'prevention:' + ruleId + ':' + plan.generation + ':' + plan.sequence + ':' + transition, at: event.at, ruleId, record };
    foldLedger({ ...ledger, revision: ledger.revision + 1, events: [...ledger.events, { ...prepared, revision: ledger.revision + 1 }] });
    return prepared;
  }

  /**
   * Re-verify a rule before relying on it: the chain links, the approval's age and the install
   * observed again at the default branch head. Returns { active, reasons }.
   */
  async function verifyRecord({ companyId, key, ledger, ruleId }) {
    const current = foldLedger(ledger).prevention[ruleId];
    if (!current) return { active: false, reasons: ['No record for ' + ruleId] };
    if (!current.verified) return { active: false, reasons: ['Legacy record: no verified lifecycle evidence'] };
    if (current.status !== 'active') return { active: false, reasons: ['Rule is ' + current.status] };
    const reasons = [];
    const check = async (label, fn) => { try { await fn(); } catch (error) { reasons.push(label + ': ' + error.message); } };
    const chain = chainOf(ledger, ruleId, current.generation);
    let prev = null;
    for (const e of preventionEvents(ledger, ruleId).filter(item => item.record.generation === current.generation).sort((a, b) => a.record.sequence - b.record.sequence))
      await check('chain ' + e.record.transition, () => { requireThat(e.record.sequence === 1 ? e.record.prev === (current.previousGenerations?.at(-1)?.chainDigest ?? null) : e.record.prev === prev, 'broken chain link'); prev = groomingDigest(e.record); });
    await check('approval age', () => requireThat(!expired(current.approvalExpiresAt, now()), 'approval expired'));
    await check('installed', () => reobserveInstall({ companyId, key, ruleId, generation: current.generation, proposal: chain.approve.evidence.proposal,
      approval: chain.approve.evidence.approval, installed: chain.install.evidence.install }));
    return { active: reasons.length === 0, reasons };
  }

  return { prepareEvent, recordProposal, verifyRecord, checkPreventionExemption };
}
