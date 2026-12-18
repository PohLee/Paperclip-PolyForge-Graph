import { createHash, randomUUID } from 'node:crypto';
import { canonical } from '../core/canonical.mjs';
import { groomingKernel, trustedPackAdapters } from './trusted-pack-adapters.mjs';
import { CORE_RUNTIME } from '../core/compatibility.mjs';
import { GROOMING_ACTIVATION_CONFIG_PATH, configuredGroomingActivation } from './grooming-activation.mjs';
import { createGroomingLedgerStore, createGroomingReminderStore } from './grooming-ledger-store.mjs';
import { projectGitHubAccess } from './project-github.mjs';
import { readProjectMainHead, readProjectPullSnapshot } from './adlc-implementation.mjs';
import { AuthorizationError } from './auth-error.mjs';
import { getEvidenceProviders, table } from './store.mjs';
import { createGroomingObserver, GroomingEvidenceUnavailable } from './grooming-evidence.mjs';
import { createStandaloneObserver, readProjectContractLayout, standaloneMaintenanceCapability } from './grooming-standalone.mjs';
import { isDeepStrictEqual } from 'node:util';
import { branchSyncEnabled } from './branch-sync.mjs';
import { resolvePureSyncMapping } from './branch-sync-store.mjs';
import { checkHostedDelegation, hostedGrant } from './sync-authorization.mjs';
import { validGitHubId } from './github-app-config.mjs';
import { createGroomingAttestor } from './grooming-closure-observation.mjs';
import { createGroomingClosure } from './grooming-closure.mjs';
import { createGroomingPrevention } from './grooming-prevention.mjs';

// Paperclip host for ADLC codebase-grooming@0.1.0 (docs/codebase-grooming.md in Stacks).
// Every ledger key is resolved from Paperclip and operator configuration, never from the
// caller: a project must belong to the company and its repository is the configured one.
// Revalidation facts are observed here. Nothing a recording actor supplies is a host fact.

const {
  GROOMING_WORKFLOW, MAINTENANCE_WORKFLOW, GroomingBlocked, groomingDigest, foldLedger, dueWork,
  groomingCapabilityMatrix, answerArchitectureOffer, isGroomingGraph, validateGroomingHandoff, checkPrBinding,
  settingsChangeAuthority, exemptionNoticeAt, resolveGroomingSettings, checkMaintenanceCandidate,
  GROOMING_HOSTS, EXPERIMENT_STATEMENT, STANDALONE_MAINTENANCE, resolveGroomingCapabilities, requireGroomingCapability,
  groomingCapabilityActive, describeGroomingCapabilities, experimentalGroomingActivation,
  appendLedgerEvent,
} = groomingKernel;

export const GROOMING_CAPABILITY_VERSION = '0.1.0';

// ---- Trusted identity and activation -----------------------------------------------------------
// Grooming is registered but unvalidated, so it runs only after an operator opts in with a document
// in this company's plugin configuration (docs/grooming-activation.md). The identity the policy
// checks the document against comes from this build, never from the document or a request.

/** The Graph release that is running. It is the version the activation document must pin. */
export const GROOMING_HOST_VERSION = CORE_RUNTIME.version;
/** The ADLC pack the trusted host adapter runs, which is the pack createAdlcHostApi resolves against. */
export function groomingPackIdentity() {
  const adapter = trustedPackAdapters.find(item => item.packId === 'adlc');
  return { id: adapter?.packId ?? 'adlc', version: adapter?.packVersion ?? '0.0.0' };
}
/**
 * Build the experimental activation document for one company. Nothing is written: the operator
 * reads it and saves it as `codebaseGrooming.activation` in the plugin configuration.
 *   capabilities  { [capability]: capabilityVersion }
 */
export function graphExperimentalActivation({ companyId, acknowledgedBy, capabilities, expiresAt, acknowledgedAt,
  hostVersion = GROOMING_HOST_VERSION, pack = groomingPackIdentity() }) {
  return experimentalGroomingActivation({ scope: companyId, host: { id: GROOMING_HOSTS.graph.id, version: hostVersion }, pack,
    capabilities, acknowledgedBy, ...(expiresAt && { expiresAt }), ...(acknowledgedAt && { acknowledgedAt }) });
}
const documentCodes = new Set(['grooming_activation_missing', 'grooming_activation_invalid', 'grooming_activation_expired', 'grooming_activation_scope',
  'grooming_activation_host', 'grooming_activation_pack', 'grooming_activation_unacknowledged']);
const readOnlyOperations = new Set(['grooming-capabilities', 'grooming-activation-draft', 'grooming-offers', 'grooming-ledger',
  'grooming-inspect', 'grooming-inspect-delivery', 'grooming-verify-prevention', 'grooming-due', 'grooming-merge-check']);
const remediationEvents = new Set(['delivery', 'finding-status', 'prevention-proposal', 'prevention-status']);
const offerKind = kind => kind.startsWith('architecture-offer');

/** Capabilities a grooming graph needs for every transition of its runs. Mirrors the shared adapter. */
function graphCapabilities(graphId, request) {
  const needs = ['grooming-audit'];
  if (graphId === MAINTENANCE_WORKFLOW || request?.auditIntent === 'audit-and-remediate') needs.push('grooming-remediation');
  if (graphId === MAINTENANCE_WORKFLOW) needs.push('maintenance-admission');
  return needs;
}
/** Capabilities an ordinary graph needs only because it carries grooming work. */
function downstreamCapabilities(input) {
  const needs = ['grooming-remediation', 'downstream-grooming-enforcement'];
  if (input?.maintenance_admission_receipt !== undefined) needs.push('maintenance-admission');
  if (input?.standalone_maintenance_admission !== undefined) needs.push(STANDALONE_MAINTENANCE.capability);
  return needs;
}
/** What starting a graph with this input needs. Ordinary work without a handoff needs nothing. */
const startCapabilities = (graphId, input) => isGroomingGraph(graphId) ? graphCapabilities(graphId, input?.grooming_request)
  : input?.grooming_handoff !== undefined ? downstreamCapabilities(input) : [];
const runCapabilities = run => run?.packId === 'adlc' ? startCapabilities(run.graph?.id, run.input) : [];
/** What a company command needs. Read-only commands stay available; an unknown command needs the audit. */
function operationCapabilities(operation, payload) {
  if (readOnlyOperations.has(operation)) return [];
  if (operation === 'grooming-offer-answer' || operation === 'grooming-reconcile-offers') return ['architecture-grooming-offer'];
  if (operation === 'grooming-pe-review') return ['downstream-grooming-enforcement'];
  if (operation === 'grooming-maintenance-inventory') return [STANDALONE_MAINTENANCE.capability];
  if (operation === 'grooming-maintenance-receipt') return ['maintenance-admission'];
  if (operation === 'grooming-record') {
    const types = (Array.isArray(payload?.events) ? payload.events : []).map(event => event?.type);
    return types.some(type => remediationEvents.has(type)) ? ['grooming-audit', 'grooming-remediation'] : ['grooming-audit'];
  }
  return ['grooming-audit'];
}
const repositoryPattern = /^[\w.-]+\/[\w.-]+$/;
const finishedRunStatuses = new Set(['completed', 'cancelled', 'stopped', 'failed']);
// delivery, finding-status and prevention-status are never taken from the caller: the host
// observes the merge, binds the closure to the ledger and rebuilds every lifecycle record.
// prevention-proposal is the LE's Core decision, not a ledger event.
const recordableTypes = new Set(['observation', 'exemption', 'delivery', 'finding-status', 'prevention-status', 'prevention-proposal']);
const string = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

/**
 * Capabilities this Graph host *supports* for one company. Support is only the ceiling: nothing runs
 * until the operator also saves an activation document (docs/grooming-activation.md), which
 * `resolveCapabilities` combines with this map. Remediation is always available,
 * but every batch is held until a trusted observer exists. Downstream enforcement needs a
 * configured grooming-observation evidence provider; exact-head PE review receipts come
 * from Core decisions recorded with grooming-pe-review. Maintenance admission also needs
 * the operator opt-in `codebaseGrooming.maintenanceAdmission`.
 *
 * Merge delegation is off by default. It is enabled only when migration 041 is applied, the
 * trusted observer is configured and at least one project explicitly opted in with
 * `adlcProjects.<id>.codebaseGrooming.mergeDelegation` while its branch sync and sync approval
 * are enabled. The merge guard checks the run's own project again before it passes a grant.
 */
export function graphGroomingCapabilities({ observer = false, maintenanceOptIn = false, delegation = {} } = {}) {
  const maintenance = observer && maintenanceOptIn;
  const migration041 = delegation.migration041 === true, optedIn = delegation.projects > 0;
  const delegated = observer && migration041 && optedIn;
  return {
    'grooming-audit': { enabled: true, version: GROOMING_CAPABILITY_VERSION },
    'grooming-remediation': { enabled: true, version: GROOMING_CAPABILITY_VERSION,
      ...(observer ? {} : { limits: 'Revalidation holds every batch until a grooming-observation evidence provider is configured for the project' }) },
    'downstream-grooming-enforcement': { enabled: observer, version: GROOMING_CAPABILITY_VERSION,
      ...(observer ? {} : { reason: 'Configure a grooming-observation evidence provider; exact-head PE receipts are recorded with grooming-pe-review' }) },
    'architecture-grooming-offer': { enabled: true, version: GROOMING_CAPABILITY_VERSION },
    'maintenance-admission': { enabled: maintenance, version: GROOMING_CAPABILITY_VERSION,
      ...(maintenance ? {} : { reason: observer ? 'The operator has not enabled codebaseGrooming.maintenanceAdmission'
        : 'Maintenance admission needs downstream grooming enforcement and the operator opt-in codebaseGrooming.maintenanceAdmission' }) },
    'grooming-merge-delegation': { enabled: delegated, version: GROOMING_CAPABILITY_VERSION, migration041, branchSync: optedIn,
      delegationOptIn: optedIn, groomingChecksOnDelegatedPath: observer,
      ...(delegated ? {} : { reason: !observer ? 'Delegated grooming merges need a grooming-observation evidence provider'
        : !optedIn ? 'No project with a grooming observer opted in to merge delegation, branch sync and sync approval'
          : 'Migration 041 (adlc_branch_syncs) is not readable; grooming work needs exact G5 approval' }) },
  };
}

export class GroomingMergeBlocked extends Error {
  constructor(message, details = {}) { super(message); this.code = 'grooming-merge-blocked'; this.details = details; }
}

/** Project settings that allow a grooming successor to carry a clean-sync grant. */
export function groomingDelegationOptIn(settings) {
  return settings?.codebaseGrooming?.mergeDelegation === true && settings.syncApprovalEnabled === true &&
    branchSyncEnabled(settings) && Boolean(settings.ownerId) && validGitHubId(settings.githubRepositoryId);
}

// Branch sync generations from migration 041. The probe fails closed: an unreadable table
// means the migration is missing and delegation stays disabled.
async function branchSyncMigrationAvailable(db) {
  try { await db.query('SELECT sync_id, mapping, result_head_sha FROM ' + table(db.namespace, 'adlc_branch_syncs') + ' LIMIT 0'); return true; }
  catch { return false; }
}

export function createGroomingHost({ host, engineFor, getStore, hostApiFor, startRun, now = () => new Date().toISOString(),
  hostVersion = GROOMING_HOST_VERSION, packIdentity = groomingPackIdentity,
  evidenceProviders = companyId => getEvidenceProviders(host.db, companyId), readMainHead = readProjectMainHead,
  inspectMaintenancePull = ({ companyId, run, pr }) => readProjectPullSnapshot(host, companyId, run, pr),
  readContractLayout = readProjectContractLayout }) {
  const ledgers = createGroomingLedgerStore(host.db);
  const reminders = createGroomingReminderStore(host.db);
  // Only operator-configured evidence providers supply observations. Project JSON, tool
  // input, imported receipts and agent-generated artifacts never enable a trusted observer.
  const observer = createGroomingObserver({ host, providers: evidenceProviders, now });
  // Fails closed: an unreadable configuration or provider list disables the trusted capabilities.
  async function capabilitiesFor(companyId) {
    const read = async (label, load) => {
      try { return await load(); }
      catch (error) { host.logger?.warn?.('Grooming ' + label + ' unavailable; trusted grooming capabilities stay disabled', { companyId, error: error.message }); return null; }
    };
    const config = typeof host.config?.get === 'function' ? await read('configuration', () => host.config.get(companyId)) : null;
    const observerEnabled = await read('evidence providers', () => observer.available(companyId)) === true;
    const projects = [];
    if (observerEnabled) for (const [projectId, settings] of Object.entries(config?.adlcProjects ?? {})) {
      if (groomingDelegationOptIn(settings) && await read('evidence provider', () => observer.available(companyId, projectId)) === true)
        projects.push(projectId);
    }
    const supported = graphGroomingCapabilities({ observer: observerEnabled,
      maintenanceOptIn: config?.codebaseGrooming?.maintenanceAdmission === true,
      delegation: { projects: projects.length, migration041: projects.length > 0 && await branchSyncMigrationAvailable(host.db) } });
    // Standalone maintenance is separate: it needs the company's own opt-in on top of maintenance admission (docs/grooming-standalone.md).
    return { ...supported, ...standaloneMaintenanceCapability({ version: GROOMING_CAPABILITY_VERSION, observer: observerEnabled,
      maintenance: supported['maintenance-admission'].enabled, optIn: config?.codebaseGrooming?.standaloneMaintenance === true }) };
  }
  // ---- Activation ---------------------------------------------------------
  // The trusted identity of this build and the company it serves. The operator document must name the
  // same company, release and pack, so a copied file, an upgrade or another company never activates.
  const hostIdentity = companyId => ({ id: GROOMING_HOSTS.graph.id, version: hostVersion, scopeId: companyId });

  /** The operator document of this company, or undefined. An unreadable configuration blocks and never activates. */
  async function readActivation(companyId) {
    if (typeof host.config?.get !== 'function')
      throw new GroomingBlocked('grooming_activation_invalid', 'The plugin configuration is unavailable, so the grooming activation cannot be read');
    let config;
    try { config = await host.config.get(companyId); }
    catch (error) {
      host.logger?.warn?.('Grooming activation configuration unavailable; grooming stays disabled', { companyId, error: error.message });
      throw new GroomingBlocked('grooming_activation_invalid', 'The grooming activation configuration could not be read: ' + error.message);
    }
    return configuredGroomingActivation(config);
  }

  /**
   * Every capability of one company resolved against support, activation and the release policy. This is
   * the same resolution createAdlcHostApi performs from services.groomingCapabilities and
   * services.groomingActivation, so Graph's own gates and the adapter's agree. It never caches.
   */
  async function resolveCapabilities(companyId) {
    const declared = await capabilitiesFor(companyId);
    let activation, activationProblem;
    try { activation = await readActivation(companyId); }
    catch (error) { activationProblem = { code: error.code ?? 'grooming_activation_invalid', message: error.blocker?.message ?? error.message }; }
    return resolveGroomingCapabilities({ declared, activation, activationProblem, host: hostIdentity(companyId), pack: packIdentity(),
      services: Object.keys(servicesFor({ companyId })), now: now() });
  }
  const isActive = async (companyId, capability) => groomingCapabilityActive(await resolveCapabilities(companyId), capability);
  /** Throws the policy's GroomingBlocked, with the operator's next step, unless every capability is active. */
  async function requireActive(companyId, capabilities) {
    const map = await resolveCapabilities(companyId);
    for (const name of capabilities) requireGroomingCapability(map, name);
    return map;
  }
  /** `{ code, reason }` when one of the capabilities is not active, otherwise null. */
  async function blocker(companyId, capabilities) {
    try { await requireActive(companyId, capabilities); return null; }
    catch (error) { if (error instanceof GroomingBlocked) return { code: error.code, reason: error.blocker.message }; throw error; }
  }
  /** Whether work of this run may continue now: a grooming run, or a run that carries a grooming handoff. */
  const runBlocker = async (companyId, run) => { const needs = runCapabilities(run); return needs.length ? blocker(companyId, needs) : null; };
  /** The activation check for a company command, before it reads or writes anything. */
  const assertOperation = (companyId, operation, payload) => requireActive(companyId, operationCapabilities(operation, payload));

  /** Operator view: identity, document status, each capability's state and ceiling, and what to do next. */
  async function capabilityReport(companyId) {
    const support = await capabilitiesFor(companyId);
    const resolved = await resolveCapabilities(companyId);
    let document = null;
    try { document = await readActivation(companyId) ?? null; } catch { document = null; }
    const first = resolved['grooming-audit'];
    const problem = first && !first.enabled && documentCodes.has(first.code) ? { code: first.code, reason: first.reason } : null;
    const level = Object.values(resolved).find(entry => entry.enabled)?.level ?? null;
    return { host: hostIdentity(companyId), pack: packIdentity(),
      activation: { path: GROOMING_ACTIVATION_CONFIG_PATH, configured: document !== null, problem,
        ...(document && { scope: document.scope?.id, host: document.host, pack: document.pack, acknowledgedBy: document.acknowledgement?.by,
          acknowledgedAt: document.acknowledgement?.at, expiresAt: document.expiresAt ?? null,
          capabilities: Object.fromEntries(Object.entries(document.capabilities ?? {}).map(([name, entry]) => [name, { enabled: entry?.enabled !== false, level: entry?.level, version: entry?.version }])) }) },
      active: Object.values(resolved).some(entry => entry.enabled), level,
      capabilities: Object.fromEntries(Object.entries(resolved).map(([name, entry]) => [name, { ...entry }])),
      status: describeGroomingCapabilities(resolved), support, statement: EXPERIMENT_STATEMENT,
      help: ['Run grooming-activation-draft with acknowledgedBy (and optionally capabilities and expiresAt). It writes nothing.',
        'Read the statement and the document, then save the document as ' + GROOMING_ACTIVATION_CONFIG_PATH + ' in this company\'s Graph plugin configuration.',
        'Run grooming-capabilities again and confirm each capability you need is active and marked experimental.',
        'To revoke, remove ' + GROOMING_ACTIVATION_CONFIG_PATH + ' or set a capability to enabled: false. Grooming stops at the next admission, transition, resume, dispatch or job; the ledger and runs stay as they were.',
        'After a Graph or ADLC pack upgrade the document no longer matches. Run grooming-activation-draft again and save the new document deliberately.'] };
  }

  /**
   * Draft the experimental activation document for this company. The acknowledgement carries the
   * given name and the current time; nothing is saved, so the operator reads and installs it.
   */
  async function activationDraft(companyId, { acknowledgedBy, capabilities, expiresAt } = {}) {
    if (!string(acknowledgedBy)) throw new Error('acknowledgedBy names who accepts the grooming experiment');
    const support = await capabilitiesFor(companyId);
    const names = capabilities === undefined ? Object.entries(support).filter(([, entry]) => entry.enabled).map(([name]) => name) : capabilities;
    if (!Array.isArray(names) || !names.length) throw new Error('Choose at least one capability this host supports');
    const pins = {};
    for (const name of names) {
      if (!groomingCapabilityMatrix[name]) throw new Error('Unknown grooming capability ' + name);
      if (!support[name]?.enabled) throw new Error(name + ' is not supported on this host' + (support[name]?.reason ? ': ' + support[name].reason : ''));
      pins[name] = support[name].version;
    }
    for (const name of names) {
      for (const dependency of Object.keys(groomingCapabilityMatrix[name].dependsOn)) {
        if (!Object.hasOwn(pins, dependency)) throw new Error(name + ' requires ' + dependency + ' in this activation document');
      }
    }
    const at = now();
    if (expiresAt !== undefined && !(Date.parse(expiresAt) > Date.parse(at))) throw new Error('expiresAt must be a UTC time in the future');
    return graphExperimentalActivation({ companyId, acknowledgedBy: acknowledgedBy.trim(), capabilities: pins, acknowledgedAt: at,
      expiresAt, hostVersion, pack: packIdentity() });
  }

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
   * the current head from the GitHub App and external evidence from the signed answer of the
   * configured grooming-observation provider. Anything unobserved holds the affected batch.
   */
  async function observations(companyId, run, batchIds, { purpose, handoff, pr }) {
    const request = run.input?.grooming_request ?? {};
    const key = await projectKey(companyId, request);
    let currentSha = null, headError = null;
    try { currentSha = await readMainHead(host, companyId, key.projectId, key.repository); }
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
      // The shared contract binds each batch approval's own issue time, which the adapter checked
      // against the Core record when the decision was made.
      if (approved) rows.push({ kind: 'remedy', id: remedy.id + ':' + batchId, issuedAt: approved.issuedAt ?? remedy.at, revoked: superseded.has(remedy.id) });
      const ownerBatch = owner?.grooming?.batches?.find(b => b.batchId === batchId && b.decision === 'approve');
      if (ownerBatch) rows.push({ kind: 'owner', id: owner.id + ':' + batchId, issuedAt: ownerBatch.issuedAt ?? owner.at, revoked: superseded.has(owner.id) });
      let observed, gap = null;
      if (!currentSha) gap = 'Current main head is unobserved' + (headError ? ' (' + headError + ')' : '');
      else {
        try {
          observed = await observer.observeBatch({ companyId, ...key, runId: run.id, batchId, purpose: purpose ?? 'revalidate-approval',
            baselineSha: request.baselineSha, currentSha, handoff, pr });
        } catch (error) {
          if (!(error instanceof GroomingEvidenceUnavailable)) throw error;
          gap = error.message;
          host.logger?.warn?.('Grooming evidence unavailable', { companyId, runId: run.id, batchId, error: error.message });
        }
      }
      return { batchId, facts: {
        ...object(observed?.facts),
        baselineSha: request.baselineSha,
        // Assessment requires a SHA. When the head is unobserved the baseline is restated and the
        // batch is held by the missing external evidence below; currentShaObserved records the gap.
        currentSha: currentSha ?? request.baselineSha,
        currentShaObserved: Boolean(currentSha),
        decisions: rows,
        externalEvidence: observed?.facts?.externalEvidence ?? { observedAt: now(), complete: false, source: 'paperclip-graph', reason: gap },
        ...(observed && { evidenceReceipt: observed.receipt }),
      }, group: observed?.group };
    }));
  }

  // ---- Exact-head PE review receipts ---------------------------------------

  /** Actors who authored the grooming remedy or the downstream run's work cannot review it. */
  async function authorsOf(engine, run) {
    const ids = new Set();
    for (const [nodeId, state] of Object.entries(run.nodeStates ?? {})) {
      if (run.graph?.nodes?.find(n => n.id === nodeId)?.type !== 'task') continue;
      for (const attempt of state.attempts ?? []) if (attempt.actor?.id) ids.add(attempt.actor.id);
    }
    const sourceId = run.input?.grooming_handoff?.origin?.sourceRunId;
    const source = sourceId && await engine.getRun(sourceId);
    if (source) for (const nodeId of ['confirm', 'publish-report', 'revise-remedy', 'handoff'])
      for (const attempt of source.nodeStates?.[nodeId]?.attempts ?? []) if (attempt.actor?.id) ids.add(attempt.actor.id);
    return ids;
  }

  const peBindingFields = ['repository', 'pullNumber', 'headSha', 'handoffId', 'handoffRevision', 'groomingRunId', 'subjectDigest', 'groupRevision'];
  function latestPeReview(all, binding) {
    const revoked = new Set(all.filter(row => row.type === 'grooming_pe_review' && row.status === 'revoked').map(row => row.supersedes));
    return all.filter(row => row.type === 'grooming_pe_review' && row.status === 'approved' && !revoked.has(row.id) &&
      peBindingFields.every(field => row.evidence?.[0]?.[field] === binding[field])).at(-1) ?? null;
  }
  function peBinding(handoff, pr) {
    return { repository: pr.repository, pullNumber: pr.pullNumber, headSha: pr.headSha, handoffId: handoff.id, handoffRevision: handoff.revision,
      groomingRunId: handoff.origin.sourceRunId, subjectDigest: handoff.authority.decisions[0].subjectDigest,
      groupRevision: handoff.delivery.groupRevision ?? handoff.revision };
  }

  /**
   * Record an authenticated PE decision on the exact head of a downstream run that carries a
   * grooming handoff. The host derives the repository, PR, head and handoff from the run, so
   * the reviewer cannot bind the review to anything else.
   */
  async function recordPeReview({ companyId, actor, runId, outcome, evidenceRef, reason, idempotencyKey }) {
    if (!actor?.roles?.includes('principal-engineer')) throw new AuthorizationError('Only an authenticated PE records a grooming PE review');
    if (!['approve', 'revoke'].includes(outcome)) throw new Error('outcome must be approve or revoke');
    await requireActive(companyId, ['downstream-grooming-enforcement']);
    const { engine } = await engineFor(companyId);
    const run = await engine.getRun(runId);
    if (!run || run.packId !== 'adlc' || run.input?.paperclipCompanyId !== companyId || isGroomingGraph(run.graph?.id))
      throw new Error('Name a downstream ADLC run of this company');
    let handoff;
    try { handoff = validateGroomingHandoff(run.input.grooming_handoff); }
    catch { throw new GroomingBlocked('grooming_handoff_missing', 'The run carries no valid grooming_handoff'); }
    const key = await projectKey(companyId, handoff.origin);
    const pr = run.input.pr_head;
    if (!pr || String(pr.repository).toLowerCase() !== key.repository || !Number.isSafeInteger(pr.pullNumber) || !/^[0-9a-f]{40}$/.test(pr.headSha ?? ''))
      throw new Error('The run has no pull request head in the project repository');
    const binding = { kind: 'grooming_pe_review', ...peBinding(handoff, pr), reviewedRunId: run.id };
    const current = latestPeReview(await engine.listDecisions(), binding);
    if (outcome === 'revoke') {
      if (!current) throw new Error('No PE review of this head to revoke');
      return engine.recordDecision({ type: 'grooming_pe_review', status: 'revoked', outcome: 'revoke', reason, actor, projectId: key.projectId,
        supersedes: current.id, idempotencyKey, evidence: [{ ...binding, revokes: current.id }] });
    }
    if (handoff.origin.humanPeReviewRequired && actor.kind !== 'human')
      throw new AuthorizationError('Manual grooming requires a fresh human PE review of this head');
    if ((await authorsOf(engine, run)).has(actor.id)) throw new AuthorizationError('An author of this grooming work cannot review it');
    if (typeof evidenceRef !== 'string' || !evidenceRef.trim()) throw new Error('evidenceRef names the review evidence');
    return engine.recordDecision({ type: 'grooming_pe_review', status: 'approved', outcome: 'approve', reason, actor, projectId: key.projectId,
      idempotencyKey, evidence: [{ ...binding, evidenceRef: evidenceRef.trim() }] });
  }

  /** The Core-recorded review of the exact head as a grooming_pe_review_receipt, or nothing. */
  async function resolvePeReceipt(companyId, { handoff, repository, pullNumber, headSha }) {
    let checked;
    try { checked = validateGroomingHandoff(handoff); } catch { return undefined; }
    const { engine } = await engineFor(companyId);
    const binding = peBinding(checked, { repository, pullNumber, headSha });
    const row = latestPeReview(await engine.listDecisions(), binding);
    if (!row) return undefined;
    return { kind: 'grooming_pe_review_receipt', id: row.id, ...binding, outcome: 'approve', revoked: false,
      reviewer: { id: row.actor.id, kind: row.actor.kind, roles: row.actor.roles },
      executionId: row.actor.executionId ?? 'paperclip-decision:' + row.id, evidenceRef: row.evidence[0].evidenceRef, reviewedAt: row.at };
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
      // Support: what this build implements, at which version. Activation: the trusted identity and the operator document.
      // The adapter resolves both with the release policy; neither alone turns grooming on.
      groomingCapabilities: async () => capabilitiesFor(companyId),
      groomingActivation: async () => ({ host: hostIdentity(companyId), activation: await readActivation(companyId) }),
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
      resolveGroomingPeReviewReceipt: async input => resolvePeReceipt(companyId, input),
      // Trusted, live observations for standalone maintenance. Without this object the shared adapter keeps the capability off.
      groomingStandalone: createStandaloneObserver({ host, observer, companyId, engineFor, projectKey, inspectPull: inspectMaintenancePull, readContractLayout, now }),
      // Delegated path only. Graph resolves the recorded sync chain itself and asks the
      // provider for the signed protected inventories of every step.
      observeProtectedInputs: async input => observeProtectedInputs(companyId, input),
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
    // Opt-in first: an unactivated host never starts grooming or accepts grooming work, whatever else is true.
    await requireActive(companyId, startCapabilities(graphId, input));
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
    // An inactive offer capability leaves the architecture run as it was: no offer and no ledger write.
    if (!await isActive(companyId, 'architecture-grooming-offer')) return null;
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
    if (!await isActive(companyId, 'architecture-grooming-offer')) return results;
    for (const run of await runs(companyId)) {
      if (run.packId !== 'adlc' || run.graph?.id !== 'architecture-improvement' || run.status !== 'completed') continue;
      try { results.push(await recordCompletion(companyId, run.id)); }
      catch (error) { host.logger?.warn?.('Grooming offer deferred', { companyId, runId: run.id, error: error.message }); }
    }
    return results.filter(Boolean);
  }

  async function listOffers(companyId, projectId) {
    const offers = [];
    // Offers that cannot be answered are not shown. They stay in the ledger and return with the activation.
    if (!await isActive(companyId, 'architecture-grooming-offer')) return offers;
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
    await requireActive(companyId, ['architecture-grooming-offer']);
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

  /**
   * Shared due work plus interrupted offer starts. A claimed offer whose run never started
   * stays `starting`; only its claiming operator can resume it, so the host reminds them
   * once per claim instead of retrying the start itself.
   */
  function hostDueWork(state) {
    const due = dueWork(state, now());
    const linked = new Set(state.runs.filter(r => r.source?.kind === 'architecture-offer').map(r => r.source.offerId));
    for (const offer of Object.values(state.offers)) {
      if (offer.status !== 'starting' || linked.has(offer.offerId)) continue;
      for (const answer of offer.answers.filter(a => a.result?.status === 'starting'))
        due.push({ dueKey: 'offer-start:' + offer.offerId + ':' + answer.answerId, kind: 'architecture-offer-start', recordId: offer.offerId,
          dueAt: offer.createdAt, owner: answer.operatorId, answerId: answer.answerId });
    }
    return due.sort((a, b) => a.dueKey.localeCompare(b.dueKey));
  }

  async function ledgerView(companyId, projectId) {
    const key = await projectKey(companyId, { projectId });
    const ledger = await ledgers.read(companyId, key);
    const state = foldLedger(ledger);
    return { ...key, revision: ledger.revision, settings: state.settings.at(-1)?.to ?? {}, findings: state.findings, observations: state.observations,
      occurrences: state.occurrences, exemptions: state.exemptions, handoffs: state.handoffs, offers: state.offers,
      prevention: state.prevention, decisions: state.decisions, due: hostDueWork(state),
      reminders: await reminders.list(companyId, key) };
  }

  // Delivery, closure and prevention evidence: signed provider observations (new purposes of the
  // grooming-observation provider), Core records and the authenticated actor. See docs/grooming-closure.md.
  const attestor = createGroomingAttestor({ host, providers: evidenceProviders, now });
  const closure = createGroomingClosure({ engineFor, attestor, resolvePeReceipt, authorsOf, now });
  const prevention = createGroomingPrevention({ engineFor, attestor, now });

  /**
   * Record events from an authenticated LE, PE or human owner. Decisions, handoffs, offers and
   * revalidations are written only by their workflow transitions. A delivery is the observed
   * merge of a verification run, a closure is the authenticated PE's review of those receipts and
   * a prevention status is a verified lifecycle transition: none of them is copied from the
   * caller, so a self-reported "fixed" or "active" has no way in. `dryRun` returns the events the
   * host would write, after every observation and check, without writing them.
   */
  async function recordEvents({ companyId, actor, projectId, events, expectedRevision, dryRun = false }) {
    const roles = actor?.roles ?? [];
    if (!['lead-engineer', 'principal-engineer', 'human-owner'].some(role => roles.includes(role)))
      throw new AuthorizationError('Only the LE, PE or human owner may record grooming ledger observations');
    if (!Array.isArray(events) || !events.length) throw new Error('Pass events to record');
    const key = await projectKey(companyId, { projectId });
    if (!Number.isSafeInteger(expectedRevision)) throw new Error('Pass expectedRevision from grooming-ledger');
    const base = await ledgers.read(companyId, key);
    const resolved = resolveGroomingSettings(foldLedger(base).settings.at(-1)?.to);
    let staged = base;
    const prepared = [], proposals = [];
    for (const raw of events) {
      if (!recordableTypes.has(raw?.type)) throw new Error((raw?.type ?? 'unknown') + ' events are written only by their workflow transition');
      // A retry must resend identical content, so the caller fixes the observation time.
      if (typeof raw.at !== 'string' || !raw.at) throw new Error('Pass at with each recorded event so a retry is idempotent');
      if (raw.type === 'prevention-proposal') {
        proposals.push(dryRun ? { ruleId: raw.ruleId } : await prevention.recordProposal({ companyId, key, ledger: staged, actor, event: raw }));
        continue;
      }
      const recordedBy = { id: actor.id, kind: actor.kind, roles, executionId: actor.executionId ?? null };
      let event;
      if (raw.type === 'delivery') event = await closure.prepareDelivery({ companyId, key, ledger: staged, event: raw, actor });
      else if (raw.type === 'finding-status')
        event = raw.status === 'closed' ? await closure.prepareClosure({ companyId, key, ledger: staged, event: raw, actor })
          : closure.prepareFindingStatus({ ledger: staged, event: raw, actor });
      else if (raw.type === 'prevention-status') event = await prevention.prepareEvent({ companyId, key, ledger: staged, event: raw, actor });
      else if (raw.type === 'exemption') {
        if (!roles.includes('principal-engineer') || !string(raw.exemptionId)) throw new AuthorizationError('A named exemption requires PE review');
        const x = object(raw.record);
        for (const field of ['ruleId', 'fingerprint', 'owner', 'grantedAt', 'expiresAt']) if (!x[field]) throw new Error('Exemption needs ' + field);
        const prior = foldLedger(staged).exemptions[raw.exemptionId];
        if (prior && (prior.ruleId !== x.ruleId || prior.fingerprint !== x.fingerprint)) throw new Error('An exemption cannot be transferred to another rule or occurrence');
        if (x.status === 'removed') { if (!prior) throw new Error('Only a recorded exemption can be removed'); }
        else prevention.checkPreventionExemption(staged, x);
        event = { ...raw, record: { ...x, noticeAt: exemptionNoticeAt(x, resolved), noticeSent: false } };
      } else event = { ...raw };
      // A replay returns the stored event unchanged, including who first recorded it.
      if (event.revision === undefined) event = { ...event, recordedBy };
      staged = appendLedgerEvent(staged, event).ledger;
      prepared.push(event);
    }
    if (dryRun) return { dryRun: true, revision: base.revision, events: prepared, proposals };
    const result = prepared.length ? await ledgers.append(companyId, key, prepared, expectedRevision) : { revision: base.revision, appended: [] };
    return proposals.length ? { ...result, proposals: proposals.map(row => ({ id: row.id, ruleId: row.evidence?.[0]?.ruleId })) } : result;
  }

  // Read only the stored contract and candidate. Callers cannot choose a different baseline or PR.
  async function maintenanceEvidence({ companyId, projectId, runId, actor, operation }) {
    await assertOperation(companyId, operation);
    if (!actor?.roles?.some(role => ['principal-engineer', 'lead-engineer', 'human-owner'].includes(role)))
      throw new AuthorizationError('Maintenance evidence requires a project engineer or owner');
    const { engine } = await engineFor(companyId);
    const run = await engine.getRun(runId);
    if (run?.packId !== 'adlc' || run.graph?.id !== MAINTENANCE_WORKFLOW || run.input.paperclipCompanyId !== companyId ||
        run.input.projectId !== projectId) throw new Error('Maintenance run not found in this project');
    const handoff = validateGroomingHandoff(run.input.grooming_handoff);
    const { repository } = await projectKey(companyId, { projectId, repository: handoff.origin.repository });
    const output = id => run.nodeStates[id]?.status === 'completed' && run.nodeStates[id].attempts.at(-1)?.output;
    const contract = output('prepare-maintenance')?.adlcProductMethods?.maintenance_contract;
    if (!contract) throw new Error('Complete the maintenance contract first');
    const standalone = groomingKernel.isStandaloneMaintenance(contract);
    if (standalone) await requireActive(companyId, [STANDALONE_MAINTENANCE.capability]);
    if (operation === 'grooming-maintenance-inventory') {
      if (!standalone) throw new Error('The prepared contract did not request standalone maintenance');
      const inventory = await servicesFor({ companyId, run, actor }).groomingStandalone.observeContractInventory({
        run, projectId, repository, commitSha: contract.baselineSha, purpose: 'standalone-preview',
      });
      return { inventory, applicabilityDigest: groomingDigest(inventory), authorizes: false };
    }
    if (operation !== 'grooming-maintenance-receipt') throw new Error('Unknown maintenance evidence operation');
    const candidateOutput = output('implement-maintenance');
    const candidate = candidateOutput?.adlcProductMethods?.maintenance_candidate;
    if (!candidate) throw new Error('Complete the maintenance candidate first');
    const decisions = await engine.listDecisions({ runId });
    const admission = decisions.find(d => d.id === run.nodeStates['admit-maintenance'].attempts.at(-1)?.decisionId);
    if (admission?.status !== 'decided' || decisions.some(d => d.supersedes === admission.id)) throw new Error('A current maintenance admission is required');
    const receipt = groomingKernel.maintenanceAdmissionReceipt({
      maintenanceRun: { graphId: run.graph.id, runId }, handoff, contract, admission, candidate,
    });
    return { maintenance_admission_receipt: receipt, ...(standalone && {
      standalone_maintenance_admission: groomingKernel.standaloneMaintenanceAdmission({ receipt, contract, admission,
        applicability: admission.grooming.hostObserved?.contractInventory, change: candidateOutput.groomingStandalone?.change }),
    }) };
  }

  /** The delivery receipt subject the host derives for a verification run, or why it holds. Read-only. */
  async function inspectDelivery({ companyId, projectId, runId }) {
    const key = await projectKey(companyId, { projectId });
    return closure.inspectDelivery({ companyId, key, ledger: await ledgers.read(companyId, key), runId });
  }

  /** Re-verify an active prevention rule before relying on it. Read-only. */
  async function verifyPrevention({ companyId, projectId, ruleId }) {
    const key = await projectKey(companyId, { projectId });
    return prevention.verifyRecord({ companyId, key, ledger: await ledgers.read(companyId, key), ruleId });
  }

  /** Record an authenticated PE or human-owner decision on a grooming settings change. */
  async function recordSettingsDecision({ companyId, actor, projectId, change, role, outcome, reason, idempotencyKey }) {
    await requireActive(companyId, ['grooming-audit']);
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
    if (item.kind.startsWith('architecture-offer')) {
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
      'architecture-offer-start': 'Starting the grooming review for offer ' + item.recordId + ' was interrupted. The operator who chose it (' + (item.owner ?? 'unknown') + ') can choose **Resume audit start**; the review is not running yet.',
    };
    return '**Codebase grooming due (' + key.projectId + ')**\n\n' + (lines[item.kind] ?? item.kind) + '\n\nDue: ' + item.dueAt + ' · Key: `' + item.dueKey + '`';
  }

  /** Send each due reminder once per due key, rooted at the related grooming or architecture issue. */
  async function remindDue(companyId) {
    const sent = [];
    // The scheduler never writes for a company that has not opted in. Nothing is claimed, so the
    // reminders are sent once grooming is active again.
    const resolved = await resolveCapabilities(companyId);
    const audit = groomingCapabilityActive(resolved, 'grooming-audit'), offers = groomingCapabilityActive(resolved, 'architecture-grooming-offer');
    if (!audit && !offers) return sent;
    const allRuns = await runs(companyId);
    for (const key of await ledgers.keys(companyId)) {
      const state = foldLedger(await ledgers.read(companyId, key));
      for (const item of hostDueWork(state)) {
        if (offerKind(item.kind) ? !offers : !audit) continue;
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

  // ---- Limited merge delegation ---------------------------------------------

  async function projectSettings(companyId, projectId) {
    const config = await host.config.get(companyId);
    const settings = config?.adlcProjects?.[projectId];
    return settings ? { ...settings, id: projectId } : null;
  }

  /**
   * The grooming view of a carried clean-sync grant, built only from host state: the owner's
   * G5 decision on the source run, the source run's own handoff and head, project revocations
   * and recorded merges. A request field or agent evidence never supplies any of it. Returns
   * the grant, or reasons why grooming work needs exact approval instead.
   */
  async function delegatedGrant(companyId, run, state, pr, capabilities, engine) {
    const ref = run.input?.branch_sync?.grant;
    const reasons = [];
    if (!capabilities['grooming-merge-delegation'].enabled) reasons.push(capabilities['grooming-merge-delegation'].reason);
    const project = await projectSettings(companyId, run.input.projectId);
    if (!groomingDelegationOptIn(project)) reasons.push('Project ' + run.input.projectId + ' has not opted in to grooming merge delegation with branch sync and sync approval');
    if (reasons.length) return { grant: null, reasons };
    const source = state.runs?.[ref.sourceRun];
    const decisions = state.decisions ?? [];
    const g5 = source && decisions.find(d => d.id === source.nodeStates?.g5?.attempts?.at(-1)?.decisionId);
    const time = Date.parse(now());
    const authentic = source && hostedGrant(source, decisions, project, time);
    if (!authentic || authentic.id !== ref.id || ['failed', 'cancelled', 'rework_required'].includes(source.status))
      reasons.push('The original G5 grant is expired, withdrawn or unverified');
    else if (!isDeepStrictEqual(source.input?.grooming_handoff, run.input.grooming_handoff))
      reasons.push('The sync grant was issued for another grooming handoff');
    else if ((await authorsOf(engine, source)).has(g5.actor.id) || (await authorsOf(engine, run)).has(g5.actor.id))
      reasons.push('The author cannot issue a merge grant for their own work');
    if (!reasons.length) {
      try { await checkHostedDelegation({ db: host.db, run, project, state, now: time }); }
      catch (error) { reasons.push(error.message); }
    }
    if (reasons.length) return { grant: null, reasons };
    const consumed = Object.values(state.runs ?? {}).some(other => other.implementationMerges?.some(merge =>
      merge.syncAuthorization?.grantId === ref.id));
    const handoff = run.input.grooming_handoff;
    return { reasons: [], grant: { id: ref.id, gate: 'g5', sourceRunId: source.id,
      issuedAt: new Date(authentic.issuedAt).toISOString(), expiresAt: new Date(authentic.expiresAt).toISOString(),
      repository: pr.repository, pullNumber: pr.pullNumber, handoffId: handoff?.id, handoffRevision: handoff?.revision,
      approvedHeadSha: source.input.pr_head.headSha,
      issuer: { id: g5.actor.id, kind: g5.actor.kind, roles: g5.actor.roles ?? [], executionId: g5.actor.executionId ?? null },
      consumed } };
  }

  /**
   * Observe every sync from the granted head to the current head. The chain, its two-parent
   * merges of main and its overlap with the PR come from the branch sync rows Graph wrote after
   * reading GitHub (migration 041). The protected inventories and changed paths come from the
   * signed provider answer for exactly that chain. Anything unproven yields no qualifying sync.
   */
  async function observeProtectedInputs(companyId, { run, repository, pullNumber, headSha, grant }) {
    const none = reason => { host.logger?.warn?.('Grooming protected inputs unavailable', { companyId, runId: run?.id, reason }); return []; };
    if (run?.input?.paperclipCompanyId !== companyId) throw new AuthorizationError('Grooming run is outside this company');
    if (!grant || grant.id !== run.input.branch_sync?.grant?.id || grant.sourceRunId !== run.input.branch_sync.grant.sourceRun)
      return none('The grant does not belong to this run');
    const project = await projectSettings(companyId, run.input.projectId);
    if (!groomingDelegationOptIn(project) || String(project.repository ?? '').toLowerCase() !== String(repository).toLowerCase())
      return none('The project does not allow delegated grooming merges for this repository');
    let mapping;
    try { mapping = await resolvePureSyncMapping(host.db, { companyId, repositoryId: project.githubRepositoryId,
      pullNumber, fromHeadSha: grant.approvedHeadSha, toHeadSha: headSha }); }
    catch (error) { return none('The recorded branch syncs are unreadable: ' + error.message); }
    const steps = mapping?.steps ?? [];
    if (!steps.length) return none('No recorded branch sync leads from the approved head to this head');
    if (steps[0].sourceRunId !== grant.sourceRunId || steps.at(-1).successorRunId !== run.id ||
        steps.at(-1).syncId !== run.input.branch_sync.syncId || steps.at(-1).sourceRunId !== run.parentRunId ||
        !steps.every((step, index) => step.projectId === run.input.projectId && (!index || steps[index - 1].successorRunId === step.sourceRunId)))
      return none('The recorded branch syncs do not connect the granted run to this run');
    let observed;
    try {
      observed = await observer.observeSyncs({ companyId, projectId: run.input.projectId, repository: String(repository).toLowerCase(), runId: run.id, grant,
        pr: { repository, pullNumber, headSha },
        syncs: steps.map(step => ({ syncId: step.syncId, headBefore: step.fromHeadSha, headAfter: step.toHeadSha, baseBefore: step.oldBaseSha, baseAfter: step.newBaseSha })) });
    } catch (error) {
      return none('Protected inputs could not be observed: ' + error.message);
    }
    return observed.syncs.map((sync, index) => {
      const recorded = steps[index].mapping;
      const paths = sync.changes.flatMap(change => change.status === 'renamed' ? [change.from, change.to] : [change.path]).sort();
      const pathsMatch = paths.length === recorded.mainPathCount && new Set(paths).size === paths.length &&
        createHash('sha256').update(JSON.stringify(paths)).digest('hex') === recorded.mainPathDigest;
      const prior = observed.syncs[index - 1];
      const inventoriesMatch = !prior || isDeepStrictEqual([...prior.protectedAfter].sort(), [...sync.protectedBefore].sort());
      return { ...sync, base: 'main', cleanTwoParentMerge: recorded.parents?.length === 2,
        discoveryComplete: sync.discoveryComplete && pathsMatch && inventoriesMatch,
        ...((recorded.syncOnlyEligible !== true || recorded.documentationOnly !== true) && { exception: true }),
        changes: sync.changes.map(change => ({ ...change, overlapsPr: recorded.overlapCount !== 0 })), evidenceReceipt: observed.receipt };
    });
  }

  /** True when a grooming successor of this run may carry the clean-sync grant it would get. */
  async function delegationAllowed(companyId, projectId) {
    const capabilities = await resolveCapabilities(companyId);
    return capabilities['grooming-merge-delegation'].enabled && groomingDelegationOptIn(await projectSettings(companyId, projectId)) &&
      await observer.available(companyId, projectId);
  }

  async function grantMaxAgeHours(companyId, run, project) {
    if (run.input.standalone_maintenance_admission !== undefined) return null;
    if (!project?.ownerId || !await delegationAllowed(companyId, run.input.projectId)) return null;
    const { engine } = await engineFor(companyId);
    if ((await authorsOf(engine, run)).has(project.ownerId)) return null;
    const source = await engine.getRun(run.input.grooming_handoff.origin.sourceRunId);
    const request = source?.input?.grooming_request;
    if (!request || source.input.paperclipCompanyId !== companyId || request.projectId !== run.input.projectId) return null;
    return resolveGroomingSettings(request.settings).syncGrantMaxAgeHours;
  }

  // A verification run admitted through a maintenance receipt merges only after its
  // maintenance-change run routed verify-maintenance to exactly this run.
  async function checkMaintenanceDelivery(engine, companyId, run, pr) {
    const receipt = run.input?.maintenance_admission_receipt;
    if (receipt === undefined) return;
    const maintenance = typeof receipt?.maintenanceRunId === 'string' && await engine.getRun(receipt.maintenanceRunId);
    const route = maintenance?.nodeStates?.['verify-maintenance'];
    const decision = route?.status === 'completed' &&
      (await engine.listDecisions({ runId: maintenance.id })).find(d => d.id === route.attempts?.at(-1)?.decisionId);
    if (!decision || decision.outcome !== 'verification-requested' || decision.grooming?.verificationRunRef !== run.id)
      throw new Error('verify-maintenance has not routed the admitted maintenance change to this verification run');
    const artifact = (nodeId, kind) => maintenance.nodeStates[nodeId]?.attempts?.at(-1)?.output?.adlcProductMethods?.[kind];
    const contract = artifact('prepare-maintenance', 'maintenance_contract');
    const candidate = artifact('implement-maintenance', 'maintenance_candidate');
    const pull = await inspectMaintenancePull({ companyId, run, pr });
    if (pull?.headSha !== candidate.headSha || !pull.changes?.length) throw new Error('The admitted maintenance diff is unavailable for this head');
    const changedPaths = [...new Set(pull.changes.flatMap(change => [change.path, ...(change.previousPath ? [change.previousPath] : [])]))].sort();
    checkMaintenanceCandidate({ ...candidate, changedPaths }, contract);
    if (!isDeepStrictEqual(changedPaths, [...new Set(candidate.changedPaths)].sort()))
      throw new Error('The observed pull request diff differs from the admitted maintenance candidate');
  }

  /**
   * Decide the merge path for grooming-origin work before G5 and again before the merge
   * write. The shared groomingMergePath runs with the facts this host can actually observe;
   * a missing PE review receipt or live grooming check blocks both exact and delegated paths.
   */
  async function assertMergeAllowed({ companyId, run, state, pr = run?.input?.pr_head, stage, actor = null }) {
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
      // Disabling or lapsing the activation never turns grooming work into an ordinary merge: it stays blocked.
      const capabilities = await requireActive(companyId, ['grooming-remediation', 'downstream-grooming-enforcement']);
      const { engine } = await engineFor(companyId);
      const api = await groomingApi(companyId, engine, run.startedBy, 'assessGroomingMerge');
      const carried = Boolean(run.input.branch_sync?.grant);
      const standalone = run.input.standalone_maintenance_admission !== undefined;
      const project = await projectSettings(companyId, run.input.projectId);
      const isOwner = candidate => candidate?.kind === 'human' && candidate.roles?.includes('human-owner') &&
        (!project?.ownerId || candidate.id === project.ownerId);
      const gate = run.nodeStates.g5;
      const approval = gate?.status === 'completed' && state.decisions.find(row =>
        row.id === gate.attempts?.at(-1)?.decisionId && row.runId === run.id && row.nodeId === 'g5' && row.outcome === 'accept' &&
        row.status === 'decided' && !state.decisions.some(decision => decision.supersedes === row.id));
      const exactOwner = isOwner(stage === 'g5' ? actor : approval?.actor);
      const delegation = carried && !standalone && !exactOwner ? await delegatedGrant(companyId, run, state, pr, capabilities, engine) : { grant: null, reasons: [] };
      const decision = await api.assessGroomingMerge({ runId: run.id, grant: delegation.grant ?? undefined });
      if (!['exact', 'delegated'].includes(decision.path) || (decision.path === 'delegated' && !delegation.grant))
        throw new Error(decision.reasons?.join('; ') || 'The selected merge authority is unavailable');
      await checkMaintenanceDelivery(engine, companyId, run, pr);
      const reasons = [...delegation.reasons, ...(decision.reasons ?? [])];
      const delegated = decision.path === 'delegated';
      if (standalone && (delegated || (['g5', 'merge-write'].includes(stage) && !exactOwner)))
        throw new Error('Standalone maintenance requires human owner approval of the exact head');
      const ownerRequired = !delegated && (decision.effective === 'high' || carried);
      if (ownerRequired && stage === 'g5' && !exactOwner)
        throw new Error(decision.effective === 'high' ? 'High-risk work requires owner approval of the exact head'
          : 'The sync grant does not qualify for this grooming merge (' + reasons.join('; ') + '); the human owner must approve this exact head');
      if (ownerRequired && stage === 'merge-write' && !exactOwner)
        throw new Error('Grooming work requires the human owner to approve the exact head at G5');
      return { ...decision, reasons };
    } catch (error) {
      throw new GroomingMergeBlocked('Grooming-origin work cannot merge: ' + error.message, base);
    }
  }

  return {
    capabilities: capabilitiesFor, matrix: () => groomingCapabilityMatrix,
    resolveCapabilities, requireActive, blocker, runBlocker, assertOperation, capabilityReport, activationDraft, hostIdentity,
    servicesFor, projectKey, assertStart, recordCompletion, reconcileCompletions, listOffers, answerOffer,
    ledgerView, recordSettingsDecision, verifyPrevention, maintenanceEvidence,
    inspectDelivery: async args => { await assertOperation(args.companyId, 'grooming-inspect', {}); return inspectDelivery(args); },
    // Ledger writes need the activation before any record is read or validated.
    recordEvents: async args => { await assertOperation(args.companyId, 'grooming-record', { events: args.events }); return recordEvents(args); },
    recordPeReview, resolvePeReceipt, activeReviews, remindDue, tick, groomingOrigin, assertMergeAllowed,
    delegationAllowed, grantMaxAgeHours,
    digest: value => 'sha256:' + createHash('sha256').update(canonical(value)).digest('hex'),
  };
}

export { MAINTENANCE_WORKFLOW, GROOMING_WORKFLOW };
