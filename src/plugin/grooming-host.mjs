import { createHash, randomUUID } from 'node:crypto';
import { canonical } from '../core/canonical.mjs';
import { groomingKernel } from './trusted-pack-adapters.mjs';
import { createGroomingLedgerStore, createGroomingReminderStore } from './grooming-ledger-store.mjs';
import { projectGitHubAccess } from './project-github.mjs';
import { readProjectMainHead } from './adlc-implementation.mjs';
import { AuthorizationError } from './auth-error.mjs';

// Paperclip host for ADLC codebase-grooming@0.1.0 (docs/codebase-grooming.md in Stacks).
// Every ledger key is resolved from Paperclip and operator configuration, never from the
// caller: a project must belong to the company and its repository is the configured one.
// Revalidation facts are observed here. Nothing a recording actor supplies is a host fact.

const {
  GROOMING_WORKFLOW, MAINTENANCE_WORKFLOW, GroomingBlocked, groomingDigest, foldLedger, dueWork,
  groomingCapabilityMatrix, answerArchitectureOffer, isGroomingGraph, validateGroomingHandoff, checkPrBinding,
  settingsChangeAuthority, exemptionNoticeAt, resolveGroomingSettings,
} = groomingKernel;

export const GROOMING_CAPABILITY_VERSION = '0.1.0';
const repositoryPattern = /^[\w.-]+\/[\w.-]+$/;
const finishedRunStatuses = new Set(['completed', 'cancelled', 'stopped', 'failed']);
const recordableTypes = new Set(['observation', 'exemption', 'delivery', 'finding-status', 'prevention-status']);
const string = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

/**
 * Capabilities this Graph host enables. Maintenance admission and merge delegation stay off
 * until implementation and verification accept maintenance_admission_receipt and the
 * delegated path can resolve grooming_handoff, PE review receipts and protected inputs.
 */
export function graphGroomingCapabilities(observer) {
  const canObserve = typeof observer?.observeBatch === 'function';
  const canReview = canObserve && typeof observer?.resolvePeReceipt === 'function';
  return {
    'grooming-audit': { enabled: true, version: GROOMING_CAPABILITY_VERSION },
    'grooming-remediation': { enabled: true, version: GROOMING_CAPABILITY_VERSION,
      ...(canObserve ? {} : { limits: 'Revalidation holds every batch until a trusted external evidence observer is configured for the project' }) },
    'downstream-grooming-enforcement': { enabled: canReview, version: GROOMING_CAPABILITY_VERSION,
      ...(canReview ? {} : { reason: 'Trusted external observations and exact-head PE receipts are required' }) },
    'architecture-grooming-offer': { enabled: true, version: GROOMING_CAPABILITY_VERSION },
    'maintenance-admission': { enabled: false, version: GROOMING_CAPABILITY_VERSION,
      reason: 'Maintenance admission has not been activated on Graph' },
    'grooming-merge-delegation': { enabled: false, version: GROOMING_CAPABILITY_VERSION,
      reason: 'The Graph G5 path cannot yet resolve grooming_handoff, grooming_pe_review_receipt and protected inputs' },
  };
}

export class GroomingMergeBlocked extends Error {
  constructor(message, details = {}) { super(message); this.code = 'grooming-merge-blocked'; this.details = details; }
}

export function createGroomingHost({ host, engineFor, getStore, hostApiFor, startRun, now = () => new Date().toISOString() }) {
  const ledgers = createGroomingLedgerStore(host.db);
  const reminders = createGroomingReminderStore(host.db);
  // Only host functions can supply observations. Project JSON, tool input and
  // agent-generated artifacts must never enable a trusted evidence provider.
  const observer = host.groomingEvidence;
  const capabilities = graphGroomingCapabilities(observer);
  // In-process tokens prove that an architecture-offer start came from answerOffer.
  const offerStarts = new Map();

  /** Canonical ledger key: a project of this company and its configured repository. */
  async function projectKey(companyId, { projectId, repository } = {}) {
    const id = string(projectId);
    if (!id) throw new GroomingBlocked('grooming_project_missing', 'A grooming ledger needs the Paperclip project of the run');
    if (!await host.projects.get(id, companyId)) throw new AuthorizationError('Paperclip project not found in company');
    const config = await host.config.get(companyId);
    const configured = config?.adlcProjects?.[id]?.repository;
    const trusted = typeof configured === 'string' ? configured
      : (await projectGitHubAccess(host, companyId, id, config)).repository;
    if (typeof trusted !== 'string' || !repositoryPattern.test(trusted)) {
      throw new GroomingBlocked('grooming_project_repository_unknown',
        'Configure the project repository (adlcProjects.' + id + '.repository or a GitHub primary workspace) before grooming');
    }
    if (repository !== undefined && repository !== null && String(repository).toLowerCase() !== trusted.toLowerCase()) {
      throw new AuthorizationError('Grooming repository differs from the configured project repository');
    }
    return { projectId: id, repository: trusted.toLowerCase() };
  }

  async function runs(companyId) {
    const state = await (await getStore(companyId)).read();
    return Object.values(state?.runs ?? {});
  }

  async function activeReviews(companyId, key) {
    const { engine } = await engineFor(companyId);
    const result = [];
    for (const run of await runs(companyId)) {
      const request = run.input?.grooming_request;
      if (run.packId !== 'adlc' || run.graph?.id !== GROOMING_WORKFLOW || finishedRunStatuses.has(run.status) ||
          request?.projectId !== key.projectId || String(request?.repository ?? '').toLowerCase() !== key.repository) continue;
      let next = [];
      try { next = (await engine.getReadyNodes(run.id)).map(node => node.id); } catch { next = []; }
      const nextAction = run.pendingHuman ? 'human decision at ' + run.pendingHuman.nodeId : next.join(', ') || run.status;
      result.push({ runId: run.id, projectId: key.projectId, scope: request.scope ?? { kind: 'full', paths: [], exclusions: [] },
        nextAction, issueId: run.input.paperclipIssueId });
    }
    return result;
  }

  /**
   * Observe revalidation facts for each batch. Decision times come from Core decision records,
   * the current head from the GitHub App. Missing trusted observations of open PRs,
   * flags, experiments or migrations hold the affected batch.
   */
  async function observations(companyId, run, batchIds, { purpose, handoff, pr }) {
    const request = run.input?.grooming_request ?? {};
    const key = await projectKey(companyId, request);
    let currentSha = null, headError = null;
    try { currentSha = await readProjectMainHead(host, companyId, key.projectId, key.repository); }
    catch (error) { headError = error.message; }
    const { engine } = await engineFor(companyId);
    const decisions = await engine.listDecisions({ runId: run.id });
    const superseded = new Set(decisions.map(row => row.supersedes).filter(Boolean));
    const latest = nodeId => decisions.filter(row => row.nodeId === nodeId && row.status === 'decided').at(-1);
    const disposition = latest('report-disposition');
    const remedy = latest('approve-remedy');
    const owner = latest('owner-approval');
    return Promise.all(batchIds.map(async batchId => {
      const rows = [];
      if (disposition) rows.push({ kind: 'finding', id: disposition.id, issuedAt: disposition.at, revoked: superseded.has(disposition.id) });
      const approved = remedy?.grooming?.batches?.find(b => b.batchId === batchId && b.decision === 'approve');
      if (approved) rows.push({ kind: 'remedy', id: remedy.id + ':' + batchId, issuedAt: remedy.at, revoked: superseded.has(remedy.id) });
      const ownerBatch = owner?.grooming?.batches?.find(b => b.batchId === batchId && b.decision === 'approve');
      if (ownerBatch) rows.push({ kind: 'owner', id: owner.id + ':' + batchId, issuedAt: owner.at, revoked: superseded.has(owner.id) });
      const unobservedHead = !currentSha;
      let observed;
      if (currentSha && typeof observer?.observeBatch === 'function') {
        try {
          const result = await observer.observeBatch({ companyId, ...key, runId: run.id, batchId,
            purpose: purpose ?? 'revalidate-approval', baselineSha: request.baselineSha, currentSha, handoff, pr });
          if (result?.batchId === batchId && result.currentSha === currentSha && result.runId === run.id &&
              result.projectId === key.projectId && result.repository === key.repository) observed = result;
        } catch (error) {
          host.logger?.warn?.('Grooming evidence unavailable', { companyId, runId: run.id, batchId, error: error.message });
        }
      }
      return { batchId, facts: {
        ...object(observed?.facts),
        baselineSha: request.baselineSha,
        // Assessment requires a SHA. When the head is unobserved the baseline is restated and the
        // batch is held by the missing external evidence below; currentShaObserved records the gap.
        currentSha: currentSha ?? request.baselineSha,
        currentShaObserved: !unobservedHead,
        decisions: rows,
        externalEvidence: observed?.facts?.externalEvidence ?? { observedAt: now(), complete: false, source: 'paperclip-graph',
          reason: 'No trusted observer for open PRs, flags, experiments, migrations and rollback obligations is configured' +
            (unobservedHead ? '; current main head is unobserved' + (headError ? ' (' + headError + ')' : '') : '') },
      }, group: observed?.group };
    }));
  }

  /** Resolve authenticated PE and owner decisions recorded through grooming-settings-decision. */
  async function verifySettingsChange(companyId, requester, { projectId, repository, requestedBy, change }) {
    if (!requester?.id || requestedBy !== requester.id) return {};
    const key = await projectKey(companyId, { projectId, repository });
    const { engine } = await engineFor(companyId);
    const all = await engine.listDecisions();
    const subject = groomingDigest({ from: change?.from ?? {}, to: change?.to ?? {}, effectiveAt: change?.effectiveAt, justification: change?.justification });
    const resolve = (ref, expectedActor, role) => {
      const row = all.find(item => item.id === ref);
      const bound = row?.evidence?.find(item => item.kind === 'grooming_settings_change');
      if (!row || row.projectId !== key.projectId || bound?.repository !== key.repository || bound.role !== role ||
          row.type !== 'grooming_settings_change' || row.status !== 'approved' || row.outcome !== 'approve' ||
          all.some(item => item.supersedes === row.id) || bound?.subjectDigest !== subject || row.actor?.id !== expectedActor) return null;
      return row;
    };
    const pe = resolve(change?.decisions?.pe?.ref, change?.decisions?.pe?.actor, 'pe');
    if (!pe || !pe.actor.roles?.includes('principal-engineer') || pe.actor.id === requester?.id) return {};
    const ownerRef = change?.decisions?.owner?.ref;
    const owner = ownerRef ? resolve(ownerRef, change.decisions.owner.actor, 'owner') : null;
    return { pe: { id: pe.actor.id, kind: pe.actor.kind, roles: pe.actor.roles },
      ...(owner && owner.actor.kind === 'human' && owner.actor.roles?.includes('human-owner') && owner.actor.id !== pe.actor.id
        ? { owner: { id: owner.actor.id, kind: 'human' } } : {}) };
  }

  /** Trusted ADLC Host API services for one company, run and authenticated actor. */
  function servicesFor({ companyId, run = null, actor = null }) {
    if (!companyId) return {};
    return {
      groomingCapabilities: async () => capabilities,
      groomingPrBindings: async ({ repository, pullNumber }) => {
        const matches = await ledgers.handoffReferences(companyId, { repository, pullNumber });
        return matches.filter(m => m.binding).map(m => ({ ...m.binding, repository }));
      },
      groomingLedger: Object.freeze({
        read: async key => ledgers.read(companyId, await projectKey(companyId, key)),
        append: async (key, events, expectedRevision) => ledgers.append(companyId, await projectKey(companyId, key), events, expectedRevision),
      }),
      groomingObservations: async ({ run: observedRun, batchIds, ...context }) => {
        if (observedRun?.input?.paperclipCompanyId !== companyId) throw new AuthorizationError('Grooming run is outside this company');
        return observations(companyId, observedRun, batchIds ?? [], context);
      },
      resolveGroomingPeReviewReceipt: async input => observer?.resolvePeReceipt?.({ ...input, companyId }),
      observeProtectedInputs: async input => observer?.observeProtectedInputs?.({ ...input, companyId }) ?? [],
      verifyGroomingSettingsChange: async input => verifySettingsChange(companyId, actor, input),
      activeGroomingReviews: async key => activeReviews(companyId, await projectKey(companyId, key)),
      ...(run ? { groomingRunScope: Object.freeze({ runId: run.id }) } : {}),
    };
  }

  // ---- Start checks -------------------------------------------------------

  /**
   * Bind a grooming start to the issue's project before the Pack adapter runs. The request
   * repository must be the configured repository. An architecture-offer source is accepted
   * only from answerOffer in this process.
   */
  async function assertStart({ companyId, issueProjectId, graphId, input, offerToken }) {
    if (!isGroomingGraph(graphId) && input?.grooming_handoff === undefined) return;
    if (!issueProjectId) throw new GroomingBlocked('grooming_project_missing', 'Start codebase grooming from an issue that belongs to a Paperclip project');
    if (graphId === GROOMING_WORKFLOW) {
      const request = object(input?.grooming_request);
      if (request.projectId !== issueProjectId) throw new AuthorizationError('grooming_request.projectId must be the project of this issue');
      request.repository = (await projectKey(companyId, request)).repository;
      if (request.source?.kind === 'architecture-offer') {
        const pending = offerToken && offerStarts.get(offerToken);
        if (!pending || pending.offerId !== request.source.offerId || pending.companyId !== companyId)
          throw new AuthorizationError('Start from an architecture offer only by answering the offer');
      }
      return;
    }
    if (graphId === MAINTENANCE_WORKFLOW && !capabilities['maintenance-admission'].enabled) {
      throw new GroomingBlocked('maintenance_admission_unsupported', capabilities['maintenance-admission'].reason);
    }
    const origin = object(input?.grooming_handoff?.origin);
    if (origin.projectId !== issueProjectId) throw new AuthorizationError('grooming_handoff.origin.projectId must be the project of this issue');
    await projectKey(companyId, origin);
  }

  // ---- Architecture follow-up offers --------------------------------------

  // The installed ADLC adapter owns offer semantics, independently of the Pack version an
  // architecture run was pinned to.
  async function groomingApi(companyId, engine, actor, method) {
    const api = await hostApiFor({ companyId, engine, actor });
    if (typeof api?.[method] !== 'function') {
      throw new GroomingBlocked('grooming_host_api_missing', 'The installed ADLC adapter does not implement ' + method + '; install adlc@1.1.0 or newer');
    }
    return api;
  }

  /** Record one offer for a completed architecture-improvement run. Safe to repeat. */
  async function recordCompletion(companyId, runId) {
    const { engine } = await engineFor(companyId);
    const run = await engine.getRun(runId);
    if (!run || run.packId !== 'adlc' || run.graph?.id !== 'architecture-improvement' || run.status !== 'completed') return null;
    if (!run.input?.projectId) {
      host.logger?.warn?.('Architecture run has no project; grooming offer skipped', { companyId, runId });
      return null;
    }
    await projectKey(companyId, { projectId: run.input.projectId });
    const api = await groomingApi(companyId, engine, run.startedBy, 'recordArchitectureCompletion');
    return api.recordArchitectureCompletion({ runId });
  }

  /** Reconcile offers for completed architecture runs that a missed event never recorded. */
  async function reconcileCompletions(companyId) {
    const results = [];
    for (const run of await runs(companyId)) {
      if (run.packId !== 'adlc' || run.graph?.id !== 'architecture-improvement' || run.status !== 'completed') continue;
      try { results.push(await recordCompletion(companyId, run.id)); }
      catch (error) { host.logger?.warn?.('Grooming offer deferred', { companyId, runId: run.id, error: error.message }); }
    }
    return results.filter(Boolean);
  }

  async function listOffers(companyId, projectId) {
    const offers = [];
    const keys = projectId ? [await projectKey(companyId, { projectId })] : await ledgers.keys(companyId);
    for (const key of keys) {
      const state = foldLedger(await ledgers.read(companyId, key));
      const pending = Object.values(state.offers).filter(o => ['pending', 'later', 'starting'].includes(o.status));
      if (!pending.length) continue;
      const active = await activeReviews(companyId, key);
      for (const offer of pending) offers.push({ ...offer, activeReviews: active });
    }
    return offers;
  }

  /**
   * The shared adapter reserves the offer before dispatch. Keep the architecture issue,
   * approved scope, baseline and Core idempotency key on every retry.
   */
  async function answerOffer({ companyId, actor, hostActor, projectId, offerId, answer }) {
    if (actor?.kind !== 'human') throw new AuthorizationError('Only the human operator can answer a grooming offer');
    const key = await projectKey(companyId, { projectId });
    const offer = foldLedger(await ledgers.read(companyId, key)).offers[offerId];
    if (!offer) throw new Error('Unknown grooming offer');
    const answerId = string(answer?.answerId);
    if (!answerId) throw new Error('answerId is required');
    const { engine } = await engineFor(companyId);
    const architectureRun = await engine.getRun(offer.architectureRunId);
    if (!architectureRun || architectureRun.input?.projectId !== key.projectId) throw new Error('The architecture run of this offer is unavailable');
    const api = await groomingApi(companyId, engine, actor, 'answerGroomingOffer');
    const base = { choice: answer.choice, answerId, at: answer.at ?? now(), scope: answer.scope, startNew: answer.startNew === true,
      runId: string(answer.runId) ?? undefined };
    const args = { ...key, offerId, answer: base, actor };
    const claim = offer.answers.find(a => a.answerId === answerId);
    if (offer.status === 'starting') {
      if (claim?.result.status !== 'starting') return api.answerGroomingOffer(args);
    } else {
      if (!['start-full', 'start-affected'].includes(answer.choice) || claim ||
          ['started', 'continued', 'skipped'].includes(offer.status)) return api.answerGroomingOffer(args);
      const probe = answerArchitectureOffer(offer, { ...base, runId: 'probe', operator: { kind: 'human', id: actor.id } },
        { activeReviews: await activeReviews(companyId, key), derivedScope: answer.scope });
      if (probe.result.status !== 'started') return probe.result;
    }
    if (!actor.roles.some(role => ['human-owner', 'principal-engineer', 'lead-engineer'].includes(role)))
      throw new AuthorizationError('An authorized grooming starter must launch the audit');
    if (!architectureRun.input.paperclipIssueId) throw new Error('Missing architecture issue for the audit');
    const baselineSha = claim?.baselineSha ?? string(answer.baselineSha) ?? await readProjectMainHead(host, companyId, key.projectId, key.repository);
    if (!/^[a-f0-9]{40}$/.test(baselineSha ?? '')) throw new Error('Supply baselineSha when the GitHub App cannot observe main');
    let dispatch = [];
    const launch = async ({ idempotencyKey, mode, input }) => {
      const token = randomUUID();
      offerStarts.set(token, { companyId, offerId });
      try {
        const started = await startRun({ companyId, issueId: architectureRun.input.paperclipIssueId, hostActor,
          offerToken: token, idempotencyKey, mode, input });
        dispatch = started.dispatch ?? [];
        return started.run ?? started;
      } finally { offerStarts.delete(token); }
    };
    const result = await api.answerGroomingOffer({ ...args, start: { launch, mode: answer.mode, input: { grooming_request: { baselineSha } } } });
    return result.status === 'started' ? { ...result, run: { runId: result.runId, dispatch } } : result;
  }

  // ---- Ledger views and recorded observations ------------------------------

  async function ledgerView(companyId, projectId) {
    const key = await projectKey(companyId, { projectId });
    const ledger = await ledgers.read(companyId, key);
    const state = foldLedger(ledger);
    return { ...key, revision: ledger.revision, settings: state.settings.at(-1)?.to ?? {}, findings: state.findings, observations: state.observations,
      occurrences: state.occurrences, exemptions: state.exemptions, handoffs: state.handoffs, offers: state.offers,
      prevention: state.prevention, decisions: state.decisions, due: dueWork(state, now()),
      reminders: await reminders.list(companyId, key) };
  }

  /**
   * Record observations from an authenticated LE, PE or human owner. Decisions, handoffs,
   * offers and revalidations are written only by their workflow transitions.
   */
  async function recordEvents({ companyId, actor, projectId, events, expectedRevision }) {
    const roles = actor?.roles ?? [];
    if (!['lead-engineer', 'principal-engineer', 'human-owner'].some(role => roles.includes(role)))
      throw new AuthorizationError('Only the LE, PE or human owner may record grooming ledger observations');
    if (!Array.isArray(events) || !events.length) throw new Error('Pass events to record');
    const key = await projectKey(companyId, { projectId });
    if (!Number.isSafeInteger(expectedRevision)) throw new Error('Pass expectedRevision from grooming-ledger');
    const resolved = resolveGroomingSettings(foldLedger(await ledgers.read(companyId, key)).settings.at(-1)?.to);
    const prepared = events.map(event => {
      if (!recordableTypes.has(event?.type)) throw new Error((event?.type ?? 'unknown') + ' events are written only by their workflow transition');
      if (event.type === 'finding-status' && event.status === 'closed' &&
          (!roles.includes('principal-engineer') || event.closure?.verifiedBy?.id !== actor.id))
        throw new AuthorizationError('Closure must be verified by the authenticated PE');
      // A retry must resend identical content, so the caller fixes the observation time.
      if (typeof event.at !== 'string' || !event.at) throw new Error('Pass at with each recorded event so a retry is idempotent');
      const recordedBy = { id: actor.id, kind: actor.kind, roles, executionId: actor.executionId ?? null };
      if (event.type === 'exemption') {
        if (!roles.includes('principal-engineer') || !string(event.exemptionId)) throw new AuthorizationError('A named exemption requires PE review');
        const x = object(event.record);
        for (const field of ['ruleId', 'fingerprint', 'owner', 'grantedAt', 'expiresAt']) if (!x[field]) throw new Error('Exemption needs ' + field);
        return { ...event, recordedBy, record: { ...x, noticeAt: exemptionNoticeAt(x, resolved), noticeSent: false } };
      }
      return { ...event, recordedBy };
    });
    return ledgers.append(companyId, key, prepared, expectedRevision);
  }

  /** Record an authenticated PE or human-owner decision on a grooming settings change. */
  async function recordSettingsDecision({ companyId, actor, projectId, change, role, outcome, reason, idempotencyKey }) {
    const key = await projectKey(companyId, { projectId });
    if (role === 'pe' && !actor.roles.includes('principal-engineer')) throw new AuthorizationError('Only a PE records the settings review');
    if (role === 'owner' && (actor.kind !== 'human' || !actor.roles.includes('human-owner'))) throw new AuthorizationError('Only the authenticated human owner records this decision');
    if (!['pe', 'owner'].includes(role) || !['approve', 'reject'].includes(outcome)) throw new Error('role must be pe or owner and outcome approve or reject');
    const authority = settingsChangeAuthority(change?.from ?? {}, change?.to ?? {});
    if (!authority.changed.length) throw new Error('Settings change records no change');
    const subjectDigest = groomingDigest({ from: change.from ?? {}, to: change.to ?? {}, effectiveAt: change.effectiveAt, justification: change.justification });
    const { engine } = await engineFor(companyId);
    return engine.recordDecision({ type: 'grooming_settings_change', status: outcome === 'approve' ? 'approved' : 'rejected', outcome, reason, actor,
      projectId: key.projectId, idempotencyKey,
      evidence: [{ kind: 'grooming_settings_change', role, subjectDigest, repository: key.repository,
        changed: authority.changed, humanReasons: authority.humanReasons }] });
  }

  // ---- Due work and reminders ------------------------------------------------

  async function reminderIssue(companyId, key, item, allRuns) {
    if (item.kind === 'architecture-offer') {
      const offer = foldLedger(await ledgers.read(companyId, key)).offers[item.recordId];
      return allRuns.find(run => run.id === offer?.architectureRunId)?.input?.paperclipIssueId ?? null;
    }
    const grooming = allRuns.filter(run => run.graph?.id === GROOMING_WORKFLOW && run.input?.grooming_request?.projectId === key.projectId)
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    return grooming[0]?.input?.paperclipIssueId ?? null;
  }

  function reminderText(key, item) {
    const lines = {
      'observation-review': 'A removal candidate (' + item.recordId + ') reached its review date. Start a scoped codebase-grooming review: LE refreshes integrations, protections and proof. The date alone does not approve removal.',
      'exemption-notice': 'Lint exemption ' + item.recordId + ' expires soon. Owner ' + (item.owner ?? 'unknown') + ': remove the occurrence or request renewal through rule review.',
      'exemption-cleanup': 'Lint exemption ' + item.recordId + ' has expired. LE owns the cleanup item; renewal needs rule review.',
      'architecture-offer': 'An architecture review finished. Codebase grooming offer ' + item.recordId + ' is waiting for the operator: start a full or affected-area review, later, or skip.',
    };
    return '**Codebase grooming due (' + key.projectId + ')**\n\n' + (lines[item.kind] ?? item.kind) + '\n\nDue: ' + item.dueAt + ' · Key: `' + item.dueKey + '`';
  }

  /** Send each due reminder once per due key, rooted at the related grooming or architecture issue. */
  async function remindDue(companyId) {
    const sent = [];
    const allRuns = await runs(companyId);
    for (const key of await ledgers.keys(companyId)) {
      const state = foldLedger(await ledgers.read(companyId, key));
      for (const item of dueWork(state, now())) {
        if (!await reminders.claim(companyId, key, item)) continue;
        const issueId = await reminderIssue(companyId, key, item, allRuns);
        if (!issueId) { await reminders.finish(companyId, key, item.dueKey, { state: 'unroutable' }); continue; }
        try {
          await host.issues.createComment(issueId, reminderText(key, item), companyId);
          await reminders.finish(companyId, key, item.dueKey, { state: 'sent', issueId });
          sent.push({ ...key, dueKey: item.dueKey, issueId });
        } catch (error) {
          host.logger?.warn?.('Grooming reminder deferred', { companyId, dueKey: item.dueKey, error: error.message });
          await reminders.finish(companyId, key, item.dueKey, { state: 'unroutable', issueId });
        }
      }
    }
    return sent;
  }

  async function tick() {
    for (const companyId of await ledgers.companies()) {
      try { await remindDue(companyId); }
      catch (error) { host.logger?.warn?.('Grooming due work deferred', { companyId, error: error.message }); }
    }
  }

  // ---- Merge authority for grooming-origin work -----------------------------

  function lineage(run, state) {
    const seen = new Set(), chain = [];
    const queue = [run];
    while (queue.length) {
      const current = queue.shift();
      if (!current || seen.has(current.id)) continue;
      seen.add(current.id); chain.push(current);
      for (const id of [current.parentWorkflow?.runId, current.parentRunId, current.input?.parentRunId,
        current.input?.branch_sync?.grant?.sourceRun, current.admission?.sourceRunId]) if (id) queue.push(state.runs?.[id]);
    }
    return chain;
  }

  /** Grooming provenance of a run: its lineage, its inputs and receipts in any project ledger. */
  async function groomingOrigin(companyId, run, state, pr = run?.input?.pr_head) {
    const chain = lineage(run, state);
    const handoffs = chain.map(r => r.input?.grooming_handoff).filter(Boolean);
    const groomingRuns = chain.filter(r => isGroomingGraph(r.graph?.id)).map(r => r.id);
    const ledgerRefs = await ledgers.handoffReferences(companyId, { runIds: chain.map(r => r.id),
      repository: pr?.repository, pullNumber: pr?.pullNumber });
    if (!handoffs.length && !groomingRuns.length && !ledgerRefs.length) return null;
    return { handoffs, groomingRuns, ledgerRefs };
  }

  /**
   * Decide the merge path for grooming-origin work before G5 and again before the merge
   * write. The shared groomingMergePath runs with the facts this host can actually observe;
   * a missing PE review receipt or live grooming check blocks both exact and delegated paths.
   */
  async function assertMergeAllowed({ companyId, run, state, pr = run?.input?.pr_head, stage }) {
    const origin = await groomingOrigin(companyId, run, state, pr);
    if (!origin) return null;
    const base = { stage, runId: run.id, pullRequest: pr ? { repository: pr.repository, pullNumber: pr.pullNumber, headSha: pr.headSha } : null,
      groomingRuns: origin.groomingRuns, ledgerRefs: origin.ledgerRefs };
    const handoff = run.input?.grooming_handoff;
    let valid = null;
    try { valid = handoff && validateGroomingHandoff(handoff); } catch { valid = null; }
    if (!valid) {
      throw new GroomingMergeBlocked('Grooming-origin work cannot merge: no authenticated grooming_handoff resolves for this run. ' +
        'Exact and delegated G5 stay blocked; this is never routed as an ordinary merge.', base);
    }
    try {
      const head = run.input.pr_head;
      if (!head || !pr || head.repository !== pr.repository || head.pullNumber !== pr.pullNumber || head.headSha !== pr.headSha ||
          run.input.projectId !== valid.origin.projectId || run.input.paperclipCompanyId !== companyId)
        throw new Error('The merge target differs from the approved verification run');
      const bindings = await servicesFor({ companyId }).groomingPrBindings(pr);
      if (!checkPrBinding(bindings, { ...pr, handoff: valid })) throw new Error('Missing project ledger PR binding');
      if (!capabilities['downstream-grooming-enforcement'].enabled)
        throw new Error(capabilities['downstream-grooming-enforcement'].reason);
      const { engine } = await engineFor(companyId);
      const api = await groomingApi(companyId, engine, run.startedBy, 'assessGroomingMerge');
      const grant = run.input.branch_sync?.grant;
      const decision = await api.assessGroomingMerge({ runId: run.id, grant });
      if (decision.path !== (grant ? 'delegated' : 'exact'))
        throw new Error(decision.reasons?.join('; ') || 'The selected merge authority is unavailable');
      if (stage === 'merge-write' && decision.effective === 'high') {
        const id = run.nodeStates.g5?.attempts?.at(-1)?.decisionId;
        const approval = state.decisions.find(d => d.id === id && d.runId === run.id && d.outcome === 'accept');
        if (approval?.actor?.kind !== 'human' || !approval.actor.roles.includes('human-owner'))
          throw new Error('High-risk work requires owner approval of the exact head');
      }
      return decision;
    } catch (error) {
      throw new GroomingMergeBlocked('Grooming-origin work cannot merge: ' + error.message, base);
    }
  }

  return {
    capabilities: () => capabilities, matrix: () => groomingCapabilityMatrix,
    servicesFor, projectKey, assertStart, recordCompletion, reconcileCompletions, listOffers, answerOffer,
    ledgerView, recordEvents, recordSettingsDecision, activeReviews, remindDue, tick, groomingOrigin, assertMergeAllowed,
    digest: value => 'sha256:' + createHash('sha256').update(canonical(value)).digest('hex'),
  };
}

export { MAINTENANCE_WORKFLOW, GROOMING_WORKFLOW };
