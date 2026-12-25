import { randomUUID } from 'node:crypto';
import { canonical } from './canonical.mjs';
export const DELIVERY_LIMITS = Object.freeze({
  sliceMs: 120 * 60_000,
  idleMs: 30 * 60_000,
  fixRounds: 3,
  fullRegressions: 3,
  implementationCorrections: 1,
  testDatabases: 2,
  sourceSnapshots: 1,
  parallelAgents: 3,
  concurrentRuns: 3,
  noProgressRuns: 3,
  runResets: 6,
});
export const DELIVERY_LIMIT_HARD_MAX = Object.freeze({
  sliceMs: 240 * 60_000, idleMs: 60 * 60_000,
  fixRounds: 5, fullRegressions: 5, implementationCorrections: 2,
  testDatabases: 4, sourceSnapshots: 2, parallelAgents: 5,
  concurrentRuns: 5, noProgressRuns: 5, runResets: 20,
});
const RESET_EVENTS = new Set(['rework.started', 'work.rework_requested', 'node.retry_requested', 'evidence.invalidated']);

export function normalizeDeliveryLimits(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid delivery limits');
  for (const [key, entry] of Object.entries(value)) {
    if (!(key in DELIVERY_LIMITS) || !Number.isSafeInteger(entry) || entry < 1 || entry > DELIVERY_LIMIT_HARD_MAX[key]) {
      throw new Error(`Invalid delivery limit: ${key}`);
    }
  }
  const limits = { ...DELIVERY_LIMITS, ...value };
  if (limits.idleMs > limits.sliceMs) throw new Error('Idle limit cannot exceed delivery slice limit');
  return limits;
}
const fingerprint = canonical;

const active = (run) => run.status === 'running';
const elapsed = (run, at) => run.deliveryClock.activeMs +
  (active(run) && run.deliveryClock.activeSince ? Math.max(0, at - Date.parse(run.deliveryClock.activeSince)) : 0);

export function deliveryKey(input, runId) {
  const id = input.deliveryId ?? input.paperclipIssueId ?? runId;
  if (typeof id !== 'string' || !id.trim()) throw new Error('deliveryId must be a nonempty string');
  return `${input.paperclipCompanyId ?? 'local'}:${input.projectId ?? 'local'}:${id}`;
}

// A detached attempt can never resume. A paused ancestor keeps its reservation.
export function workflowAvailability(state, run, visitAncestor) {
  let held = false;
  const seen = new Set();
  while (run?.parentWorkflow) {
    if (seen.has(run.id)) return 'detached';
    seen.add(run.id);
    const { runId, nodeId, attempt } = run.parentWorkflow;
    const parent = state.runs[runId], node = parent?.nodeStates?.[nodeId];
    if (!parent || !['running', 'paused'].includes(parent.status) || node?.status !== 'waiting_child' ||
        node.childRunId !== run.id || node.attempts?.[attempt - 1]?.childRunId !== run.id) return 'detached';
    visitAncestor?.(parent);
    if (parent.status === 'paused') held = true;
    run = parent;
  }
  return held ? 'held' : 'active';
}

// An older worker could leave a child's open clock running across ancestor holds.
// Replay only that open interval. Its closed intervals have already been settled.
function legacyAncestorHolds(state, parent) {
  const intervals = [];
  let since, waitingNode;
  for (const event of state.audit) {
    if (event.runId !== parent.id) continue;
    const at = Date.parse(event.at);
    if (['run.paused', 'decision.waiting_human', 'rework.waiting_human', 'product.proposal_waiting_human', 'conflict.waiting_human'].includes(event.kind)) {
      since ??= at;
      if (event.kind === 'decision.waiting_human') waitingNode = event.nodeId;
    } else if (since !== undefined && (['run.resumed', 'conflict.resolved', 'rework.started', 'product.proposal_node_restarted'].includes(event.kind) ||
        (event.kind === 'node.completed' && event.nodeId === waitingNode))) {
      intervals.push([since, at]);
      since = waitingNode = undefined;
    }
  }
  let takeover;
  for (const event of state.control?.audit ?? []) {
    if (event.newRef?.runId !== parent.id) continue;
    if (event.kind === 'run.taken-over') takeover = Date.parse(event.at);
    if (event.kind === 'run.takeover-resolved' && takeover !== undefined) {
      intervals.push([takeover, Date.parse(event.at)]);
      takeover = undefined;
    }
  }
  if (takeover !== undefined) intervals.push([takeover, Infinity]);
  if (parent.status === 'paused') intervals.push([since ?? Date.parse(parent.takeover?.at ?? parent.updatedAt), Infinity]);
  return intervals;
}

export function restoreHeldClock(state, run) {
  const clock = run?.deliveryClock;
  if (!run?.parentWorkflow || !clock || clock.ancestorHoldsAccounted) return;
  clock.ancestorHoldsAccounted = true;
  if (!clock.activeSince) return;
  const intervals = [];
  workflowAvailability(state, run, parent => intervals.push(...legacyAncestorHolds(state, parent)));
  let cursor = Date.parse(clock.activeSince);
  const progressAt = Date.parse(clock.progress.at(-1)?.at);
  for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
    if (end <= cursor) continue;
    clock.activeMs += Math.max(0, start - cursor);
    if (progressAt > cursor) {
      clock.lastProgressActiveMs -= Math.max(0, Math.min(end, progressAt) - Math.max(cursor, start));
    }
    cursor = end;
  }
  clock.activeSince = Number.isFinite(cursor) ? new Date(cursor).toISOString() : null;
}

export function initDelivery(state, run, at, configuredLimits = {}) {
  state.deliveries ??= {};
  const key = deliveryKey(run.input, run.id);
  const limits = normalizeDeliveryLimits(configuredLimits);
  const graphLimit = Math.min(run.graph.maxRunResets ?? Infinity, DELIVERY_LIMIT_HARD_MAX.runResets);
  const configuredResetLimit = configuredLimits.runResets ?? null;
  const delivery = state.deliveries[key] ??= {
    id: run.input.deliveryId ?? run.input.paperclipIssueId ?? run.id,
    key, limits: { ...limits, runResets: Math.min(graphLimit, configuredResetLimit ?? run.graph.maxRunResets ?? DELIVERY_LIMITS.runResets) },
    configuredResetLimit, status: 'active', noProgressRuns: 0, unproductiveActiveMs: 0,
    milestoneRefs: {}, milestones: [], fixRounds: {}, totalFixRounds: 0, fullRegressions: 0,
    regressionCandidates: {},
    corrections: {}, resources: { testDatabase: {}, sourceSnapshot: {} },
    runIds: [],
  };
  delivery.limits ??= { ...DELIVERY_LIMITS };
  const pinnedLimits = normalizeDeliveryLimits(delivery.limits);
  const operatorLimit = Object.hasOwn(delivery, 'configuredResetLimit') ? delivery.configuredResetLimit : pinnedLimits.runResets;
  const runLimit = Math.min(graphLimit, operatorLimit ?? run.graph.maxRunResets ?? DELIVERY_LIMITS.runResets);
  // Segment names from run input cannot create a fresh retry allowance.
  if (run.input?.segment_resume && !run.scheduling) throw new Error('Verified scheduling state required for continuation');
  const chainRoot = run.scheduling ? key : null;
  if (chainRoot && delivery.resetChains?.[chainRoot]?.stopped) throw new Error('Run reset limit reached for linked chain');
  if (chainRoot) {
    run.chainRoot = chainRoot;
    delivery.resetChains ??= {};
    const chain = delivery.resetChains[chainRoot] ??= { chainRoot, count: 0, eventIds: [], limit: runLimit };
    chain.limit ??= pinnedLimits.runResets;
  }
  if (delivery.status !== 'active') throw new Error('Delivery limit reached; scope a new delivery goal');
  if (delivery.noProgressRuns >= pinnedLimits.noProgressRuns) throw new Error('No-progress run limit reached for delivery');
  if (delivery.runIds.filter((id) => ['running', 'paused'].includes(state.runs[id]?.status) &&
      workflowAvailability(state, state.runs[id]) !== 'detached').length >= pinnedLimits.concurrentRuns) {
    throw new Error('Concurrent Graph run limit reached for delivery');
  }
  if (delivery.fullRegressions >= pinnedLimits.fullRegressions &&
      run.graph.nodes.some((node) => node.deliveryCheck?.kind === 'full_regression')) {
    throw new Error('Full regression limit reached for delivery');
  }
  if ((delivery.totalFixRounds ?? 0) >= pinnedLimits.fixRounds &&
      run.graph.nodes.some((node) => node.deliveryCheck?.kind === 'fix_reverify')) {
    throw new Error('Fix/reverify limit reached for delivery');
  }
  if (run.graph.deliveryContract) {
    const { goalInput, acceptanceInput, verificationPlanInput } = run.graph.deliveryContract;
    const boundary = { goal: fingerprint(run.input[goalInput]), acceptance: fingerprint(run.input[acceptanceInput]) };
    if (delivery.boundary && (delivery.boundary.goal !== boundary.goal || delivery.boundary.acceptance !== boundary.acceptance)) {
      throw new Error('Delivery goal or acceptance criteria changed; scope a new delivery goal');
    }
    delivery.boundary ??= boundary;
    if (verificationPlanInput) {
      const plan = fingerprint(run.input[verificationPlanInput]);
      if (delivery.boundary.verificationPlan && delivery.boundary.verificationPlan !== plan) {
        throw new Error('Verification plan changed; scope a new delivery goal');
      }
      delivery.boundary.verificationPlan ??= plan;
    }
  }
  delivery.runIds.push(run.id);
  run.deliveryKey = key;
  run.deliveryLimits = { ...pinnedLimits, runResets: Math.min(runLimit, delivery.resetChains?.[chainRoot]?.limit ?? runLimit) };
  run.resetLimit = run.deliveryLimits.runResets;
  run.deliveryClock = { activeMs: 0, activeSince: at, ...(run.parentWorkflow && { ancestorHoldsAccounted: true }),
    lastProgressActiveMs: -(delivery.unproductiveActiveMs ?? 0), progress: [],
    ...(run.scheduling && { waits: [], pausedMs: 0 }) };
  return delivery;
}

export function syncDeliveryClock(run, ticking, at) {
  const clock = run.deliveryClock;
  if (!clock) return;
  if (!ticking && clock.activeSince) {
    clock.activeMs += Math.max(0, Date.parse(at) - Date.parse(clock.activeSince));
    clock.activeSince = null;
  } else if (ticking && !clock.activeSince) {
    clock.activeSince = at;
  }
}

// A scheduler snapshot must explicitly account for every unfinished path and
// every occupied entry. Missing evidence never pauses the clock.
export function schedulingControlledWait(state, run) {
  const snapshot = run.scheduling?.snapshot;
  const paths = snapshot?.paths, entries = snapshot?.entries;
  return Array.isArray(paths) && paths.length > 0 && Array.isArray(entries) &&
    !entries.some(entry => ['running', 'sent', 'starting', 'cancel-pending', 'unknown'].includes(entry.state)) &&
    paths.every(path => path.controlled === true && !(path.reason?.startsWith('dependency:') &&
      ['running', 'unknown'].includes(path.upstreamState)));
}

export function settleDeliveryTransitions(state, previousStatuses, at, stopRun, isClockTicking) {
  for (const run of Object.values(state.runs)) {
    if (['running', 'paused'].includes(run.status) && workflowAvailability(state, run) === 'detached') {
      run.status = 'stopped';
      run.workflowRetiredAt = run.updatedAt = at;
      // Invalidated work is historical; it is not a failed delivery outcome.
      if (run.deliveryClock) run.deliveryClock.outcomeCounted = true;
      state.audit.push({ id: randomUUID(), kind: 'workflow.child_retired', runId: run.id, parentWorkflow: { ...run.parentWorkflow }, at });
    }
    if (run.deliveryClock) {
      const clock = run.deliveryClock;
      if (run.scheduling) {
        clock.waits ??= []; clock.pausedMs ??= 0;
        const controlled = run.status === 'running' && schedulingControlledWait(state, run);
        const open = clock.waits.at(-1);
        if (controlled && (!open || open.to)) clock.waits.push({ from: at, to: null });
        if (!controlled && open && !open.to) {
          open.to = at;
          clock.pausedMs += Math.max(0, Date.parse(at) - Date.parse(open.from));
        }
      }
      syncDeliveryClock(run, isClockTicking(state, run), at);
    }
  }
  for (const [id, run] of Object.entries(state.runs)) {
    if (!run.deliveryClock || run.deliveryClock.outcomeCounted ||
        (previousStatuses[id] !== 'running' && !(previousStatuses[id] === 'paused' && run.status === 'stopped')) ||
        !['completed', 'rework_required', 'stopped'].includes(run.status)) continue;
    run.deliveryClock.outcomeCounted = true;
    const delivery = state.deliveries?.[run.deliveryKey];
    if (!delivery) continue;
    // A run which spent its entire active lifetime in controlled wait did not
    // fail to make progress; it had no opportunity to do so.
    if (run.scheduling && run.deliveryClock.activeMs === 0 && run.deliveryClock.waits?.length) continue;
    delivery.unproductiveActiveMs = run.deliveryClock.progress.length
      ? Math.max(0, run.deliveryClock.activeMs - run.deliveryClock.lastProgressActiveMs)
      : (delivery.unproductiveActiveMs ?? 0) + run.deliveryClock.activeMs;
    delivery.noProgressRuns = run.deliveryClock.progress.length ? 0 : (delivery.noProgressRuns ?? 0) + 1;
    if (delivery.noProgressRuns >= (delivery.limits?.noProgressRuns ?? DELIVERY_LIMITS.noProgressRuns)) {
      delivery.status = 'stopped';
      for (const otherId of delivery.runIds) {
        const other = state.runs[otherId];
        if (other?.status === 'running') {
          stopRun(other, 'no_progress_run_limit');
          syncDeliveryClock(other, false, at);
        }
      }
    }
  }
}

export function consumeDeliveryReset(state, run) {
  const delivery = state.deliveries?.[run.deliveryKey];
  const pinned = run.resetLimit ?? Math.min(run.graph?.maxRunResets ?? Infinity,
    delivery?.limits?.runResets ?? run.deliveryLimits?.runResets ?? DELIVERY_LIMITS.runResets);
  // Older pinned runs derive their counter from durable audit history once.
  const count = run.resetCount ?? state.audit.filter((event) => event.runId === run.id && RESET_EVENTS.has(event.kind)).length;
  const root = run.scheduling ? run.deliveryKey : null;
  let chain;
  if (root && delivery) {
    delivery.resetChains ??= {};
    chain = delivery.resetChains[root] ??= { chainRoot: root, count: 0, eventIds: [] };
  }
  const limit = Math.min(pinned, chain?.limit ?? pinned);
  const total = Math.max(count, chain?.count ?? 0);
  if (total >= limit || chain?.stopped) {
    if (chain && total >= (chain.limit ?? pinned)) chain.stopped = 'run_reset_limit';
    return { allowed: false, count: total, limit };
  }
  run.resetCount = total + 1;
  if (chain) { chain.count = run.resetCount; chain.eventIds.push(`${run.id}:${run.resetCount}`); }
  return { allowed: true, count: total + 1, limit };
}

export function deliveryExpiry(state, run, at) {
  if (!run.deliveryClock || !active(run)) return null;
  const delivery = state.deliveries?.[run.deliveryKey];
  const limits = delivery?.limits ?? run.deliveryLimits ?? DELIVERY_LIMITS;
  if (delivery?.status === 'stopped') return 'delivery_limit';
  const current = elapsed(run, Date.parse(at));
  if (current >= limits.sliceMs) return 'slice_time_limit';
  if (current - run.deliveryClock.lastProgressActiveMs >= limits.idleMs) return 'idle_progress_limit';
  return null;
}

export function deliveryCheckLimit(delivery, { kind, rootCauseId, candidateId }) {
  const limits = delivery.limits ?? DELIVERY_LIMITS;
  if (kind === 'fix_reverify') {
    return rootCauseId && ((delivery.fixRounds[rootCauseId] ?? 0) >= limits.fixRounds ||
      (delivery.totalFixRounds ?? 0) >= limits.fixRounds) ? 'fix_round_limit' : null;
  }
  if (kind === 'full_regression') {
    if (candidateId && delivery.regressionCandidates?.[candidateId]) return 'duplicate_full_regression';
    return delivery.fullRegressions >= limits.fullRegressions ? 'full_regression_limit' : null;
  }
  return null;
}

export function deliveryAdmission(state, run, at, readyNodes) {
  if (workflowAvailability(state, run) !== 'active') return null;
  const expiry = deliveryExpiry(state, run, at);
  if (expiry || run.status !== 'running') return expiry;
  const delivery = state.deliveries?.[run.deliveryKey];
  if (!delivery) return null;
  for (const node of readyNodes) {
    const check = node.deliveryCheck;
    if (!check) continue;
    const source = run.nodeStates[check.sourceNodeId]?.artifacts?.find((item) => item.kind === check.sourceKind);
    const limit = deliveryCheckLimit(delivery, { kind: check.kind, rootCauseId: source?.id,
      candidateId: source && JSON.stringify([source.id, source.version]) });
    if (limit) return limit;
  }
  return null;
}

export function deliverySnapshot(state, run, at) {
  if (!run.deliveryClock) return null;
  const delivery = state.deliveries?.[run.deliveryKey];
  const limits = delivery?.limits ?? run.deliveryLimits ?? DELIVERY_LIMITS;
  const activeMs = elapsed(run, Date.parse(at));
  return {
    deliveryId: delivery?.id ?? null,
    status: delivery?.status ?? 'active',
    runStatus: run.status,
    limits: { ...limits, runResets: run.resetLimit ?? Math.min(run.graph.maxRunResets ?? Infinity, limits.runResets) },
    goal: run.graph.deliveryContract ? run.input[run.graph.deliveryContract.goalInput] : null,
    acceptanceCriteria: run.graph.deliveryContract ? run.input[run.graph.deliveryContract.acceptanceInput] : null,
    verificationPlan: run.graph.deliveryContract?.verificationPlanInput
      ? run.input[run.graph.deliveryContract.verificationPlanInput] : null,
    acceptedMilestones: structuredClone(delivery?.milestones ?? run.deliveryClock.progress),
    activeMinutes: Math.floor(activeMs / 60_000),
    sliceMinutesRemaining: Math.max(0, Math.ceil((limits.sliceMs - activeMs) / 60_000)),
    idleMinutesRemaining: Math.max(0, Math.ceil((limits.idleMs - (activeMs - run.deliveryClock.lastProgressActiveMs)) / 60_000)),
    fixRounds: structuredClone(delivery?.fixRounds ?? {}),
    fixRoundsRemaining: Math.max(0, limits.fixRounds - (delivery?.totalFixRounds ?? 0)),
    fullRegressions: delivery?.fullRegressions ?? 0,
    fullRegressionsRemaining: Math.max(0, limits.fullRegressions - (delivery?.fullRegressions ?? 0)),
    noProgressRuns: delivery?.noProgressRuns ?? 0,
    implementationCorrections: structuredClone(delivery?.corrections ?? {}),
    resources: {
      testDatabases: Object.keys(delivery?.resources?.testDatabase ?? {}),
      sourceSnapshots: Object.keys(delivery?.resources?.sourceSnapshot ?? {}),
    },
    ...(run.scheduling && { scheduling: { ...structuredClone(run.scheduling.snapshot ?? {}),
      waits: structuredClone(run.deliveryClock.waits ?? []),
      pausedMs: (run.deliveryClock.pausedMs ?? 0) + (run.deliveryClock.waits?.at(-1)?.to === null
        ? Math.max(0, Date.parse(at) - Date.parse(run.deliveryClock.waits.at(-1).from)) : 0) } }),
  };
}

// A child's fresh milestone is also progress for every workflow waiting on it.
export function recordMilestone(run, nodeId, artifacts, at, delivery, ancestors = []) {
  if (!run.deliveryClock) return;
  if (!artifacts?.length || artifacts.some((item) => !item.id || !item.version)) {
    throw new Error('Delivery milestone needs versioned artifacts');
  }
  delivery.milestoneRefs ??= {};
  const fresh = artifacts.some((item) => !delivery.milestoneRefs[JSON.stringify([item.kind, item.id, item.version])]);
  if (!fresh) return;
  for (const item of artifacts) delivery.milestoneRefs[JSON.stringify([item.kind, item.id, item.version])] = true;
  delivery.unproductiveActiveMs = 0;
  const milestone = { runId: run.id, nodeId, at,
    artifacts: artifacts.map((item) => ({ kind: item.kind, id: item.id, version: item.version })) };
  for (const credited of [run, ...ancestors]) {
    if (!credited.deliveryClock) continue;
    credited.deliveryClock.lastProgressActiveMs = elapsed(credited, Date.parse(at));
    credited.deliveryClock.progress.push(milestone);
  }
  delivery.milestones ??= [];
  delivery.milestones.push(milestone);
}

export function declaredDeliveryEvent(run, node) {
  const { kind, receiptKind, sourceNodeId, sourceKind, whenPresent } = node.deliveryCheck;
  const source = run.nodeStates[sourceNodeId]?.artifacts?.find((item) => item.kind === sourceKind);
  if (!source && !whenPresent) throw new Error(`Delivery check source missing: ${sourceKind}`);
  if (!source) return null;
  const receipt = run.nodeStates[node.id].artifacts?.find((item) => item.kind === receiptKind);
  if (!receipt) throw new Error(`Delivery check receipt missing: ${receiptKind}`);
  return kind === 'fix_reverify'
    ? { kind, rootCauseId: source.id, receipt: { id: receipt.id, version: receipt.version } }
    : { kind, receipt: { id: receipt.id, version: receipt.version,
      candidateId: JSON.stringify([source.id, source.version]) } };
}

export function countDeliveryEvent(delivery, event) {
  const limits = delivery.limits ?? DELIVERY_LIMITS;
  const { kind, rootCauseId, agentId, receipt, resourceId, action } = event;
  if (kind === 'fix_reverify') {
    if (typeof rootCauseId !== 'string' || !rootCauseId.trim()) throw new Error('rootCauseId is required');
    const count = delivery.fixRounds[rootCauseId] ?? 0;
    if (deliveryCheckLimit(delivery, { kind, rootCauseId })) {
      return { allowed: false, limit: 'fix_round_limit', count };
    }
    delivery.fixRounds[rootCauseId] = count + 1;
    delivery.totalFixRounds = (delivery.totalFixRounds ?? 0) + 1;
    return { allowed: true, count: count + 1 };
  }
  if (kind === 'full_regression') {
    if (!receipt?.id || !receipt.version || !receipt.candidateId) throw new Error('Full regression needs a versioned receipt and candidateId');
    delivery.regressionCandidates ??= {};
    const limit = deliveryCheckLimit(delivery, { kind, candidateId: receipt.candidateId });
    if (limit) return { allowed: false, limit, count: delivery.fullRegressions };
    delivery.fullRegressions++;
    delivery.regressionCandidates[receipt.candidateId] = { receiptId: receipt.id, version: receipt.version };
    return { allowed: true, count: delivery.fullRegressions };
  }
  if (kind === 'implementation_correction') {
    if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('agentId is required');
    const count = delivery.corrections[agentId] ?? 0;
    if (count >= limits.implementationCorrections) return { allowed: false, limit: 'implementation_correction_limit', count };
    delivery.corrections[agentId] = count + 1;
    return { allowed: true, count: count + 1 };
  }
  if (kind === 'resource') {
    if (!['acquire', 'release'].includes(action) || !['testDatabase', 'sourceSnapshot'].includes(event.resourceKind) ||
      typeof resourceId !== 'string' || !resourceId.trim()) throw new Error('Invalid delivery resource event');
    const resources = delivery.resources[event.resourceKind];
    if (action === 'release') { delete resources[resourceId]; return { allowed: true, count: Object.keys(resources).length }; }
    if (resources[resourceId]) return { allowed: true, count: Object.keys(resources).length };
    const cap = limits[event.resourceKind === 'testDatabase' ? 'testDatabases' : 'sourceSnapshots'];
    if (Object.keys(resources).length >= cap) return { allowed: false, limit: 'resource_limit', count: Object.keys(resources).length };
    resources[resourceId] = true;
    return { allowed: true, count: Object.keys(resources).length };
  }
  throw new Error('Unknown delivery event kind');
}
