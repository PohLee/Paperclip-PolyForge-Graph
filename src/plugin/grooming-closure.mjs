import { isDeepStrictEqual } from 'node:util';
import { groomingKernel } from './trusted-pack-adapters.mjs';
import { AuthorizationError } from './auth-error.mjs';
import { GroomingEvidenceUnavailable } from './grooming-evidence.mjs';
import { OBSERVATION_PURPOSES } from './grooming-closure-observation.mjs';

// Actual delivery and independent closure of grooming findings on Graph (Stacks PR #38,
// docs/grooming-closure.md). A finding is fixed only when three independent facts exist:
//   1. the verification run that carries its accepted handoff reached its merge request with a
//      G5 decision the human owner made on the exact manifest and head,
//   2. the project's evidence provider signed the observation that exactly this PR, head and
//      merge commit merged, and
//   3. an authenticated PE who authored none of the work closed that receipt.
// Nothing a recording actor writes is a delivery or a closure. The receipt is rebuilt here from
// Core records and the signed observation; the closure keeps the PE's own checks but binds the
// reviewer to the authenticated actor and the receipts to the ledger. The pure rules mirror
// runtime/grooming-closure.mjs, which Graph does not bundle.

const {
  GroomingBlocked, requireThat, present, isObject, stableJson, groomingDigest, time, foldLedger, prBindingKey,
  closureKinds, deliveryReceiptKinds, recordableFindingStatuses, checkClosure, validateGroomingHandoff, verifyHandoffSource, GROOMING_WORKFLOW,
  maintenanceAdmissionReceipt, checkMaintenanceAdmissionReceipt, isStandaloneMaintenance,
  standaloneMaintenanceAdmission, checkStandaloneMaintenanceAdmission,
} = groomingKernel;

export const MERGE_RECEIPT_KIND = 'grooming-delivery-merge-receipt';
export const CLOSURE_KIND = 'grooming-finding-closure';
export const DELIVERY_ROUTES = Object.freeze(['verification', 'maintenance-contracted', 'maintenance-standalone']);
export const DELIVERY_VERIFICATION_VERSIONS = Object.freeze(['0.1.9', '0.1.10', '0.1.11', '0.1.12', '0.1.13']);
export const provableDestinations = Object.freeze(['verification', 'maintenance-change']);
const GIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sortedUnique = values => [...new Set(values.filter(Boolean))].sort();
const hold = (code, message, details) => new GroomingBlocked(code, message, details);
const artifactOf = (run, nodeId, kind) => {
  const state = run?.nodeStates?.[nodeId];
  return state?.status === 'completed' ? state.attempts?.at(-1)?.output?.adlcProductMethods?.[kind] : undefined;
};

/** The explicit hold for work whose delivery chain Graph cannot prove. */
export function unprovenRoute(destination, reason) {
  return hold('grooming_delivery_route_unproven', reason ?? ('Work handed to ' + destination + ' has no provable delivery chain on Graph. ' +
    'Only a verification@0.1.9+ run carrying the verification handoff, or a maintenance-change run admitted into one, reaches a merge request this host can check. ' +
    'Hand the batch off to verification or maintenance-change, or hold the finding open.'), { destination, remedy: 'hold' });
}

export const deliveryEventId = (record, findingId) => 'grooming-delivery:' + record.verificationRunId + ':' + findingId;
export const closureEventId = closure => 'grooming-closure:' + groomingDigest(closure);

/** The subject fields the host derives. A receipt must repeat every one of them. */
export const sameSubject = (record, subject) => stableJson(Object.fromEntries(Object.keys(subject).map(key => [key, record[key]]))) === stableJson(subject);

/** The provider's dated observation of the actual merge, checked before any local fact. */
export function checkMergeObservation(observed, { now }) {
  requireThat(isObject(observed) && observed.merged === true && GIT_ID.test(observed.mergeCommitSha ?? '') && GIT_ID.test(observed.mergedHeadSha ?? '') &&
    present(observed.evidenceRef), 'Delivery needs a dated observation of the actual merged PR, head and merge commit');
  const mergedAt = time(observed.mergedAt, 'mergedAt'), observedAt = time(observed.observedAt, 'observedAt');
  requireThat(mergedAt <= observedAt && observedAt <= time(now, 'now'), 'The merge observation is not between the merge and now');
}

/** Group coverage: every approved member, once, in approved order, in the approved revision. */
export function checkGroupReceipts(receipts, handoff, closure) {
  const members = [...handoff.delivery.deliveryGroupMembers].sort((a, b) => a.stage - b.stage);
  const ordered = [...receipts].sort((a, b) => a.stage - b.stage);
  requireThat(ordered.length === members.length && members.every((m, i) => ordered[i].memberId === m.memberId && ordered[i].repository === m.repository),
    'A delivery group closes only when every approved member merged, in stage order');
  const revision = handoff.delivery.groupRevision ?? handoff.revision;
  requireThat(ordered.every(r => r.groupRevision === revision), 'Every receipt must belong to the approved group revision');
  for (let i = 1; i < ordered.length; i++)
    requireThat(time(ordered[i].mergedAt, 'mergedAt') >= time(ordered[i - 1].mergedAt, 'mergedAt'), 'Group members merged out of stage order');
  if (members.length === 1) return;
  const end = closure.groupEndToEnd;
  requireThat(isObject(end) && end.verified === true && present(end.evidenceRef) &&
    time(end.verifiedAt, 'groupEndToEnd.verifiedAt') >= time(ordered.at(-1).mergedAt, 'mergedAt') && time(end.verifiedAt, 'groupEndToEnd.verifiedAt') <= time(closure.reviewedAt, 'reviewedAt'),
  'A delivery group closes only with end-to-end verification after the last merge: groupEndToEnd { verified, evidenceRef, verifiedAt }');
}

/** Closure facts that depend on the recorded receipts rather than on the closure alone. */
export function checkClosureAgainstReceipts(closure, receipts, { finding, now }) {
  const last = receipts.reduce((a, b) => (time(b.mergedAt, 'mergedAt') >= time(a.mergedAt, 'mergedAt') ? b : a));
  const reviewedAt = time(closure.reviewedAt, 'reviewedAt');
  const window = closure.observationWindow;
  requireThat(closure.deliveredRevision === last.mergeCommitSha && closure.verificationRef === last.verificationRunId &&
    receipts.every(r => time(r.observedAt, 'observedAt') <= reviewedAt) && reviewedAt <= time(now, 'now') &&
    ['originalCheckRef', 'regressionsRef', 'compatibilityRef'].every(field => present(closure[field])) &&
    closure.originalCheck === 'pass' && closure.regressions === 'pass' && closure.compatibility === 'pass' &&
    closure.workaroundStillPrimary === false && closure.observationWindowElapsed === true &&
    present(window?.evidenceRef) && (window.status === 'not-required' || (window.status === 'elapsed' &&
      time(last.mergedAt, 'mergedAt') <= time(window.endedAt, 'observation window endedAt') && time(window.endedAt, 'observation window endedAt') <= reviewedAt)),
  'Closure must identify the delivered revision and include passing recheck, regression, compatibility and observation evidence');
  if (window.status === 'elapsed')
    requireThat(window.startedAt !== undefined && time(window.startedAt, 'observation window startedAt') >= time(last.mergedAt, 'mergedAt') &&
      time(window.startedAt, 'observation window startedAt') <= time(window.endedAt, 'observation window endedAt'),
    'The observation window starts at or after the last merge');
  if (finding?.category === 'workaround')
    requireThat(isObject(closure.workaround) && closure.workaround.removed === true && closure.workaround.replacementVerified === true && present(closure.workaround.evidenceRef),
      'A workaround closes only with proof that the cause is fixed at its owner and the bypass was removed');
}

export function createGroomingClosure({ engineFor, attestor, resolvePeReceipt, authorsOf, now = () => new Date().toISOString() }) {
  const unobserved = (what, error) => hold('grooming_evidence_unobserved', what + ' is unobserved: ' + error.message +
    '. Configure the project grooming-observation evidence provider and answer the ' + what + ' purpose; the finding stays open.', { remedy: 'hold' });
  async function observe(args, what) {
    try { return await attestor.observe(args); }
    catch (error) {
      if (error instanceof GroomingEvidenceUnavailable) throw unobserved(what, error);
      throw error;
    }
  }

  const decisionRow = (decisions, id) => decisions.find(row => row.id === id);
  const superseded = (decisions, row) => decisions.some(other => other.supersedes === row.id);
  const humanOwner = actor => actor?.kind === 'human' && actor.roles?.includes('human-owner');

  /** The source run's recorded approvals the handoff names must still be the decided, unsuperseded decisions. */
  function verifySourceApprovals(decisions, handoff) {
    for (const approval of handoff.authority.decisions) {
      const id = approval.id.slice(0, -(handoff.delivery.batchId.length + 1));
      const row = decisionRow(decisions, id);
      requireThat(row && ['approve-remedy', 'owner-approval'].includes(row.nodeId) && row.status === 'decided' && !superseded(decisions, row),
        'The source run has no current approval ' + id);
      if (row.nodeId === 'owner-approval') requireThat(humanOwner(row.actor), 'The owner approval ' + id + ' must be the human owner\'s');
      else requireThat(row.actor?.roles?.includes('principal-engineer') && (!handoff.origin.humanPeReviewRequired || row.actor.kind === 'human'),
        'The remedy approval ' + id + ' must be the principal engineer\'s' + (handoff.origin.humanPeReviewRequired ? ' (a human)' : ''));
    }
  }

  /** The G5 decision of this run, or of the run that issued its carried sync grant, as a human-owner decision. */
  async function ownerG5(engine, run, decisions) {
    const g5 = decisionRow(decisions, run.nodeStates?.g5?.attempts?.at(-1)?.decisionId);
    requireThat(g5?.nodeId === 'g5' && g5.outcome === 'accept' && g5.status === 'decided' && !superseded(decisions, g5) && run.nodeStates.g5.status === 'completed',
      'Delivery needs the completed G5 acceptance of this verification run');
    if (humanOwner(g5.actor)) return g5;
    const grant = run.input.branch_sync?.grant;
    const grantId = run.implementationMerges?.find(m => m.syncAuthorization)?.syncAuthorization?.grantId;
    if (grant && grantId === grant.id) {
      const source = await engine.getRun(grant.sourceRun);
      const sourceDecisions = source ? await engine.listDecisions({ runId: source.id }) : [];
      const sourceG5 = source && decisionRow(sourceDecisions, source.nodeStates?.g5?.attempts?.at(-1)?.decisionId);
      if (sourceG5?.outcome === 'accept' && sourceG5.status === 'decided' && !superseded(sourceDecisions, sourceG5) && humanOwner(sourceG5.actor)) return g5;
    }
    throw hold('grooming_g5_owner_missing', 'Delivery needs a G5 decision signed by the human owner on the exact verification manifest and head, or the human owner\'s clean-sync grant behind it', { remedy: 'hold' });
  }

  /**
   * Everything the host can prove about a verification run that carries grooming work, on every
   * route Graph can follow. It reads Core records only; the merge itself is observed separately.
   */
  async function deliveryFacts({ companyId, key, ledger, runId }) {
    const { engine } = await engineFor(companyId);
    const run = await engine.getRun(runId);
    requireThat(run && run.packId === 'adlc' && run.input?.paperclipCompanyId === companyId && run.graph?.id === 'verification' &&
      DELIVERY_VERIFICATION_VERSIONS.includes(run.graph.version) && isObject(run.input?.grooming_handoff),
    'Delivery needs a verification@0.1.9+ run of this company that carries its grooming handoff');
    const request = artifactOf(run, 'request-merge', 'implementation_merge_request');
    const requestAttempt = run.nodeStates['request-merge']?.attempts?.at(-1);
    requireThat(request && requestAttempt && !['failed', 'cancelled', 'stopped', 'rework_required'].includes(run.status),
      'Delivery needs a completed local verification merge request that carries its grooming handoff');
    let handoff;
    try { handoff = validateGroomingHandoff(run.input.grooming_handoff); }
    catch { throw hold('grooming_handoff_missing', 'The run carries no valid grooming_handoff'); }
    const standalone = run.input.standalone_maintenance_admission;
    const receipt = run.input.maintenance_admission_receipt;
    const destination = handoff.delivery.destination;
    if (standalone !== undefined) requireThat(receipt && ['0.1.12', '0.1.13'].includes(run.graph.version) && !run.input.contract_merge_receipt,
      'Standalone delivery requires its maintenance receipt and verification@0.1.12+ without a contract merge receipt');
    if (receipt !== undefined) requireThat(destination === 'maintenance-change', 'Maintenance delivery needs a maintenance handoff');
    if (receipt === undefined && destination !== 'verification') throw unprovenRoute(destination);
    const route = receipt === undefined ? 'verification' : standalone === undefined ? 'maintenance-contracted' : 'maintenance-standalone';
    const decisions = await engine.listDecisions({ runId: run.id });

    // The accepted handoff: the source run recorded this exact handoff, the ledger holds it and its receipt.
    const source = await engine.getRun(handoff.origin.sourceRunId);
    requireThat(source && source.packId === 'adlc' && source.graph?.id === GROOMING_WORKFLOW && source.input?.paperclipCompanyId === companyId,
      'The source codebase-grooming run is not available on this host');
    const units = artifactOf(source, 'handoff', 'grooming_handoffs')?.units ?? [];
    const verified = verifyHandoffSource({ handoff, source: { graphId: GROOMING_WORKFLOW, runId: source.id, units }, ledger, destination, now: now() });
    const { workRef, state: ledgerState } = verified;
    requireThat(ledger.projectId === key.projectId && ledger.repository === key.repository, 'The ledger belongs to another project or repository');
    requireThat(ledgerState.handoffs[workRef]?.receipts?.some(r => r.runId === run.id),
      'Delivery needs the ledger receipt of this run accepting the handoff');
    const pr = run.input.pr_head;
    requireThat(isObject(pr) && String(pr.repository).toLowerCase() === key.repository && Number.isSafeInteger(pr.pullNumber) && GIT_ID.test(pr.headSha ?? ''),
      'The run has no pull request head in the project repository');
    const binding = ledgerState.prBindings[prBindingKey(pr.repository, pr.pullNumber)];
    requireThat(binding?.workRef === workRef && binding.handoffId === handoff.id, 'Delivery needs the accepted handoff and its bound PR');
    const member = handoff.delivery.deliveryGroupMembers.find(m => m.memberId === binding.memberId);
    requireThat(member && member.repository === pr.repository, 'The bound PR must belong to an approved delivery member');
    const findingIds = sortedUnique(handoff.origin.subjectIds);
    requireThat(findingIds.length === handoff.origin.subjectIds.length && findingIds.every(id => {
      const finding = ledgerState.findings[id];
      return isObject(finding) && ['confirmed', 'reopened'].includes(finding.status) && present(finding.runId) && present(finding.decision?.by);
    }), 'Delivery needs the PE-confirmed findings approved in the accepted handoff');
    verifySourceApprovals(await engine.listDecisions({ runId: source.id }), handoff);

    // G5, manifest and merge request bind the same head, decision and manifest.
    const g5 = await ownerG5(engine, run, decisions);
    const manifest = artifactOf(run, 'verify-head', 'verification_manifest');
    requireThat(manifest?.checkoutSha === pr.headSha && request.runId === run.id && request.decisionId === g5.id && request.repository === pr.repository &&
      request.pullNumber === pr.pullNumber && request.headSha === pr.headSha && request.manifest?.id === manifest.id && request.manifest?.revisionId === manifest.version,
    'The completed merge request must bind the G5 decision, Verification manifest and exact head');
    const pins = run.input.contract_pins;
    if (standalone === undefined)
      requireThat(Array.isArray(pins) && pins.length > 0, 'Delivery of contracted work needs the product and technical contract pins verified at G5');
    else requireThat(Array.isArray(pins) && !pins.length, 'Standalone delivery requires an empty contract inventory');

    // Reconstruct the admissions from Core before asking the provider about the actual merge.
    let maintenance = null;
    if (receipt !== undefined) {
      maintenance = typeof receipt?.maintenanceRunId === 'string' ? await engine.getRun(receipt.maintenanceRunId) : null;
      const routed = maintenance && decisionRow(await engine.listDecisions({ runId: maintenance.id }), maintenance.nodeStates?.['verify-maintenance']?.attempts?.at(-1)?.decisionId);
      const admission = maintenance && decisionRow(await engine.listDecisions({ runId: maintenance.id }), receipt.admissionDecisionId);
      requireThat(routed?.outcome === 'verification-requested' && routed.grooming?.verificationRunRef === run.id && admission?.outcome === 'admit' &&
        admission.status === 'decided' && receipt.handoffId === handoff.id && receipt.headSha === pr.headSha,
      'Delivery needs the admitted maintenance run routed to this verification run');
      requireThat(ledgerState.admissions[receipt.receiptId]?.verificationRunId === run.id, 'Delivery needs the accepted maintenance admission and its bound PR');
      const contract = artifactOf(maintenance, 'prepare-maintenance', 'maintenance_contract');
      const candidate = artifactOf(maintenance, 'implement-maintenance', 'maintenance_candidate');
      requireThat(maintenance.input.paperclipCompanyId === companyId && maintenance.input.projectId === key.projectId &&
        isDeepStrictEqual(maintenance.input.grooming_handoff, handoff), 'Maintenance delivery belongs to a different project or handoff');
      checkMaintenanceAdmissionReceipt(receipt, maintenanceAdmissionReceipt({
        maintenanceRun: { graphId: maintenance.graph.id, runId: maintenance.id }, handoff, contract, admission, candidate,
      }), pr);
      requireThat(isStandaloneMaintenance(contract) === (standalone !== undefined), 'The admitted contract selects a different delivery route');
      if (standalone !== undefined) {
        const applicability = admission.grooming?.hostObserved?.contractInventory;
        const change = maintenance.nodeStates['implement-maintenance'].attempts.at(-1).output?.groomingStandalone?.change;
        checkStandaloneMaintenanceAdmission(standalone, standaloneMaintenanceAdmission({ receipt, contract, admission, applicability, change }));
      }
    }

    // The exact-head PE review of this PR, recorded in Core and independent of its author.
    const peReceipt = await resolvePeReceipt(companyId, { handoff, repository: pr.repository, pullNumber: pr.pullNumber, headSha: pr.headSha });
    requireThat(peReceipt, 'Delivery needs the PE review of ' + pr.repository + '#' + pr.pullNumber + ' at ' + pr.headSha);
    const context = artifactOf(run, 'prepare-g5', 'merge_context');
    const mergeAuthor = context?.authorAgentId ?? context?.risk?.authorAgentId;
    requireThat(!mergeAuthor || peReceipt.reviewer.id !== mergeAuthor, 'The PE review of the head must be independent of the PR author');

    const own = run.implementationMerges?.find(m => m.repository === pr.repository && m.pullNumber === pr.pullNumber);
    requireThat(!own || (own.headSha === pr.headSha && own.decisionId === g5.id && own.manifestId === request.manifest.id), 'Graph\'s own merge record names another head, decision or manifest');
    const subject = { kind: MERGE_RECEIPT_KIND, version: 1, route, projectId: handoff.origin.projectId, repository: pr.repository,
      pullNumber: pr.pullNumber, headSha: pr.headSha, decisionId: g5.id, manifestId: request.manifest.id, revisionId: request.manifest.revisionId,
      manifestDigest: groomingDigest(manifest), requestDigest: groomingDigest(request), handoffId: handoff.id, handoffRevision: handoff.revision,
      handoffDigest: groomingDigest(handoff), sourceRunId: handoff.origin.sourceRunId, approvalSubjectDigest: handoff.authority.decisions[0].subjectDigest,
      findingIds, memberId: member.memberId, stage: member.stage, groupRevision: handoff.delivery.groupRevision ?? handoff.revision,
      verificationRunId: run.id, admissionReceiptId: receipt?.receiptId ?? null, contractPinsDigest: groomingDigest(pins),
      ...(standalone !== undefined && { standaloneAdmissionDigest: groomingDigest(standalone) }),
      contractMergeReceiptDigest: run.input.contract_merge_receipt === undefined ? null : groomingDigest(run.input.contract_merge_receipt),
      peReceiptDigest: groomingDigest({ id: peReceipt.id, reviewer: peReceipt.reviewer.id, executionId: peReceipt.executionId, evidenceRef: peReceipt.evidenceRef }) };

    const runs = [run, maintenance].filter(Boolean);
    const authors = new Set([mergeAuthor, ...(await Promise.all(runs.map(r => authorsOf(engine, r)))).flatMap(set => [...set])].filter(Boolean));
    const executions = new Set([g5.actor?.executionId, ...runs.flatMap(r => Object.values(r.nodeStates ?? {}).flatMap(s =>
      (s.attempts ?? []).map(a => a.actor?.executionId)))].filter(Boolean));
    return { subject, route, findingIds, handoff, run, g5, own, requestAt: requestAttempt.at, source,
      humanPeRequired: handoff.origin.humanPeReviewRequired === true,
      authors: [...authors, g5.actor?.id].filter(Boolean), executions: [...executions] };
  }

  // ---- Delivery ---------------------------------------------------------------------------

  /**
   * Observe the actual merge and build the delivery receipt. The caller names only the finding
   * and the verification run; the receipt is never read from the caller.
   */
  async function prepareDelivery({ companyId, key, ledger, event, actor }) {
    requireThat(present(event.findingId) && present(event.runId ?? event.verificationRunId) && event.record === undefined && event.receipt === undefined,
      'Name the finding and the verification run (runId). A delivery receipt is observed, never supplied');
    const runId = event.runId ?? event.verificationRunId;
    const eventId = deliveryEventId({ verificationRunId: runId }, event.findingId);
    const stored = ledger.events.find(e => e.eventId === eventId);
    // A replay of a recorded receipt is a no-op, even after its finding closed.
    if (stored) return { ...stored, at: event.at };
    const facts = await deliveryFacts({ companyId, key, ledger, runId });
    requireThat(facts.findingIds.includes(event.findingId), 'The merge receipt applies only to a finding approved in this run\'s handoff');
    const { subject } = facts;
    requireThat(!ledger.events.some(e => e.type === 'delivery' && deliveryReceiptKinds.includes(e.record?.kind) &&
      e.record.repository === subject.repository && e.record.pullNumber === subject.pullNumber && e.record.verificationRunId !== subject.verificationRunId),
    'This merged pull request already has a delivery receipt');
    const observation = await observe({ companyId, projectId: key.projectId, repository: key.repository, runId,
      purpose: OBSERVATION_PURPOSES.deliveryMerge, subject: { repository: subject.repository, pullNumber: subject.pullNumber, headSha: subject.headSha, verificationRunId: runId,
        handoffId: subject.handoffId, ...(facts.own && { mergeCommitSha: facts.own.mergeCommitSha }) } }, 'merge of ' + subject.repository + '#' + subject.pullNumber);
    const observed = observation.result;
    checkMergeObservation(observed, { now: now() });
    requireThat(observed.mergedHeadSha === subject.headSha, 'The provider merged ' + observed.mergedHeadSha + ', not the verified head ' + subject.headSha);
    requireThat(!facts.own || facts.own.mergeCommitSha === observed.mergeCommitSha, 'The observed merge commit differs from the merge Graph recorded');
    requireThat(time(observed.mergedAt, 'mergedAt') >= time(facts.requestAt, 'merge request completion'), 'The recorded merge predates the completed Verification request');
    const record = { ...subject, merged: true, mergedHeadSha: observed.mergedHeadSha, mergeCommitSha: observed.mergeCommitSha, mergedAt: observed.mergedAt,
      observedAt: observed.observedAt, evidenceRef: observed.evidenceRef,
      observation: { providerId: observation.receipt.providerId, receiptId: observation.receipt.id, digest: observation.receipt.digest, issuedAt: observation.receipt.issuedAt } };
    return { type: 'delivery', eventId, at: event.at, findingId: event.findingId, record };
  }

  // ---- Closure ----------------------------------------------------------------------------

  const closureClaims = ['originalCheck', 'originalCheckRef', 'regressions', 'regressionsRef', 'compatibility', 'compatibilityRef',
    'workaroundStillPrimary', 'observationWindowElapsed', 'observationWindow', 'workaround', 'groupEndToEnd'];

  /** Receipts recorded for this finding since its last reopening, in recorded order. */
  const currentReceipts = (ledger, findingId) => {
    const reopened = ledger.events.findLastIndex(e => e.type === 'finding-status' && e.findingId === findingId && e.status === 'reopened');
    return ledger.events.slice(reopened + 1).filter(e => e.type === 'delivery' && e.findingId === findingId && deliveryReceiptKinds.includes(e.record?.kind)).map(e => e.record);
  };

  async function prepareClosure({ companyId, key, ledger, event, actor }) {
    requireThat(present(event.findingId) && isObject(event.closure), 'Closure needs the finding and the PE\'s own checks');
    const { findingId } = event;
    const roles = actor?.roles ?? [];
    if (!roles.includes('principal-engineer') || !present(actor?.id)) throw new AuthorizationError('Closure must be verified by the authenticated PE');
    const finding = foldLedger(ledger).findings[findingId];
    requireThat(isObject(finding) && present(finding.runId), 'Finding ' + findingId + ' has no recorded grooming finding');
    const receipts = currentReceipts(ledger, findingId);
    if (!receipts.length) {
      const held = await heldDestinations({ companyId, ledger, findingId });
      if (held.length) throw unprovenRoute(held.join(', '));
      throw hold('grooming_delivery_missing', 'Finding ' + findingId + ' has no recorded delivery receipt since it was last reopened. Record the observed merge first; closure stays on hold.', { remedy: 'hold' });
    }
    const cited = event.closure.mergeReceiptDigests ?? receipts.map(record => groomingDigest(record));
    requireThat(Array.isArray(cited) && stableJson([...cited].sort()) === stableJson(receipts.map(r => groomingDigest(r)).sort()),
      'Cite the digest of every delivery receipt recorded for this finding since it was last reopened');
    const last = receipts.reduce((a, b) => (time(b.mergedAt, 'mergedAt') >= time(a.mergedAt, 'mergedAt') ? b : a));
    const reviewedAt = event.closure.reviewedAt ?? event.at;
    const claims = Object.fromEntries(closureClaims.filter(name => event.closure[name] !== undefined).map(name => [name, event.closure[name]]));
    const draft = { kind: CLOSURE_KIND, version: 1, projectId: ledger.projectId, repository: ledger.repository, findingId,
      mergeReceiptDigests: receipts.map(r => groomingDigest(r)), deliveredRevision: last.mergeCommitSha, verificationRef: last.verificationRunId,
      verifiedBy: { id: actor.id, kind: actor.kind, roles: ['principal-engineer'] }, reviewedAt, ...claims };
    draft.executionId = actor.executionId ?? 'paperclip-actor:' + actor.id + ':' + groomingDigest(draft).slice(7, 23);
    const closure = draft;
    // The id is the digest of the PE's closure before the provider's receipt is attached, so the retry of one review is the same event.
    const eventId = closureEventId(closure);
    // A replay of a recorded closure is a no-op, even after the finding moved on.
    const storedClosure = ledger.events.find(e => e.eventId === eventId);
    if (storedClosure) return { ...storedClosure, at: event.at };
    requireThat(finding.status !== 'closed', 'Finding ' + findingId + ' is already closed by another review. Reopen it before closing it again.');
    const facts = await Promise.all(receipts.map(record => deliveryFacts({ companyId, key, ledger, runId: record.verificationRunId })));
    requireThat(facts.every((f, i) => f.findingIds.includes(findingId) && sameSubject(receipts[i], f.subject) && f.subject.handoffId === facts[0].subject.handoffId),
      'Every recorded receipt must still match its approved finding, handoff, G5 and exact PR');
    const { handoff } = facts[0];
    const authors = sortedUnique(facts.flatMap(f => f.authors)), executions = sortedUnique(facts.flatMap(f => f.executions));
    requireThat(!authors.includes(actor.id), 'The PE closing a finding cannot be an author of the work or its G5 decision');
    if (facts[0].humanPeRequired) requireThat(actor.kind === 'human', 'Manual grooming requires a human PE to close the finding');
    requireThat(!executions.includes(closure.executionId), 'The PE review needs a fresh execution, not one that wrote or approved the work');

    // The post-merge facts come from the signed observation. The PE's checks must agree with them.
    const observation = await observe({ companyId, projectId: key.projectId, repository: key.repository, runId: last.verificationRunId,
      purpose: OBSERVATION_PURPOSES.closureObservation, subject: { findingId, deliveredRevision: closure.deliveredRevision, regressionsRef: closure.regressionsRef ?? null,
        mergeCommits: receipts.map(r => r.mergeCommitSha).sort() } }, 'post-merge state of ' + findingId);
    const seen = observation.result;
    requireThat(seen.onMain === true && seen.reverted !== true && seen.regression?.result === 'pass' && seen.regression.ref === closure.regressionsRef &&
      time(seen.observedAt, 'observedAt') >= time(last.observedAt, 'observedAt') && time(seen.observedAt, 'observedAt') <= time(now(), 'now'),
    'The provider did not observe the delivered revision on main with the cited passing regression run');
    const window = closure.observationWindow;
    requireThat(isObject(window) && isDeepStrictEqual(seen.observationWindow, window), 'The observation window must be the one the provider observed');
    if (finding.category === 'workaround' || closure.workaround !== undefined)
      requireThat(seen.workaround?.removed === true && seen.workaround.replacementVerified === true && closure.workaround?.evidenceRef === seen.workaround.evidenceRef,
        'A workaround closes only with the observed removal of the bypass and a verified replacement');
    if (handoff.delivery.deliveryGroupMembers.length > 1)
      requireThat(isDeepStrictEqual(seen.groupEndToEnd, closure.groupEndToEnd), 'Group end-to-end verification must be the one the provider observed');
    closure.postMergeObservation = { providerId: observation.receipt.providerId, receiptId: observation.receipt.id, digest: observation.receipt.digest, issuedAt: observation.receipt.issuedAt };
    if (closure.kind === CLOSURE_KIND) checkGroupReceipts(receipts, handoff, closure);
    checkClosureAgainstReceipts(closure, receipts, { finding, now: now() });
    checkClosure(closure, finding, { ledger, findingId, now: now() });
    return { type: 'finding-status', eventId, at: event.at, findingId, status: 'closed', closure };
  }

  /** Destinations of this finding's handoffs that Graph cannot follow to a merge. */
  async function heldDestinations({ companyId, ledger, findingId }) {
    const finding = foldLedger(ledger).findings[findingId];
    const { engine } = await engineFor(companyId);
    const source = finding?.runId && await engine.getRun(finding.runId);
    const units = source ? artifactOf(source, 'handoff', 'grooming_handoffs')?.units ?? [] : [];
    return [...new Set(units.filter(u => ['handed-off', 'pending'].includes(u.status) && u.handoff?.origin?.subjectIds?.includes(findingId) &&
      u.handoff.origin.projectId === ledger.projectId && !provableDestinations.includes(u.destination)).map(u => u.destination))];
  }

  // ---- Other statuses -----------------------------------------------------------------------

  function prepareFindingStatus({ ledger, event, actor }) {
    requireThat(present(event.findingId) && recordableFindingStatuses.includes(event.status),
      'Use a recorded closure or a recognized hold or reopening status (' + recordableFindingStatuses.join(', ') + ')');
    requireThat(event.status !== 'closed', 'A closure is recorded with its own checks, not as a status');
    const finding = foldLedger(ledger).findings[event.findingId];
    requireThat(isObject(finding) && present(finding.runId), 'Finding ' + event.findingId + ' has no recorded grooming finding');
    requireThat(event.status !== 'reopened' || finding.status === 'closed', 'Only a closed finding can be reopened');
    requireThat(present(event.reason), 'Record why the finding is ' + event.status + ' (reason)');
    const roles = actor?.roles ?? [];
    if (event.status === 'reopened' && !roles.includes('principal-engineer') && !roles.includes('human-owner'))
      throw new AuthorizationError('Only a PE or the human owner reopens a closed finding');
    // A supplied eventId makes a retry a no-op; otherwise the write is bound to the revision it was based on.
    return { type: 'finding-status', eventId: event.eventId ?? 'finding-status:' + event.findingId + ':' + event.status + ':' + ledger.revision, at: event.at,
      findingId: event.findingId, status: event.status, reason: event.reason };
  }

  /** What the host derives for a verification run, without writing: route, subject and holds. */
  async function inspectDelivery({ companyId, key, ledger, runId }) {
    try {
      const facts = await deliveryFacts({ companyId, key, ledger, runId });
      return { route: facts.route, subject: facts.subject, findingIds: facts.findingIds };
    } catch (error) {
      if (error?.code === 'grooming_delivery_route_unproven') return { delivery_unavailable: error.message, code: error.code, remedy: 'hold' };
      return { delivery_unavailable: error.message };
    }
  }

  return { prepareDelivery, prepareClosure, prepareFindingStatus, inspectDelivery, deliveryFacts };
}

export { closureKinds, deliveryReceiptKinds, recordableFindingStatuses };
