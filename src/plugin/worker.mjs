import { canonical } from '../core/canonical.mjs';
import { hosted, assertRepair, deliveryMetrics, nativeTimes, childRun, repairContext, nativeTickets, deliveryAgents } from './hosted-delivery.mjs';
import { observeDeliveryChecks } from './adlc-implementation.mjs';
import { isRecoveryHeartbeat, provisionRecovery, recoverCompany, reportMissingRecovery } from './company-recovery.mjs';
import { verificationPolicy } from '../host/verification-policy.mjs';
import { githubAppConfigErrors } from './github-app-config.mjs';
import { projectGitHubAccess } from './project-github.mjs';
import { createAdlcContractVerify } from './adlc-contract-verify.mjs';
import { reconcileSeatRuntime } from './seat-runtime.mjs';
import { createUnitExecutionVerifier } from './scheduling-verify.mjs';
import { recordExecutionEvent } from './execution-facts.mjs';
import { createNativeCapacityReader } from './native-capacity-reader.mjs';
import { createGroomingHost, GROOMING_CAPABILITY_VERSION } from './grooming-host.mjs';
import { withholdGroomingSelfReview } from './grooming-visibility.mjs';
import { groomingActivationConfigErrors } from './grooming-activation.mjs';
import { createGroomingActivationGate } from './grooming-dispatch-gate.mjs';
// Ship the private component inside the integrity-checked worker artifact.
// Exporting a factory does not register an unauthenticated command or capability.
export { createGraphDecisionExports, createGraphContinuityHost } from './decisions-export.mjs';
import { createSeatDispatch } from './seat-dispatch.mjs';
import { implementationServices, executeImplementationRequests } from './adlc-implementation.mjs';
import { discoverAdlcMerges } from './adlc-merge-discovery.mjs';
import { createCapabilityCache } from './capability-cache.mjs';
import { AuthorizationError } from './auth-error.mjs';
import { definePlugin, runWorker } from '@paperclipai/plugin-sdk';
import { GraphEngine, CompanyControlPlane, CORE_RUNTIME, preflightPackChange, normalizeDeliveryLimits,
  DELIVERY_LIMIT_HARD_MAX, runValidationDigest } from '../core/index.mjs';
import { createWorkflowRuntime } from '../core/workflow-runtime.mjs';
import { assertAutomationModeCeiling } from '../host/automation-mode.mjs';
import { isPackActivated } from '../core/pack-activation.mjs';
import { loadCatalog, selectPack, resourceKey } from './catalog.mjs';
import { validateSettings } from './settings.mjs';
import { createGithubPacks, importedPacks } from './github-packs.mjs';
import { createPackRegistry } from './pack-registry.mjs';
import { createPackHostAdapterRegistry } from './pack-host-support.mjs';
import { trustedPackAdapters, adapterBundleDigest, modelSeatRules, mergeProducers, groomingKernel } from './trusted-pack-adapters.mjs';
import { runReviewSummary } from './run-review-summary.mjs';
import { createCreativeHostServices, findPackageRoot } from './creative-host-services.mjs';
import { loadSmallChangePilotHost } from './small-change-pilot-host.mjs';
import { finalizePackRuntimeValidation, getLatestPackRuntimeValidation } from './pack-runtime-recovery-store.mjs';
import { createPackRuntimeRecovery } from './pack-runtime-recovery.mjs';
import { createCompanyApi } from './company-api.mjs';
import { createChannelBridge } from './channel-bridge.mjs';
import { createShadowRuntime } from './shadow-runtime.mjs';
import { createTemporaryAgentRuntime } from './temporary-agent-runtime.mjs';
import { createTemporaryAgentParentResolver } from './temporary-agent-authority.mjs';
import { shadowAgentEligible } from './shadow-native.mjs';
import { assertNotShadowCommand } from './shadow-authority.mjs';
import { syncGraphDecision } from './native-decisions.mjs';
import { confirmationGateConfig, syncConfirmationGate } from './confirmation-gate.mjs';
import { syncProductDecisionCards } from './product-decisions.mjs';
import { recordIntervention, proposeInterventionImprovement, updateInterventionImprovement, interventionReport } from '../core/intervention-ledger.mjs';
import { reportingPlan } from './reporting.mjs';
import { createReportingLifecycle } from './reporting-lifecycle.mjs';
import { createDispatch } from './dispatch.mjs';
import { createWorkflowRunTool, createPaperclipWorkflowToolCommand,
  createCompanyWorkflowEngine } from './workflow-tools.mjs';
import { applyGraphConfigChange } from './graph-config-change.mjs';
import { createOwnerDispatchSingleflight } from './dispatch-control.mjs';
import { handoffSnapshot, isIndependentReview, projectReviewRun } from './review-context.mjs';
import {
  PaperclipStore, getDispatch, getGraphConfig, setGraphConfig, compareAndSetGraphConfig, patchGraphRoleBindings,
  getDispatchForRunIssue, hasDispatchForIssue,
  appendDispatchRequest, listDispatchRequests, getEvidenceProviders, setEvidenceProviders,
  companiesWithTemporaryWork, getPackRuntime, recordPackRuntime, listMergeRequests, listShadowAgentMetadata,
} from './store.mjs';

let host;
let dispatch;
let companyApi;
let channelBridge;
let shadowRuntime;
let temporaryAgentRuntime;
let packRegistry;
let packHostAdapters;
let creativeHostServices;
let smallChangePilot;
let groomingHost;
const ownerDispatches = createOwnerDispatchSingleflight();
const capabilityCache = createCapabilityCache(loadCompanyCapabilities);
function invalidateCapabilities(companyId) { capabilityCache.invalidate(companyId); }

const string = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const list = (value) => Array.isArray(value) ? value : [];
const errorMessage = (error) => error instanceof Error ? error.message : String(error);

const pick = (source, keys) => Object.fromEntries(keys.filter(key => key in source).map(key => [key, source[key]]));
const roleIn = (pack, role) => Boolean(pack.roles?.[role]);
const packRole = (pack, role) => resourceKey(pack.id, role);
const boundRole = (pack, role, bindings) => bindings[packRole(pack, role)] ?? (pack.id === 'adlc' ? bindings[role] : undefined);
function actorForPack(actor, pack) {
  return { ...actor, roles: [...new Set([...actor.roles,
    ...Object.keys(pack.roles ?? {}).filter((role) => actor.roles.includes(packRole(pack, role)) ||
      (pack.id === 'adlc' && actor.roles.includes(role)))])] };
}
async function requestedPack(payload, companyId) {
  return selectPack(await packRegistry.installed(companyId), string(payload.packId) ?? 'adlc', string(payload.packVersion));
}

const availableCapabilities = {
  'dashboard-read-model': '1.0.0',
  // Satisfies codebase-grooming@0.1.0 compatibility.requiredCapabilities. maintenance-admission
  // is advertised per company only while the grooming host enables it (see loadCompanyCapabilities).
  'codebase-grooming': GROOMING_CAPABILITY_VERSION,
};

async function companyCapabilities(companyId) { return capabilityCache.get(companyId); }

async function loadCompanyCapabilities(companyId) {
  const providers = await getEvidenceProviders(host.db, companyId);
  const capabilities = { ...availableCapabilities };
  if (smallChangePilot?.supportsCompany(companyId)) capabilities['adlc-small-change-pilot'] = '1.0.0';
  if (providers.some((item) => item.enabled !== false && item.kinds?.includes('release'))) capabilities['verified-release-event'] = '1.0.0';
  if (providers.some((item) => item.enabled !== false && item.kinds?.includes('metric'))) capabilities['sourced-metrics'] = '1.0.0';
  // maintenance-change requires this capability; it needs a trusted observer and operator opt-in.
  if ((await groomingHost?.capabilities(companyId))?.['maintenance-admission']?.enabled) capabilities['maintenance-admission'] = GROOMING_CAPABILITY_VERSION;
  const sessions = host.agents?.sessions;
  if (['create', 'sendMessage', 'close', 'list'].every((method) => typeof sessions?.[method] === 'function')) {
    const config = await getGraphConfig(host.db, companyId);
    const control = await new PaperclipStore(host.db, companyId).readControlMetadata();
    const ceoId = control?.organization?.ceo?.id;
    const policy = control?.shadowPolicy;
    if (policy?.enabled && ceoId && config.roleBindings?.ceo === ceoId) {
      const boundIds = [...new Set(Object.values(config.roleBindings ?? {}))]
        .filter((id) => typeof id === 'string' && id !== ceoId);
      // This load is shared by company requests and instance jobs. Read only
      // the eligibility fields here. Native Shadow operations check the live
      // agent and use the caller's company-scoped Host invocation.
      const agents = await listShadowAgentMetadata(host.db, companyId, boundIds);
      if (agents.some(agent => shadowAgentEligible(agent, policy))) {
        capabilities['shadow-review-execution'] = '1.0.0';
      }
    }
  }
  return { capabilities, providers };
}

async function managedReporting(companyId, pack, setup) {
  const managed = {};
  for (const roleId of Object.keys(pack.roles)) {
    const key = resourceKey(pack.id, roleId);
    const resolution = await host.agents.managed.get(key, companyId);
    if (resolution?.pluginKey !== host.manifest.id || resolution.resourceKind !== 'agent' ||
        resolution.resourceKey !== key || !resolution.agentId) throw new Error(`Managed agent ${key} is not owned by this plugin`);
    const agent = await host.agents.get(resolution.agentId, companyId);
    managed[roleId] = { ...resolution, agent };
  }
  return { managed, plan: reportingPlan(pack.roles, managed, companyId,
    setup.organization?.ceo?.id ? { ceo: setup.organization.ceo.id } : {}) };
}

async function prepareCompany(companyId, previous) {
  let company = previous;
  const { capabilities, providers } = await companyCapabilities(companyId);
  if (!company) {
    const store = new PaperclipStore(host.db, companyId);
    company = { store, capabilities,
      engine: new GraphEngine({ store, availableCapabilities: capabilities, mergeProducers,
        candidatePayload: (run, ref) => packHostAdapters.resolve(run.pack)?.descriptor.candidatePayload(run, ref) ?? null }),
      control: new CompanyControlPlane({ store, companyId, availableCapabilities: capabilities,
        trustedProviders: providers.filter((item) => item.enabled !== false).map((item) => item.id) }) };
  } else {
    Object.assign(company.capabilities, capabilities);
    for (const key of ['verified-release-event', 'sourced-metrics', 'shadow-review-execution']) {
      if (!Object.hasOwn(capabilities, key)) delete company.capabilities[key];
    }
    company.control.trustedProviders = new Set(providers.filter((item) => item.enabled !== false).map((item) => item.id));
  }
  return company;
}

async function engineFor(companyId) {
  const prepared = await packRegistry.forCompany(companyId);
  const catalog = packRegistry.catalog(companyId);
  const adapted = packHostAdapters.withEngine(prepared.engine, companyId, catalog);
  const engine = createCompanyWorkflowEngine({ engine: adapted, companyId, catalog, packHostAdapters,
    getSetup: () => prepared.control.getSetup() });
  return { ...prepared, engine };
}

// Grooming is opt-in: its runs are dispatched, resumed and retried only while their capabilities are active.
let groomingGate;
const assertGroomingRunActive = (companyId, run) => groomingGate.assertRunActive(companyId, run);

async function dispatchOwnerOnce(companyId, engine, runId, config) {
  return ownerDispatches.run(companyId, runId, () => dispatch.dispatchAfterCommit(companyId, engine, runId, config));
}

async function humanMembership(companyId, userId) {
  const members = await host.access.members.list({ companyId });
  return members.find((item) => item.principalType === 'user' && item.principalId === userId && item.status === 'active') ?? null;
}

async function trustedActor(companyId, hostActor, config, run) {
  if (hostActor?.actorType === 'user' && hostActor.userId) {
    const membership = await humanMembership(companyId, hostActor.userId);
    if (!membership) throw new AuthorizationError('Authenticated user has no active company membership');
    const roles = new Set(list(config.userRoles[hostActor.userId]));
    const projectId = run?.input?.projectId;
    const projectOwner = projectId ? (await host.config?.get(companyId))?.adlcProjects?.[projectId]?.ownerId : null;
    if (projectOwner) {
      roles.delete('human-owner');
      if (hostActor.userId === projectOwner) roles.add('human-owner');
    } else if (['owner', 'admin'].includes(membership.membershipRole)) roles.add('human-owner');
    return {
      actor: { id: hostActor.userId, kind: 'human', roles: [...roles], executionId: null },
      isAdministrator: ['owner', 'admin'].includes(membership.membershipRole),
    };
  }
  if (hostActor?.actorType === 'agent' && hostActor.agentId && hostActor.runId) {
    await assertNotShadowCommand(host.db, companyId, hostActor, host.manifest.id);
    const roles = Object.entries(config.roleBindings)
      .filter(([, agentId]) => agentId === hostActor.agentId)
      .map(([role]) => role);
    return { actor: { id: hostActor.agentId, kind: 'agent', roles, executionId: hostActor.runId }, isAdministrator: false };
  }
  throw new AuthorizationError('An authenticated Paperclip user or active agent run is required');
}

async function confirmGate({ companyId, engine, run, node, config }) {
  const confirmation = await confirmationGateConfig(host, companyId, run, node);
  if (confirmation) return syncConfirmationGate({ host, companyId, run, node, engine, trustedActor, config, confirmation });
}

async function assertIssue(companyId, issueId) {
  const issue = await host.issues.get(issueId, companyId);
  if (!issue) throw new Error('Paperclip issue not found in company');
  return issue;
}


async function assertRunIssue(engine, companyId, issueId, runId, actor, nodeId, operation, idempotencyKey) {
  const run = await engine.getRun(runId);
  if (!run) throw new Error('Graph run not found');
  if (actor.kind === 'agent') {
    const expectedDispatch = await dispatch.assertAgentCallback({ companyId, issueId, run, actor, nodeId, operation, idempotencyKey });
    return { run, expectedDispatch };
  } else if (run.input.paperclipIssueId !== issueId) {
    throw new AuthorizationError('Human Graph action must use its root Paperclip issue');
  }
  return { run };
}


async function command({ companyId, issueId, body, hostActor }) {
  await assertIssue(companyId, issueId);
  const payload = object(body);
  const operation = string(payload.operation);
  if (!operation) throw new Error('operation is required');
  const config = await getGraphConfig(host.db, companyId);
  const identity = await trustedActor(companyId, hostActor, config);
  const { isAdministrator } = identity;
  let { actor } = identity;
  if (operation === 'revalidate-run') {
    const runId = string(payload.runId);
    const reason = string(payload.reason);
    const idempotencyKey = string(payload.idempotencyKey);
    if (!runId || !reason || !idempotencyKey) throw new Error('runId, reason, and idempotencyKey are required for Pack revalidation');
    const { engine, store } = await engineFor(companyId);
    const run = await engine.getRun(runId);
    if (!run || run.input?.paperclipIssueId !== issueId) throw new Error('Pack revalidation must target a run rooted at this Paperclip issue');
    ({ actor } = await trustedActor(companyId, hostActor, config, run));
    if (actor.kind !== 'human' || !actor.roles.includes('human-owner')) throw new AuthorizationError('Pack revalidation requires a human owner');
    const recovery = createPackRuntimeRecovery({
      readSnapshot: async requestedCompany => {
        if (requestedCompany !== companyId) throw new Error('Pack revalidation company scope changed');
        return store.read();
      },
      resolveOwner: async ({ companyId: requestedCompany, claimedActor }) => {
        if (requestedCompany !== companyId) throw new Error('Pack revalidation company scope changed');
        const ownerConfig = await getGraphConfig(host.db, companyId);
        return (await trustedActor(companyId, claimedActor, ownerConfig, run)).actor;
      },
      resolveValidator: async pinnedRun => {
        const resolution = packHostAdapters.resolve(pinnedRun.pack);
        if (!resolution) return null;
        const scopedServices = typeof creativeHostServices.forRun === 'function'
          ? creativeHostServices.forRun({ companyId, run: pinnedRun }) : creativeHostServices.services;
        const api = resolution.descriptor.createHostApi({ engine, runValidationDigest,
          resolveActor: async () => { throw new Error('Read-only Pack validation cannot resolve actors for mutations'); },
          ...(scopedServices ? { services: scopedServices } : {}) });
        if (typeof api.validateRun !== 'function') return null;
        return { identity: resolution.identity, validateRun: api.validateRun.bind(api) };
      },
      finalizeValidation: fields => finalizePackRuntimeValidation(host.db, fields),
    });
    // Revalidation is intentionally append-only rather than idempotent: each explicit
    // owner request validates the snapshot read now, and Core's state-revision CAS
    // prevents duplicate concurrent attempts from attesting stale state.
    return recovery.revalidate({ companyId, runId, actor: hostActor, reason });
  }
  if (operation === 'configure') {
    if (!isAdministrator) throw new AuthorizationError('Only a company owner or admin may configure Graph settings');
    const { roleBindings, userRoles, defaultMode, deliveryLimits, deliveryLimitOverrides } = await validateSettings({
      payload, config, catalog: await packRegistry.installed(companyId), host, companyId });
    const { engine } = await engineFor(companyId);
    const changed = await applyGraphConfigChange({ companyId, db: host.db, engine, actor,
      reason: string(payload.reason) ?? 'Company owner configured Graph settings',
      idempotencyKey: string(payload.idempotencyKey) ?? undefined,
      type: 'actor_binding_configuration', kind: 'actor_binding_change', context: { issueId },
      patch: { roleBindings, userRoles, defaultMode, deliveryLimits, deliveryLimitOverrides },
      getConfig: getGraphConfig, compareAndSet: compareAndSetGraphConfig });
    invalidateCapabilities(companyId);
    return { configured: true, roleBindings: changed.config.roleBindings, userRoles: changed.config.userRoles,
      defaultMode: changed.config.defaultMode, deliveryLimits: changed.config.deliveryLimits,
      deliveryLimitOverrides: changed.config.deliveryLimitOverrides,
      decisionId: changed.decisionId, replayed: changed.replayed };
  }
  if (operation === 'org-reporting-plan' || operation === 'org-reporting-confirm') {
    const confirming = operation === 'org-reporting-confirm';
    if (!isAdministrator || actor.kind !== 'human') {
      throw new AuthorizationError(`Only a company owner or admin may ${confirming ? 'confirm' : 'align'} ADLC reporting`);
    }
    const reason = string(payload.reason);
    const planDecisionId = string(payload.planDecisionId);
    if (confirming && !planDecisionId) throw new Error('planDecisionId is required');
    if (!confirming && !reason) throw new Error('A reason is required to change agent reporting');
    const pack = await requestedPack(payload, companyId);
    const { engine, control } = await engineFor(companyId);
    const lifecycle = createReportingLifecycle({ engine, actor, companyId, issueId, pack,
      readSetup: () => control.getSetup(), readPlan: (setup) => managedReporting(companyId, pack, setup) });
    const idempotencyKey = string(payload.idempotencyKey);
    if (confirming) return { ...await lifecycle.confirm({ planDecisionId, idempotencyKey }), planDecisionId };
    return { ...await lifecycle.request({ reason, idempotencyKey }), pack: { id: pack.id, version: pack.version } };
  }
  if (operation === 'provision') {
    if (!isAdministrator) throw new AuthorizationError('Only a company owner or admin may provision ADLC agents and skills');
    const pack = await requestedPack(payload, companyId);
    if (Object.keys(pack.roles).some((role) => !host.manifest.agents?.some((item) => item.agentKey === packRole(pack, role))) ||
        Object.keys(pack.skills ?? {}).some((skill) => !host.manifest.skills?.some((item) => item.skillKey === resourceKey(pack.id, skill)))) {
      throw new Error("Installed manifest lacks this Pack's managed resources; reinstall the plugin with the Pack mounted");
    }
    const { engine } = await engineFor(companyId);
    await engine.recordDecision({ type: 'adlc_provisioning', status: 'approved', outcome: 'requested',
      reason: string(payload.reason) ?? 'Company owner requested ADLC Pack provisioning', actor,
      evidence: [{ kind: 'pack', id: pack.id, version: pack.version,
        roles: Object.keys(pack.roles), skills: Object.keys(pack.skills ?? {}),
        priorRoleBindings: config.roleBindings }], issueId,
      idempotencyKey: string(payload.idempotencyKey) && `${payload.idempotencyKey}:intent` });
    const skills = [];
    for (const skillId of Object.keys(pack.skills ?? {})) skills.push(await host.skills.managed.reconcile(resourceKey(pack.id, skillId), companyId));
    const agents = [], assignments = {};
    let roleBindings = { ...config.roleBindings };
    for (const roleId of Object.keys(pack.roles ?? {})) {
      const resolution = await host.agents.managed.reconcile(packRole(pack, roleId), companyId);
      agents.push(resolution);
      if (resolution.agentId && !roleBindings[packRole(pack, roleId)]) {
        roleBindings[packRole(pack, roleId)] = resolution.agentId;
        assignments[packRole(pack, roleId)] = resolution.agentId;
      }
    }
    roleBindings = (await patchGraphRoleBindings(host.db, companyId, assignments)).roleBindings;
    invalidateCapabilities(companyId);
    await engine.recordDecision({ type: 'adlc_provisioning', status: 'applied', outcome: 'reconciled',
      reason: string(payload.reason) ?? 'Company owner provisioned the ADLC Pack resources', actor,
      evidence: [{ kind: 'managed_agents', ids: agents.map((item) => item.agentId) },
        { kind: 'managed_skills', ids: skills.map((item) => item.skillId) },
        { kind: 'pack', id: pack.id, version: pack.version, roleBindings }],
      idempotencyKey: string(payload.idempotencyKey) && `${payload.idempotencyKey}:result` });
    return { agents, skills, roleBindings, recoveryAgent: await provisionRecovery(host, companyId) };
  }
  if (operation === 'reload-pack') {
    if (!isAdministrator) throw new AuthorizationError('Only a company owner or admin may reload the Pack');
    const { engine } = await engineFor(companyId);
    await engine.recordDecision({ type: 'pack_reload', status: 'approved', outcome: 'requested',
      reason: string(payload.reason) ?? 'Company owner requested a Pack reload', actor, issueId,
      evidence: [{ kind: 'catalog', releases: packRegistry.catalog(companyId).map((pack) => `${pack.id}@${pack.version}`) }],
      idempotencyKey: string(payload.idempotencyKey) && `${payload.idempotencyKey}:intent` });
    const pack = await packRegistry.reload(companyId, {
      packId: string(payload.packId) ?? 'adlc', version: string(payload.packVersion),
    });
    await engine.recordDecision({ type: 'pack_reload', status: 'applied', outcome: `${pack.id}@${pack.version}`,
      reason: string(payload.reason) ?? 'Company owner loaded a new Pack version', actor,
      evidence: [{ kind: 'pack', id: pack.id, version: pack.version,
        roleIds: Object.keys(pack.roles), skillIds: Object.keys(pack.skills ?? {}),
        documentDigests: Object.fromEntries(Object.entries(pack.roles).map(([id, role]) => [id, role.documentDigests ?? {}])) }],
      idempotencyKey: string(payload.idempotencyKey) && `${payload.idempotencyKey}:result` });
    return { pack: { id: pack.id, version: pack.version }, ready: packHostAdapters.statusPack(pack, companyId).available };
  }
  const { engine, control } = await engineFor(companyId);
  if (operation === 'product-decision' && !string(payload.runId)) {
    if (actor.kind === 'agent') {
      if (payload.status !== 'proposed') throw new AuthorizationError('An agent may only propose a product decision');
      if (await hasDispatchForIssue(host.db, companyId, issueId)) {
        throw new Error('Graph runId is required for a dispatched child issue');
      }
      await host.issues.assertCheckoutOwner({ issueId, companyId,
        actorAgentId: actor.id, actorRunId: actor.executionId });
    } else if (!isAdministrator) throw new AuthorizationError('A company owner or admin must record a standalone product decision');
    const feature = string(payload.feature);
    if (!feature) throw new Error('feature is required for a product decision');
    const result = await engine.recordProductDecision({
      feature, actor, status: payload.status, outcome: payload.outcome, reason: payload.reason,
      evidence: list(payload.evidence), supersedes: payload.supersedes,
      proposalId: payload.proposalId, changeScope: list(payload.changeScope), issueId,
      idempotencyKey: string(payload.idempotencyKey),
    });
    let nativeDecisions = [], nativeDecisionError = null;
    if (result.status === 'proposed') {
      try {
        nativeDecisions = await syncProductDecisionCards({ host, companyId, engine, control, config,
          trustedActor, issueId });
      } catch (error) { nativeDecisionError = errorMessage(error); }
    }
    return { result, productMemory: await engine.getProductMemory(feature), nativeDecisions, nativeDecisionError };
  }
  if (operation === 'workflow-inspect') {
    const runId = string(payload.runId);
    if (!runId) throw new Error('runId is required');
    const scopedRun = await engine.getRun(runId);
    if (!scopedRun || scopedRun.input?.paperclipCompanyId !== companyId ||
        scopedRun.input?.paperclipIssueId !== issueId) {
      throw new AuthorizationError('Run is not attached to this company issue');
    }
    if (actor.kind === 'agent') await host.issues.assertCheckoutOwner({
      issueId, companyId, actorAgentId: actor.id, actorRunId: actor.executionId,
    });
    const { handle } = await createWorkflowRuntime({ engine }).inspect(runId);
    return { handle };
  }
  if (operation === 'start' || operation === 'workflow-start') {
    const workflowTool = operation === 'workflow-start';
    if (workflowTool && !['packId', 'packVersion', 'graphId', 'graphVersion'].every((key) => string(payload[key]))) {
      throw new Error('Exact workflow reference is required');
    }
    const pack = await requestedPack(payload, companyId);
    const graphId = string(payload.graphId);
    const explicitVersion = string(payload.graphVersion) ?? undefined;
    if (Object.hasOwn(payload, 'graphVersion') && explicitVersion === undefined) {
      throw new Error('graphVersion must be a non-blank string');
    }
    const graphVersion = explicitVersion ?? modelSeatRules.targetEntryVersion(pack, graphId, payload.input, {portable: graphId === 'implementation'});
    const graph = pack.graphs.find((item) => item.id === graphId &&
      (graphVersion === undefined || item.version === graphVersion));
    if (graphVersion && !graph) throw new Error('Exact Graph version is not installed');
    if (workflowTool && (pack.id !== payload.packId || pack.version !== payload.packVersion ||
        !graph || graph.version !== payload.graphVersion || !graph.workflowContract)) {
      throw new Error('Exact contracted workflow is not installed');
    }
    const requestedMode = string(payload.mode) ?? config.defaultMode;
    const mode = requestedMode === 'full-auto' ? 'autonomous' : requestedMode;
    if (!['manual', 'assisted', 'autonomous'].includes(mode)) throw new Error('Unknown decision mode');
    const setup = await control.getSetup();
    if (!isPackActivated(setup.enabledPacks, pack.id, pack.version)) throw new Error('Pack is not enabled for this company');
    const installed = packRegistry.catalog(companyId);
    const visited = new Set();
    function assertChildHostSupport(currentGraph, currentPack) {
      const key = `${currentPack.id}@${currentPack.version}:${currentGraph.id}@${currentGraph.version}`;
      if (visited.has(key)) return;
      visited.add(key);
      for (const node of currentGraph.nodes.filter((item) => item.type === 'workflow')) {
        const ref = node.workflow;
        const childPack = installed.find((item) => item.id === ref.packId && item.version === ref.packVersion);
        const childGraph = childPack?.graphs.find((item) => item.id === ref.graphId && item.version === ref.graphVersion);
        if (!childGraph || !isPackActivated(setup.enabledPacks, ref.packId, ref.packVersion)) {
          throw new Error('Exact child workflow Pack and Graph must be installed and enabled');
        }
        packHostAdapters.assertPackStart(childPack, ref.graphId, companyId);
        if (packHostAdapters.resolve(childPack) || packHostAdapters.requiresAdapter(childPack, ref.graphId)) {
          packHostAdapters.assertChildStart(childPack, ref.graphId, companyId);
        }
        assertChildHostSupport(childGraph, childPack);
      }
    }
    packHostAdapters.assertPackStart(pack, graphId, companyId);
    if (graph) assertChildHostSupport(graph, pack);
    const projectId = (await assertIssue(companyId, issueId)).projectId ?? undefined;
    if (projectId) ({ actor } = await trustedActor(companyId, hostActor, config, { input: { projectId } }));
    const packActor = actorForPack(actor, pack);
    if (!list(pack.graphStartRoles?.[graphId]).some((role) => packActor.roles.includes(role))) throw new AuthorizationError('Actor role cannot start this Graph');
    if (actor.kind === 'agent') await host.issues.assertCheckoutOwner({
      issueId, companyId, actorAgentId: actor.id, actorRunId: actor.executionId,
    });
    const { goalContext: _untrustedGoalContext, ...input } = workflowTool
      ? { workflowInput: payload.workflowInput } : object(payload.input);
    const parent = input.parentRunId ? await engine.getRun(input.parentRunId) : null;
    const deliveryId = parent?.input?.deliveryId ?? parent?.input?.paperclipIssueId ?? issueId;
    const usesAutomationCeiling = (pack.id === 'adlc' && graphId === 'verification' && verificationPolicy(graph).automationCeiling)
      || (pack.id === 'creative-team' && graphId === 'g3-visual-contract' &&
        graph?.nodes.some(node => node.id === 'g3' && node.decisionType === 'g3-visual-auto-approval'));
    if (groomingKernel.isGroomingGraph(graphId) || input.grooming_handoff !== undefined) {
      await groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId, input,
        offerToken: string(payload.groomingOfferToken) });
    }
    if (usesAutomationCeiling && projectId) {
      const operator = await host.config?.get(companyId);
      const project = operator?.adlcProjects?.[projectId];
      assertAutomationModeCeiling(mode, project ?? {});
    }
    let actions = [];
    const runtime = createWorkflowRuntime({ engine, dispatch: async (run) => {
      actions = await dispatch.dispatchAfterCommit(companyId, engine, run.id, config);
    } });
    const { run, handle, ...errors } = await runtime.start({
      packId: pack.id, packVersion: pack.version, graphId, graphVersion, mode,
      input: { ...input, deliveryId, paperclipIssueId: issueId, paperclipCompanyId: companyId,
        projectId },
      actor: packActor, deliveryLimits: config.deliveryLimitOverrides ?? config.deliveryLimits, idempotencyKey: string(payload.idempotencyKey),
    });
    return { ...(workflowTool ? { handle } : { run }), dispatch: actions, ...errors };
  }
  const runId = string(payload.runId);
  if (!runId) throw new Error('runId is required');
  const nodeId = string(payload.nodeId);
  let dispatchRun, expectedDispatch, targetRun;
  if (operation !== 'dispatch') {
    const callbackOperation = operation === 'decide' && payload.outcome === 'human' ? 'escalate' : operation;
    const checked = await assertRunIssue(engine, companyId, issueId, runId, actor, nodeId,
      callbackOperation, string(payload.idempotencyKey));
    const { run } = checked;
    targetRun = run;
    expectedDispatch = checked.expectedDispatch;
    if (actor.kind === 'human' && run.input?.projectId) {
      ({ actor } = await trustedActor(companyId, hostActor, config, run));
    }
  } else {
    dispatchRun = await engine.getRun(runId);
    if (actor.kind === 'human' && dispatchRun?.input?.projectId) {
      ({ actor } = await trustedActor(companyId, hostActor, config, dispatchRun));
    }
    if (!dispatchRun || dispatchRun.input.paperclipIssueId !== issueId || actor.kind !== 'human' ||
      !actor.roles.includes('human-owner')) throw new AuthorizationError('Dispatch must use the root issue and a human owner');
  }
  // Revoking or lapsing the activation stops grooming work where it is. Resuming or retrying it waits for
  // the operator to confirm the activation again; ordinary runs never reach this check.
  if (['resume', 'retry-node'].includes(operation)) await assertGroomingRunActive(companyId, await engine.getRun(runId));
  if (operation === 'schedule-status' || operation === 'schedule-admit') {
    const run = await engine.getRun(runId);
    if (actor.kind !== 'agent' || run?.input?.paperclipCompanyId !== companyId || nodeId !== 'build-tickets' ||
        !Number.isSafeInteger(payload.attempt) || payload.attempt !== expectedDispatch?.attempt ||
        !run.input?.projectId || !run.deliveryKey) throw new AuthorizationError('Scheduling requires the authenticated Lead build and project');
    const reader = createNativeCapacityReader({ctx:host,runId,nodeId,attempt:payload.attempt});
    const result = await reader.inspect({companyId,projectId:run.input.projectId,deliveryKey:run.deliveryKey,actor});
    if (!result.authorized) throw new AuthorizationError('Scheduling caller is not the current native checkout owner');
    if (operation === 'schedule-status') return { result };
    return { admitted:false, refusal:{status:'deferred_policy',code:result.reason} };
  }
  if (operation === 'schedule-enable') {
    if (actor.kind !== 'human' || !actor.roles.includes('human-owner')) throw new AuthorizationError('Project owner required to enable scheduling');
    // No host-enforced exclusion or authoritative parent-obligation reader is
    // available yet. Refuse enable instead of accepting a supplied report.
    return { enabled:false, code:'legacy_exclusion_unverified' };
  }
  if (operation === 'verify-unit-execution') {
    const run = await engine.getRun(runId);
    if (actor.kind !== 'agent' || run?.input?.paperclipCompanyId !== companyId || run.packId !== 'adlc' ||
        !['implementation', 'implementation-continue'].includes(run.graph?.id) || nodeId !== 'build-tickets')
      throw new AuthorizationError('Unit verification requires the authenticated Lead build in this company');
    if (!nodeId || !Number.isSafeInteger(payload.attempt) || payload.attempt < 1 ||
        payload.attempt !== expectedDispatch?.attempt || !string(payload.unitId) || !string(payload.entryId))
      throw new Error('Current build attempt, unitId and entryId are required');
    const result = await engine.verifyUnitExecution({ runId, nodeId, actor, attempt: payload.attempt,
      unitId: string(payload.unitId), entryId: string(payload.entryId) });
    return { result };
  }
  if ((operation === 'decide' && payload.outcome !== 'human') || operation === 'resolve-human-gate') {
    const run = await engine.getRun(runId);
    const node = run.graph.nodes.find(item => item.id === nodeId);
    if (await confirmationGateConfig(host, companyId, run, node)) {
      throw new AuthorizationError('This gate requires the Paperclip approval manifest confirmation');
    }
  }
  const common = { runId, nodeId, actor, expectedDispatch, idempotencyKey: string(payload.idempotencyKey) };
  // Grooming decisions carry a structured payload that the ADLC adapter validates and Core
  // persists. The host recomputes host-route payloads, such as revalidation facts, itself.
  const grooming = groomingKernel.isGroomingGraph(targetRun?.graph?.id) && payload.grooming && typeof payload.grooming === 'object' &&
    !Array.isArray(payload.grooming) ? { grooming: payload.grooming } : {};
  if (targetRun?.input?.grooming_handoff && nodeId === 'g5' && ['decide', 'escalate', 'resolve-human-gate'].includes(operation) &&
      list(payload.evidence).some(item => item?.kind === 'clean_sync_grant')) {
    throw new AuthorizationError('Issue a grooming sync grant from the native Paperclip owner decision');
  }
  let result;
  const revision = operation === 'self-review' && payload.revisedArtifact && payload.revisedPayload;
  if (hosted(targetRun) && ((operation === 'submit' && targetRun.nodeStates[nodeId]?.status === 'pending') || revision)) {
    const candidate = revision ? { [payload.revisedArtifact.kind]: payload.revisedPayload } : payload.payloads;
    assertRepair(targetRun,nodeId,candidate);
    if (nodeId === 'plan-tickets') {
      const agents = await deliveryAgents(host,companyId,targetRun,config);
      if (candidate?.technical_tickets?.tickets?.some(t => !agents.includes(t.assignee) || t.assignee === actor.id))
        throw Error('Assign tickets to independent bound developers or project deliveryAgentIds');
    }
    if (nodeId === 'build-tickets') {
      const tickets = await nativeTickets({host,companyId,run:targetRun,readOnly:true,parentId:issueId,lead:actor.id,
        decisions:await engine.listDecisions({runId}),agents:await deliveryAgents(host,companyId,targetRun,config)});
      const ledger = candidate?.completion_ledger;
      for (const row of ledger?.done ?? []) {
        const ticket = tickets.find(t => t.ticketId === row.ticketId);
        if (ticket?.status !== 'done' || canonical(ticket.row) !== canonical(row))
          throw Error('Ledger must match current verified ticket receipts');
      }
    }
  }
  if (operation === 'submit') result = await engine.submitNode({
    ...common, output: object(payload.output), artifacts: list(payload.artifacts), evidence: list(payload.evidence),
    payloads: object(payload.payloads),
    decisionIds: list(payload.decisionIds),
    productDecisionRefs: payload.productDecisionRefs === undefined ? undefined : list(payload.productDecisionRefs),
    approvedChangeDecisionId: payload.approvedChangeDecisionId,
    changeScope: payload.changeScope,
  });
  else if (operation === 'record-work-decision') result = await engine.recordWorkDecision({
    ...common, category: payload.category, question: payload.question,
    options: list(payload.options), outcome: payload.outcome, reason: payload.reason,
    evidence: list(payload.evidence), ruleRef: payload.ruleRef,
    productDecisionRefs: payload.productDecisionRefs === undefined ? undefined : list(payload.productDecisionRefs),
    behaviorImpact: payload.behaviorImpact, changeScope: payload.changeScope,
  });
  else if (operation === 'self-review') result = await engine.recordSelfReview({
    ...common, artifactVersion: payload.artifactVersion, findings: list(payload.findings),
    fixes: list(payload.fixes), evidence: list(payload.evidence), revisedArtifact: payload.revisedArtifact ?? null,
    revisedPayload: payload.revisedPayload,
  });
  else if (operation === 'review') result = await engine.reviewWork({
    ...common, outcome: payload.outcome, reason: payload.reason, expectedRunDigest: payload.expectedRunDigest,
    evidence: list(payload.evidence), knownRisks: list(payload.knownRisks),
  });
  else if (operation === 'decide') result = await engine.decideNode({
    ...common, outcome: payload.outcome, reason: payload.reason, expectedRunDigest: payload.expectedRunDigest,
    evidence: list(payload.evidence), artifacts: list(payload.artifacts), options: list(payload.options), ...grooming,
  });
  else if (operation === 'escalate') result = await engine.escalateNode({
    ...common, reason: payload.reason, evidence: list(payload.evidence), options: list(payload.options),
  });
  else if (operation === 'resolve-human-gate') result = await engine.resolveHumanGate({
    ...common, outcome: payload.outcome, reason: payload.reason, expectedDecisionId: payload.expectedDecisionId, expectedRunDigest: payload.expectedRunDigest, evidence: list(payload.evidence),
    artifacts: list(payload.artifacts), options: list(payload.options), ...grooming,
  });
  else if (operation === 'pause' || operation === 'resume') {
    if (actor.kind !== 'human' || !actor.roles.includes('human-owner')) throw new AuthorizationError('A human owner is required for run control');
    result = await engine[operation === 'pause' ? 'pauseRun' : 'resumeRun']({ runId, actor, reason: payload.reason, idempotencyKey: common.idempotencyKey });
  }
  else if (operation === 'open-conflict') result = await engine.openConflict({
    ...common, positions: payload.positions, options: list(payload.options),
    positionDecisionIds: payload.positionDecisionIds, negotiation: list(payload.negotiation),
    unresolved: list(payload.unresolved), reason: payload.reason,
  });
  else if (operation === 'record-conflict-position') result = await engine.recordConflictPosition({
    ...common, side: payload.side, stance: payload.stance, reason: payload.reason,
    dimensions: payload.dimensions, nonNegotiables: list(payload.nonNegotiables), evidence: list(payload.evidence),
  });
  else if (operation === 'resolve-conflict') result = await engine.resolveConflict({
    runId, conflictId: payload.conflictId, actor, outcome: payload.outcome,
    reason: payload.reason, evidence: list(payload.evidence), expectedRunDigest: payload.expectedRunDigest,
    idempotencyKey: common.idempotencyKey,
  });
  else if (operation === 'resolve-rework-limit') result = await engine.resolveReworkLimit({
    runId, actor, outcome: payload.outcome, reason: payload.reason, expectedDecisionId: payload.expectedDecisionId, expectedRunDigest: payload.expectedRunDigest, idempotencyKey: common.idempotencyKey,
  });
  else if (operation === 'retry-node') {
    if (actor.kind !== 'human' || !actor.roles.includes('human-owner')) throw new AuthorizationError('A company owner or authorized human owner must retry a node');
    if (typeof payload.reason !== 'string' || !payload.reason.trim()) throw new Error('reason is required');
    result = await dispatch.retryNode(companyId, engine, { ...common, reason: payload.reason });
  }
  else if (operation === 'invalidate-evidence') {
    if (actor.kind !== 'human' || !actor.roles.includes('human-owner')) throw new AuthorizationError('A human owner is required to invalidate evidence');
    result = await engine.invalidateEvidence({ ...common, reason: payload.reason, affectedNodeIds: payload.affectedNodeIds });
  }
  else if (operation === 'record-delivery-event') {
    if (actor.kind !== 'human' || !actor.roles.includes('human-owner')) throw new AuthorizationError('A human owner must record delivery resource or correction events');
    const event = object(payload.event);
    if (!['resource', 'implementation_correction'].includes(event.kind)) throw new Error('This host records checks from accepted Graph nodes');
    result = await engine.recordDeliveryEvent({ runId, actor, event, idempotencyKey: common.idempotencyKey });
  }
  else if (operation === 'record-intervention') result = await recordIntervention(engine, {
    ...common, kind: payload.kind, reason: payload.reason, evidence: list(payload.evidence),
    outcomeSignal: payload.outcomeSignal,
  });
  else if (operation === 'propose-improvement') result = await proposeInterventionImprovement(engine, {
    ...common, interventionIds: list(payload.interventionIds), mechanism: payload.mechanism,
    expectedOutcome: payload.expectedOutcome, evidence: list(payload.evidence),
  });
  else if (operation === 'update-improvement') result = await updateInterventionImprovement(engine, {
    ...common, previousDecisionId: payload.previousDecisionId, status: payload.status,
    reason: payload.reason, evidence: list(payload.evidence), outcomeSignal: payload.outcomeSignal,
  });
  else if (operation === 'product-decision') result = await engine.recordProductDecision({
    feature: payload.feature, actor, status: payload.status,
    outcome: payload.outcome, reason: payload.reason, evidence: list(payload.evidence),
    supersedes: payload.supersedes, runId, nodeId, expectedDispatch, changeScope: list(payload.changeScope),
    proposalId: payload.proposalId,
    idempotencyKey: common.idempotencyKey,
  });
  else if (operation === 'dispatch') {
    const reason = string(payload.reason);
    if (!reason) throw new Error('Dispatch recovery reason is required');
    const decision = await appendDispatchRequest(host.db, { companyId, runId, issueId, actor, reason,
      feature: string(dispatchRun.input.feature), packId: dispatchRun.packId, packVersion: dispatchRun.packVersion,
      graphId: dispatchRun.graph.id, graphVersion: dispatchRun.graph.version,
      idempotencyKey: common.idempotencyKey });
    result = { requested: true, decisionId: decision.id };
  }
  else throw new Error(`Unknown Graph operation: ${operation}`);
  let productDecisions = [], productDecisionError = null;
  if (operation === 'product-decision' && result.status === 'proposed') {
    try {
      productDecisions = await syncProductDecisionCards({ host, companyId, engine, control, config,
        trustedActor, issueId: result.issueId });
    } catch (error) { productDecisionError = errorMessage(error); }
  }
  const dispatchId = operation === 'submit' ? result?.standardRoute?.targetRunId ?? runId : runId;
  const actions = operation === 'dispatch' ? await dispatchOwnerOnce(companyId, engine, runId, config)
    : await dispatch.dispatchAfterCommit(companyId, engine, dispatchId, config);
  const response = { result, run: null, dispatch: actions, productDecisions, productDecisionError };
  try {
    const finished = await engine.getRun(runId);
    if (finished?.packId === 'adlc' && finished.graph?.id === 'architecture-improvement' && finished.status === 'completed') {
      response.groomingOffer = await groomingHost.recordCompletion(companyId, runId);
    }
  } catch (error) { response.groomingOfferError = errorMessage(error); }
  try {
    const updatedRun = withholdGroomingSelfReview(await engine.getRun(runId));
    const agentDispatch = actor.kind === 'agent' ? await getDispatchForRunIssue(host.db, companyId, issueId, runId) : null;
    if (actor.kind === 'agent' && !agentDispatch) return response;
    response.run = agentDispatch && isIndependentReview(updatedRun, nodeId, agentDispatch.phase)
      ? projectReviewRun(updatedRun, nodeId, agentDispatch.phase, {
        includeSupervisorRequirements: agentDispatch.attempt === updatedRun.nodeStates[nodeId]?.attempts?.length,
      }) : updatedRun;
  } catch (error) { response.readbackError = errorMessage(error); }
  return response;
}

// Company-scoped codebase-grooming operations: offers, ledger, observations and checks.
// Authority is resolved per project; no response or check trusts caller-supplied host facts.
async function groomingCommand({ companyId, hostActor, operation, payload }) {
  const config = await getGraphConfig(host.db, companyId);
  const projectId = string(payload.projectId);
  const resolved = await trustedActor(companyId, hostActor, config, projectId ? { input: { projectId } } : undefined);
  const actor = actorForPack(resolved.actor, await requestedPack({}, companyId));
  const engineer = ['lead-engineer', 'principal-engineer', 'human-owner'].some(role => actor.roles.includes(role));
  if (actor.kind !== 'human' && !engineer) throw new AuthorizationError('Codebase grooming needs a company member, the LE or the PE');
  const needProject = () => { if (!projectId) throw new Error('projectId is required'); return projectId; };
  // Read-only commands stay available. Every other command needs its capabilities active now, checked before it
  // reads or writes anything. A new command is held to the audit capability until it is listed in grooming-host.mjs.
  await groomingHost.assertOperation(companyId, operation, payload);
  if (operation === 'grooming-capabilities') return { ...await groomingHost.capabilityReport(companyId), matrix: groomingHost.matrix() };
  if (operation === 'grooming-activation-draft') {
    // The draft writes nothing. A human owner or admin reads it and saves it as plugin configuration.
    if (actor.kind !== 'human' || !(resolved.isAdministrator || actor.roles.includes('human-owner'))) throw new AuthorizationError('A human owner or admin must prepare the grooming activation');
    return { activation: await groomingHost.activationDraft(companyId, { acknowledgedBy: string(payload.acknowledgedBy) ?? undefined,
      capabilities: payload.capabilities === undefined ? undefined : list(payload.capabilities).map(String), expiresAt: string(payload.expiresAt) ?? undefined }),
      written: false, ...pick(await groomingHost.capabilityReport(companyId), ['host', 'pack', 'statement', 'help']) };
  }
  if (operation === 'grooming-offers') {
    const blocked = await groomingHost.blocker(companyId, ['architecture-grooming-offer']);
    if (blocked) return { offers: [], blocked };
    if (actor.kind === 'human') await groomingHost.reconcileCompletions(companyId);
    return { offers: await groomingHost.listOffers(companyId, projectId) };
  }
  if (operation === 'grooming-offer-answer') {
    return groomingHost.answerOffer({ companyId, actor, hostActor, projectId: needProject(),
      offerId: string(payload.offerId), answer: object(payload.answer) });
  }
  if (operation === 'grooming-ledger') return groomingHost.ledgerView(companyId, needProject());
  if (operation === 'grooming-maintenance-inventory' || operation === 'grooming-maintenance-receipt') {
    const runId = string(payload.runId);
    if (!runId) throw new Error('runId is required');
    return groomingHost.maintenanceEvidence({ companyId, projectId: needProject(), runId, actor, operation });
  }
  if (operation === 'grooming-inspect-delivery') {
    const runId = string(payload.runId);
    if (!runId) throw new Error('runId is required');
    return groomingHost.inspectDelivery({ companyId, projectId: needProject(), runId });
  }
  if (operation === 'grooming-verify-prevention') {
    const ruleId = string(payload.ruleId);
    if (!ruleId) throw new Error('ruleId is required');
    return groomingHost.verifyPrevention({ companyId, projectId: needProject(), ruleId });
  }
  if (operation === 'grooming-inspect') {
    const runId = string(payload.runId);
    if (!runId) throw new Error('runId is required');
    const key = await groomingHost.projectKey(companyId, { projectId: needProject() });
    const { engine } = await engineFor(companyId);
    const api = packHostAdapters.hostApiFor({ companyId, engine, actor, pack: await requestedPack({}, companyId) });
    if (!api.inspectGrooming) throw new Error('The installed ADLC adapter cannot inspect grooming approvals');
    return api.inspectGrooming({ runId, ...key });
  }
  if (operation === 'grooming-due') return { due: (await groomingHost.ledgerView(companyId, needProject())).due };
  if (operation === 'grooming-record') {
    // Delivery, closure and prevention events carry only the names the host needs (finding, run, rule, transition and the PE's own checks).
    // The host observes the merge, binds the reviewer to the authenticated actor and rebuilds every record. dryRun writes nothing.
    return groomingHost.recordEvents({ companyId, actor, projectId: needProject(), events: list(payload.events), dryRun: payload.dryRun === true,
      expectedRevision: Number.isSafeInteger(payload.expectedRevision) ? payload.expectedRevision : undefined });
  }
  if (operation === 'grooming-settings-decision') {
    const reason = string(payload.reason), idempotencyKey = string(payload.idempotencyKey);
    if (!reason || !idempotencyKey) throw new Error('reason and idempotencyKey are required');
    return groomingHost.recordSettingsDecision({ companyId, actor, projectId: needProject(), change: object(payload.change),
      role: string(payload.role), outcome: string(payload.outcome), reason, idempotencyKey });
  }
  if (operation === 'grooming-merge-check') {
    const runId = string(payload.runId);
    if (!runId) throw new Error('runId is required');
    const store = (await packRegistry.forCompany(companyId)).store;
    const state = await store.read();
    const run = state?.runs?.[runId];
    if (!run) throw new Error('Graph run not found');
    try {
      const origin = await groomingHost.groomingOrigin(companyId, run, state);
      if (!origin) return { groomingOrigin: false, path: 'standard', reasons: ['No grooming provenance found for this run or PR'] };
      // Reports the path the guard would take; it authorizes nothing.
      const decision = await groomingHost.assertMergeAllowed({ companyId, run, state, stage: 'check' });
      return { groomingOrigin: true, path: decision.path, reasons: decision.reasons, authorizes: false };
    } catch (error) {
      if (error?.code !== 'grooming-merge-blocked') throw error;
      return { groomingOrigin: true, path: 'blocked', reason: error.message, details: error.details, authorizes: false };
    }
  }
  if (operation === 'grooming-pe-review') {
    const reason = string(payload.reason), idempotencyKey = string(payload.idempotencyKey);
    if (!reason || !idempotencyKey) throw new Error('reason and idempotencyKey are required');
    return groomingHost.recordPeReview({ companyId, actor, runId: string(payload.runId), outcome: string(payload.outcome),
      evidenceRef: string(payload.evidenceRef), reason, idempotencyKey });
  }
  if (operation === 'grooming-reconcile-offers') {
    if (actor.kind !== 'human' || !(resolved.isAdministrator || actor.roles.includes('human-owner'))) throw new AuthorizationError('A human owner or admin is required');
    return { offers: await groomingHost.reconcileCompletions(companyId) };
  }
  throw new Error(`Unknown grooming operation: ${operation}`);
}

async function dashboard(companyId, issueId = null, runId = null, hostActor = null) {
  if (issueId && hostActor?.actorType === 'agent') {
    if (!hostActor.agentId || !hostActor.runId) throw new AuthorizationError('Active Paperclip agent run required for Graph read');
    await host.issues.assertCheckoutOwner({ issueId, companyId,
      actorAgentId: hostActor.agentId, actorRunId: hostActor.runId });
  }
  if (issueId && hostActor?.actorType === 'user' && !await humanMembership(companyId, hostActor.userId)) {
    throw new AuthorizationError('User has no company membership');
  }
  const { engine, store, pack, control } = await engineFor(companyId);
  const state = await store.read();
  const config = await getGraphConfig(host.db, companyId);
  let issueDispatch = null;
  if (issueId && runId) issueDispatch = await getDispatchForRunIssue(host.db, companyId, issueId, runId);
  const runs = Object.values(state?.runs ?? {})
    .filter((run) => !issueId || run.input.paperclipIssueId === issueId || (issueDispatch && run.id === runId))
    .map((run) => ({ id: run.id, graphId: run.graph.id, graphVersion: run.graph.version,
      packVersion: run.packVersion, status: run.status, mode: run.mode,
      issueId: run.input.paperclipIssueId, startedAt: run.startedAt, updatedAt: run.updatedAt }));
  let run = runId ? await engine.getRun(runId) : null;
  const selectedPack = run ? (run.pack ?? packRegistry.catalog(companyId).find(item =>
    item.id === run.packId && item.version === run.packVersion) ?? pack) : pack;
  const runHostStatus = await packHostAdapters.runStatus(engine, companyId, run);
  const runHostError = runHostStatus.available ? null : new Error(runHostStatus.reason);
  let nativeDecisions = [], nativeDecisionError = null;
  if (hostActor?.actorType === 'user') {
    try {
      if (run && !runHostError) nativeDecisions = await syncGraphDecision({ host, companyId, run, engine, control, config,
        groomingGrantMaxAge: (target, project) => groomingHost.grantMaxAgeHours(companyId, target, project),
        trustedActor, dispatchReady: (...args) => dispatch.dispatchAfterCommit(...args) });
      const productIssueId = issueId ?? run?.input?.paperclipIssueId;
      if (productIssueId) nativeDecisions.push(...await syncProductDecisionCards({ host, companyId, engine, control,
        config, trustedActor, issueId: productIssueId }));
    } catch (error) {
      nativeDecisionError = errorMessage(error);
      host.logger.warn('Native Graph Decision unavailable', { companyId, runId, error: nativeDecisionError });
    }
  }
  if (nativeDecisions.length) run = await engine.getRun(runId);
  // A native decision can complete an architecture run outside the command path.
  if (run?.packId === 'adlc' && run.graph?.id === 'architecture-improvement' && run.status === 'completed' && hostActor?.actorType === 'user') {
    try { await groomingHost.recordCompletion(companyId, run.id); }
    catch (error) { host.logger.warn('Grooming offer deferred', { companyId, runId: run.id, error: errorMessage(error) }); }
  }
  if (run && issueId && run.input.paperclipIssueId !== issueId) {
    if (!issueDispatch) throw new Error('Run is not attached to this issue');
    if (hostActor?.actorType === 'agent' && issueDispatch.agent_id !== hostActor.agentId) {
      throw new AuthorizationError('Agent is not bound to this Graph child issue');
    }
    if (!['agent', 'user'].includes(hostActor?.actorType)) throw new AuthorizationError('Authenticated actor required for child Graph read');
  }
  // Project-owner authority depends on the run, so resolve the viewer after selecting it.
  const viewer = hostActor ? (await trustedActor(companyId, hostActor, config, run ?? undefined)).actor : null;
  const dispatches = run && !runHostError ? await dispatch.currentDispatches(companyId, run,
    { includeReceipts: hostActor?.actorType === 'user' }) : [];
  const dispatchRequests = await listDispatchRequests(host.db, companyId, runId);
  const reviewScope = hostActor?.actorType === 'agent' && issueDispatch && run &&
    isIndependentReview(run, issueDispatch.node_id, issueDispatch.phase);
  const scopedSupervisor = reviewScope && issueDispatch.phase === 'supervisor' &&
    issueDispatch.attempt === run.nodeStates[issueDispatch.node_id]?.attempts?.length;
  const workItems = run && !runHostError && (!reviewScope || scopedSupervisor)
    ? (await engine.getWorkItems(runId)).filter(item => !reviewScope || (
      item.nodeId === issueDispatch.node_id && item.phase === 'supervisor' &&
      item.selfReviewRef?.attempt === issueDispatch.attempt)) : [];
  const runDecisions = run && !reviewScope ? await engine.listDecisions({ runId }) : [];
  const summaries = runReviewSummary(run, runDecisions, reviewScope);
  let github;
  if (run?.input.projectId && !reviewScope && ['adlc', 'creative-team'].includes(run.packId)) {
    try {
      github = await projectGitHubAccess(host, companyId, run.input.projectId, await host.config.get(companyId));
    } catch {
      github = { repository: null, reason: 'project-repository-unavailable' };
    }
  }
  const mergeDecisions = (primary, additional) => [...new Map([...primary, ...additional].map((item) => [item.id, item])).values()]
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return {
    pack: { id: selectedPack.id, version: selectedPack.version, graphs: selectedPack.graphs.map((g) => ({ id: g.id, version: g.version,
      title: g.title ?? g.name ?? g.id, nodes: g.nodes, edges: g.edges })), hostSupport: packHostAdapters.statusPack(selectedPack, companyId) },
    catalog: packRegistry.catalog(companyId).map((item) => ({ id: item.id, version: item.version,
      hostSupport: packHostAdapters.statusPack(item, companyId),
      dashboard: item.dashboard ?? null, graphs: item.graphs.map((g) => ({ id: g.id, version: g.version,
        title: g.title ?? g.name ?? g.id, nodes: g.nodes, edges: g.edges })) })),
    enabledPacks: (await control.getSetup()).enabledPacks,
    viewer,
    runHostSupport: runHostStatus,
    ...summaries,
    runDigest: run && !reviewScope ? runValidationDigest(run) : undefined,
    nativeDecisions,
    nativeDecisionError,
    runs: reviewScope ? runs.filter(item => item.id === runId) : runs,
    run: reviewScope ? projectReviewRun(run, issueDispatch.node_id, issueDispatch.phase, {
      includeSupervisorRequirements: scopedSupervisor,
    }) : withholdGroomingSelfReview(run),
    ...(hosted(run) && !reviewScope && !runHostError && { hostedDelivery: {
      metrics:deliveryMetrics(run,runDecisions), nativeTimes:await nativeTimes(host,companyId,run), checks:await observeDeliveryChecks(host,companyId,run),
      repairs:workItems.map(item => ({nodeId:item.nodeId,...repairContext(run,item.nodeId,runDecisions)})).filter(r=>r.instruction),
      agents:await deliveryAgents(host,companyId,run,config),
      tickets:await (async () => {
        const parent = dispatches.find(d=>d.nodeId==='build-tickets' && d.phase==='work');
        if (!parent?.issueId || run.nodeStates['build-tickets']?.status !== 'pending') return [];
        return nativeTickets({host,companyId,run,readOnly:true,parentId:parent.issueId,lead:parent.agentId,
          decisions:runDecisions,agents:await deliveryAgents(host,companyId,run,config)});
      })()
    }}),
    delivery: run && !reviewScope ? await engine.getDeliveryStatus(runId) : undefined,
    handoff: run && !reviewScope ? handoffSnapshot(run, { decisions: runDecisions, workItems }) : undefined,
    dispatches: reviewScope ? dispatches.filter(item => item.nodeId === issueDispatch.node_id && item.phase === issueDispatch.phase) : dispatches,
    humanResolutions: run ? run.conflicts.filter((item) => item.status === 'resolved' && item.resolutionDecisionId)
      .map((item) => ({ conflictId: item.id, decisionId: item.resolutionDecisionId, nodeId: item.nodeId,
        outcome: item.outcome, disposition: item.disposition ?? null, effect: item.effect ?? null })) : [],
    ready: run && !reviewScope && !runHostError ? await engine.getReadyNodes(runId) : [],
    work: workItems,
    blocked: run && !reviewScope ? await engine.getBlockedNodes(runId) : [],
    github,
    mergeRequests: run && !reviewScope ? await listMergeRequests(host.db, companyId, run.id) : [],
    decisions: run && !reviewScope ? mergeDecisions(runDecisions, dispatchRequests) : [],
    interventions: run && !reviewScope ? await interventionReport(engine, runId) : undefined,
    // The host's plugin data bridge checks company membership before invoking this
    // handler. Route reads carry actorType and withhold company history from agents.
    companyDecisions: hostActor?.actorType === 'agent' ? undefined :
      mergeDecisions((await engine.listDecisions()).filter((item) => item.runId == null),
        runId ? await listDispatchRequests(host.db, companyId) : dispatchRequests),
    audit: run && !reviewScope ? await engine.getAudit({ runId }) : [],
    productMemory: run?.input?.feature ? await engine.getProductMemory(run.input.feature) : null,
    config: hostActor?.actorType === 'agent' ? undefined : config,
    deliveryLimitHardMax: hostActor?.actorType === 'agent' ? undefined : DELIVERY_LIMIT_HARD_MAX,
  };
}


const plugin = definePlugin({
  multiCompanyConfig: true,
  async onValidateConfig(config) {
    const errors = [...githubAppConfigErrors(config), ...groomingActivationConfigErrors(config)];
    return errors.length ? { ok: false, errors } : { ok: true };
  },
  async onConfigChanged(_config, context) {
    if (!context?.companyId) throw new Error('Company-scoped plugin config context required');
    // codebaseGrooming.maintenanceAdmission changes the advertised capabilities.
    invalidateCapabilities(context.companyId);
    // Runtime handlers read host config and plugin state by company on each call.
  },
  async setup(ctx) {
    host = ctx;
    const packageRoot = await findPackageRoot();
    const creative = await createCreativeHostServices({ root: packageRoot });
    const unitExecutionVerifier = createUnitExecutionVerifier({ ctx, engineFor });
    groomingHost = createGroomingHost({ host: ctx, engineFor,
      getStore: async companyId => (await packRegistry.forCompany(companyId)).store,
      hostApiFor: async ({ companyId, engine, actor }) => packHostAdapters.hostApiFor({ companyId, engine, actor,
        pack: await requestedPack({}, companyId) }),
      startRun: ({ companyId, issueId, hostActor, offerToken, idempotencyKey, mode, input }) => command({ companyId, issueId, hostActor,
        body: { operation: 'start', packId: 'adlc', graphId: 'codebase-grooming', input, idempotencyKey, groomingOfferToken: offerToken,
          ...(mode ? { mode } : {}) } }) });
    creativeHostServices = {
      ...creative,
      forRun: scope => ({
        ...(creative.forRun?.(scope) ?? creative.services),
        ...groomingHost.servicesFor(scope),
        ...implementationServices(ctx, scope, engineFor),
        verifyUnitExecution: unitExecutionVerifier.forRun(scope),
        getProjectConfig: async projectId => (await ctx.config?.get(scope.companyId))?.adlcProjects?.[projectId] ?? {},
      }),
    };
    smallChangePilot = await loadSmallChangePilotHost(packageRoot).catch(error => {
      ctx.logger.warn('Small-change pilot is unavailable', { error: errorMessage(error) });
      return null;
    });
    packRegistry = createPackRegistry({ prepareCompany, load: loadCatalog,
      loadImported: companyId => importedPacks(ctx.db, companyId) }); ownerDispatches.clear();
    async function inspectSmallChange(request) {
      const observed = await smallChangePilot.inspectSmallChange(request);
      if (request.phase === 'admission') {
        const companyId = request.input.paperclipCompanyId;
        const { roleBindings } = await getGraphConfig(ctx.db, companyId);
        const reviewer = roleBindings['adlc:principal-engineer'] ?? roleBindings['principal-engineer'];
        const producer = roleBindings['adlc:lead-engineer'] ?? roleBindings['lead-engineer'];
        if (!reviewer || !producer || reviewer === producer || observed.reviewerId !== reviewer) {
          throw new Error('The isolated company needs distinct producer and pinned reviewer bindings');
        }
      }
      return observed;
    }
    packHostAdapters = createPackHostAdapterRegistry({ trustedAdapters: trustedPackAdapters, adapterBundleDigest,
      runValidationDigest,
      hostServices: smallChangePilot ? { ...creativeHostServices,
        forRun: scope => ({ ...(creativeHostServices.forRun?.(scope) ?? creativeHostServices.services),
          ...(smallChangePilot.supportsCompany(scope.companyId) ? { inspectSmallChange } : {}) }),
      } : creativeHostServices,
      systemActorId: ctx.manifest.id,
      // G5 for grooming-origin work needs the grooming handoff, PE review receipt and live
      // checks. Without them the decision is refused, on the exact and the delegated path.
      beforeDecision: async ({ companyId, run, nodeId, outcome, actor }) => {
        if (run.packId !== 'adlc' || nodeId !== 'g5' || outcome !== 'accept') return;
        const state = await (await packRegistry.forCompany(companyId)).store.read();
        await groomingHost.assertMergeAllowed({ companyId, run, state, stage: 'g5', actor });
      },
      runtimeStore: { get: (companyId, runId) => getPackRuntime(ctx.db, companyId, runId),
        getLatestValidation: (companyId, runId) => getLatestPackRuntimeValidation(ctx.db, companyId, runId),
        record: (companyId, runId, identity) => recordPackRuntime(ctx.db, companyId, runId, identity) } });
    shadowRuntime = createShadowRuntime({ host: ctx, engineFor, getConfig: getGraphConfig });
    groomingGate = createGroomingActivationGate({ runBlocker: (companyId, run) => groomingHost.runBlocker(companyId, run),
      blockedError: (code, reason) => new groomingKernel.GroomingBlocked(code, reason), warn: (message, fields) => ctx.logger.warn(message, fields) });
    dispatch = groomingGate.wrapDispatch(createDispatch(ctx, engineFor, getGraphConfig, undefined, shadowRuntime, { confirmGate, resolveSeat: createSeatDispatch(ctx, modelSeatRules) }));
    temporaryAgentRuntime = createTemporaryAgentRuntime({ host: ctx,
      getPolicy: async companyId => (await engineFor(companyId)).control.getTemporaryAgentPolicy(),
      getDeliveryLimits: async companyId => (await getGraphConfig(ctx.db, companyId)).deliveryLimitOverrides,
      resolveParentAuthority: createTemporaryAgentParentResolver({ host: ctx, engineFor,
        getConfig: getGraphConfig, dispatch }) });
    companyApi = createCompanyApi({ host: ctx, catalog: companyId => packRegistry.catalog(companyId), engineFor, packHostAdapters,
      groomingCommand,
      getConfig: getGraphConfig, setConfig: async (...args) => { try { return await setGraphConfig(...args); } finally { invalidateCapabilities(args[1]); } },
      compareAndSetConfig: async (...args) => { try { return await compareAndSetGraphConfig(...args); } finally { invalidateCapabilities(args[1]); } },
      patchRoleBindings: async (...args) => { try { return await patchGraphRoleBindings(...args); } finally { invalidateCapabilities(args[1]); } }, trustedActor, invalidateCapabilities,
      dispatchReady: (...args) => dispatch.dispatchAfterCommit(...args),
      capabilitiesFor: async (companyId) => (await companyCapabilities(companyId)).capabilities,
      getEvidenceProviders, setEvidenceProviders: async (...args) => { try { return await setEvidenceProviders(...args); } finally { invalidateCapabilities(args[1]); } }, shadowRuntime, temporaryAgentRuntime,
      packRegistry, githubPacks: createGithubPacks({ db: ctx.db, registry: packRegistry }) });
    channelBridge = createChannelBridge({ host: ctx, engineFor, trustedActor,
      externalDeliveryEnabled: false });
    try { await packRegistry.installed(); } catch (error) {
      ctx.logger.warn('Pack catalog unavailable', { error: errorMessage(error) });
    }
    ctx.actions.register('graph-command', async (params, invocation) => {
      const companyId = invocation.companyId;
      if (!companyId) throw new AuthorizationError('Authenticated company context required');
      const issueId = string(params.issueId);
      if (!issueId) throw new Error('Paperclip issueId is required');
      return command({ companyId, issueId, body: params, hostActor: {
        actorType: invocation.actor.type, userId: invocation.actor.userId,
        agentId: invocation.actor.agentId, runId: invocation.actor.runId,
      } });
    });
    ctx.actions.register('graph-company-command', async (params, invocation) => {
      if (!invocation.companyId || params.companyId !== invocation.companyId) throw new AuthorizationError('Authenticated company context required');
      return companyApi.command({ companyId: invocation.companyId, body: params, hostActor: {
        actorType: invocation.actor.type, userId: invocation.actor.userId,
        agentId: invocation.actor.agentId, runId: invocation.actor.runId,
      } });
    });
    ctx.tools.register('graph-command', ctx.manifest.tools.find((tool) => tool.name === 'graph-command'), async (params, runCtx) => {
      try {
        const value = object(params);
        const result = await command({ companyId: runCtx.companyId, issueId: string(value.issueId), body: value,
          hostActor: { actorType: 'agent', agentId: runCtx.agentId, runId: runCtx.runId } });
        return { content: JSON.stringify(result), data: result };
      } catch (error) { return { error: errorMessage(error) }; }
    });
    const workflowTool = createWorkflowRunTool({ authorizedCommand: createPaperclipWorkflowToolCommand({
      command,
      findRun: async (companyId, runId) => (await engineFor(companyId)).engine.getRun(runId),
    }) });
    ctx.tools.register('workflow-run', ctx.manifest.tools.find((tool) => tool.name === 'workflow-run'), async (params, runCtx) => {
      try {
        const result = await workflowTool(params, runCtx);
        return { content: JSON.stringify(result), data: result };
      } catch (error) { return { error: errorMessage(error) }; }
    });
    ctx.tools.register('company-command', ctx.manifest.tools.find((tool) => tool.name === 'company-command'), async (params, runCtx) => {
      try {
        const result = await companyApi.command({ companyId: runCtx.companyId, body: params,
          hostActor: { actorType: 'agent', agentId: runCtx.agentId, runId: runCtx.runId } });
        return { content: JSON.stringify(result), data: result };
      } catch (error) { return { error: errorMessage(error) }; }
    });
    ctx.events.on('issue.comment.created', async (event) => {
      await channelBridge.handleEvent(event);
    });
    const recordExecutionEventSafely = async event => {
      // Native observations are idempotent. Retry only transient transaction
      // failures while this authenticated event is still available; never
      // reconstruct checkout or start proof from a later heartbeat snapshot.
      for (let attempt = 1; attempt <= 3; attempt++) {
        try { await recordExecutionEvent(ctx, event); return; }
        catch (error) {
          if (attempt < 3 && ['40001', '40P01'].includes(error?.code)) continue;
          ctx.logger.warn('Execution observation not recorded', {
            companyId:event.companyId, attempts:attempt,
            retryRequired:true, error:errorMessage(error),
          });
          return;
        }
      }
    };
    ctx.events.on('agent.run.started', recordExecutionEventSafely);
    for (const type of ['agent.run.finished', 'agent.run.failed', 'agent.run.cancelled']) {
      ctx.events.on(type, async event => {
        if (!event.companyId) return;
        const companyId = event.companyId;
        await recordExecutionEventSafely(event);
        if (await isRecoveryHeartbeat(host, event)) {
          const { engine, control } = await engineFor(companyId);
          const config = await getGraphConfig(host.db, companyId);
          const dispatchReady = (...args) => dispatch.dispatchAfterCommit(...args);
          await recoverCompany({ db: host.db, companyId,
            async dispatchRun(id) {
              const run = await engine.getRun(id);
              if (run?.status === 'paused') {
                await syncGraphDecision({ host, companyId, run, engine, control, config, trustedActor, dispatchReady });
              } else if (run?.status === 'running') await dispatchReady(companyId, engine, run.id, config);
            },
            reconcileProducts: () => syncProductDecisionCards({ host, companyId, engine, control, config, trustedActor }),
            reconcileShadows: () => shadowRuntime.reconcile({ companyId }),
            warn: (kind, error, runId) => host.logger.warn('Company Graph recovery deferred',
              { companyId, runId, kind, error: errorMessage(error) }),
          });
          return;
        }
        await temporaryAgentRuntime.reconcile({ companyId });
        const { engine, store } = await engineFor(event.companyId);
        const state = await store.read();
        if (Object.values(state?.runs ?? {}).some(r=>hosted(r) && r.status === 'running')) {
          try {
            const id = await childRun(host,event);
            if (id && hosted(state.runs[id]) && state.runs[id].status === 'running')
              await dispatch.dispatchAfterCommit(companyId,engine,id,await getGraphConfig(host.db,companyId));
          } catch (error) { host.logger.warn('Ticket dispatch deferred to recovery',{companyId,error:errorMessage(error)}); }
        }
        if (!state?.decisions?.some(item => item.type === 'model-seat-dispatch')) return;
        await reconcileSeatRuntime({ event, host, engine, runs: state.runs, decisions: state.decisions, dispatch,
          getDispatch: (...args) => getDispatch(host.db, ...args), config: await getGraphConfig(host.db, event.companyId) });
      });
    }
    ctx.jobs.register('graph-recovery-health', () => reportMissingRecovery(ctx.db, (message, fields) => ctx.logger.warn(message, fields)));
    ctx.jobs.register('channel-delivery', async () => { await channelBridge.deliverPending(); });
    ctx.jobs.register('outcome-reminders', async () => { await channelBridge.outcomeReminders(); });
    ctx.jobs.register('strategy-review', async () => { await channelBridge.strategyReview(); });
    ctx.jobs.register('adlc-merge-discover', () => discoverAdlcMerges({ host: ctx,
      resolveAdapter: packHostAdapters.resolve, runtimeBindingError: packHostAdapters.runtimeBindingError }));
    const contractVerify = createAdlcContractVerify({ host: ctx, engineFor,
      resolveAdapter: packHostAdapters.resolve, runtimeBindingError: packHostAdapters.runtimeBindingError });
    let implementationTick;
    ctx.jobs.register('adlc-implementation-merge', () => {
      implementationTick ??= executeImplementationRequests({ host: ctx, engineFor,
        resolveAdapter: packHostAdapters.resolve, runtimeBindingError: packHostAdapters.runtimeBindingError,
        assertGroomingMerge: args => groomingHost.assertMergeAllowed(args),
        groomingDelegation: (run, project) => groomingHost.delegationAllowed(run.input.paperclipCompanyId, project.id) })
        .finally(() => { implementationTick = null; });
      return implementationTick;
    });
    ctx.jobs.register('adlc-contract-verify', contractVerify.tick);
    ctx.jobs.register('grooming-due', () => groomingHost.tick());
    ctx.jobs.register('temporary-agent-reconcile', async () => {
      for (const companyId of await companiesWithTemporaryWork(ctx.db)) {
        try { await temporaryAgentRuntime.reconcile({ companyId, allowNativeEffects: false }); }
        catch (error) { ctx.logger.warn('Temporary execution recovery requires attention',
          { companyId, error: errorMessage(error) }); }
      }
    });
  },
  async onWebhook(input) {
    await channelBridge.handleWebhook(input);
  },
  async onApiRequest(input) {
    try {
      if (input.routeKey === 'company-graph-read') {
        if (input.actor?.actorType !== 'user' || !await humanMembership(input.companyId, input.actor.userId)) {
          throw new AuthorizationError('Company Graph read requires a company member');
        }
        return { body: await dashboard(input.companyId, string(input.query?.issueId),
          string(input.query?.runId), input.actor) };
      }
      if (input.routeKey === 'graph-read') return { body: await dashboard(input.companyId, input.params.issueId,
        string(input.query.runId), input.actor) };
      if (input.routeKey === 'graph-command') return { body: await command({
        companyId: input.companyId, issueId: input.params.issueId, body: input.body,
        hostActor: input.actor,
      }) };
      if (input.routeKey === 'settings-read') return { body: await companyApi.settings({
        companyId: input.companyId, hostActor: input.actor,
      }) };
      if (input.routeKey === 'company-read') return { body: await companyApi.read({
        companyId: input.companyId, hostActor: input.actor,
      }) };
      if (input.routeKey === 'company-command') {
        if (input.body?.companyId !== input.companyId) throw new AuthorizationError('Authenticated company context mismatch');
        return { body: await companyApi.command({
        companyId: input.companyId, body: input.body, hostActor: input.actor,
        }) };
      }
      if (input.routeKey === 'channel-read') return { body: await channelBridge.readConfig({
        companyId: input.companyId, hostActor: input.actor,
      }) };
      if (input.routeKey === 'channel-deliveries') return { body: await channelBridge.readDeliveries({
        companyId: input.companyId, hostActor: input.actor,
      }) };
      if (input.routeKey === 'channel-configure') {
        if (input.body?.companyId !== input.companyId) throw new AuthorizationError('Authenticated company context mismatch');
        return { body: await channelBridge.configure({ companyId: input.companyId,
          hostActor: input.actor, settings: input.body.settings,
          reason: input.body.reason, idempotencyKey: input.body.idempotencyKey }) };
      }
      return { status: 404, body: { error: 'Unknown Graph route' } };
    } catch (error) {
      const message = errorMessage(error);
      host?.logger?.warn('Graph route rejected', { routeKey: input.routeKey, message });
      return { status: error instanceof AuthorizationError ? error.status : /actor|admin|member|bound|checkout|role|human|identity/i.test(message) ? 403 : 400, body: { error: message } };
    }
  },
  async onHealth() {
    return packRegistry?.health() ?? { status: 'degraded', message: 'Pack registry has not started' };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
