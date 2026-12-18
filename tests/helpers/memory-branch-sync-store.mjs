import { randomUUID } from 'node:crypto';
import { FenceLost, activeSyncStates, terminalSyncStates } from '../../src/plugin/branch-sync-store.mjs';

const bindable = [null, 'verified', 'verification-failed', 'sync-pending'];
const requestKey = (ref, companyId) => JSON.stringify([companyId, ref.runId, ref.nodeId, ref.attemptIndex, ref.kind, ref.fingerprint]);

// In-memory twin of createBranchSyncStore for tests that need no database. The shared contract
// suite runs against both, so the two cannot drift apart silently. Each operation runs without
// yielding, which is the atomicity the PostgreSQL statements provide.
//
// Merge requests are modelled too. In `strict` mode a request must be registered with `addRequest`
// before it can be held, as the table row must exist in PostgreSQL. Otherwise a request is created
// on first use and any request may be held, which is enough for tests of the worker alone.
// `requestStates` is the ordered log of every request change.
export function createMemoryBranchSyncStore({ strict = false } = {}) {
  const rows = new Map();
  const requests = new Map();
  let clock = Date.now();
  const requestStates = [];
  const active = row => activeSyncStates.includes(row.state);
  const copy = row => row && structuredClone(row);
  const pull = (repositoryId, pullNumber) => [...rows.values()].filter(row => row.repositoryId === repositoryId && row.pullNumber === pullNumber);

  function setRequest(entry, state, reason) {
    entry.state = state;
    entry.reason = reason ?? null;
    requestStates.push({ ref: entry.ref, companyId: entry.companyId, state, reason: reason ?? null });
  }

  // The outcome of a terminal job for the requests held for it, derived from the job alone.
  function outcome(row) {
    if (row.state === 'blocked') return ['verification-failed', 'branch-sync-' + (row.reason ?? 'blocked')];
    if (row.state === 'handed-off' || (row.state === 'completed' && row.reason === 'successor-started')) return ['superseded', 'branch-sync-' + row.syncId];
    return [null, null];
  }

  function release(syncId = null) {
    let released = 0;
    for (const row of rows.values()) {
      if (!terminalSyncStates.includes(row.state) || (syncId && row.syncId !== syncId)) continue;
      for (const entry of requests.values()) {
        if (entry.companyId !== row.companyId || entry.state !== 'sync-pending' || entry.reason !== 'branch-sync-' + row.syncId) continue;
        setRequest(entry, ...outcome(row));
        released++;
      }
    }
    return released;
  }

  async function assertClaim(claimed) {
    const row = rows.get(claimed.syncId);
    if (row.fence !== claimed.fence || row.claimOwner !== claimed.claimOwner || !(row.claimExpiresAt > clock)) throw new FenceLost();
  }

  async function saveFenced(claimed, patch, { delayMs, keep = false, leaseMs = 120_000 } = {}) {
    await assertClaim(claimed);
    const row = rows.get(claimed.syncId);
    for (const key of ['state', 'reason', 'attempts', 'baseSha', 'targetBaseSha', 'resultHeadSha', 'resultBaseSha', 'successorRunId', 'mapping']) {
      if (Object.hasOwn(patch, key)) row[key] = structuredClone(patch[key]);
    }
    row.nextAttemptAt = delayMs == null ? null : clock + delayMs;
    if (keep) row.claimExpiresAt = clock + leaseMs; else { row.claimOwner = null; row.claimExpiresAt = null; }
    if (terminalSyncStates.includes(patch.state)) row.completedAt = clock;
    return { ...claimed, ...patch, claimOwner: keep ? claimed.claimOwner : null };
  }

  const store = {
    rows, requestStates, requests,
    advance(ms) { clock += ms; },
    expireClaim(syncId) { rows.get(syncId).claimExpiresAt = clock - 1; },
    makeDue(syncId) { rows.get(syncId).nextAttemptAt = null; },
    // Test fixtures: a merge request row, and a terminal job whose release never ran (a crash between the two writes).
    addRequest(ref, companyId, state = null, reason = null) { requests.set(requestKey(ref, companyId), { ref, companyId, state, reason }); },
    requestState(ref, companyId) {
      const entry = requests.get(requestKey(ref, companyId));
      return entry ? { state: entry.state, reason: entry.reason } : null;
    },
    forceTerminal(syncId, state, reason = null) { Object.assign(rows.get(syncId), { state, reason, claimOwner: null, claimExpiresAt: null, completedAt: clock }); },
    async read(syncId) { return copy(rows.get(syncId)) ?? null; },
    async active(repositoryId, pullNumber) { return copy(pull(repositoryId, pullNumber).find(active)) ?? null; },
    async enqueue(input) {
      const existing = pull(input.repositoryId, input.pullNumber).find(active);
      if (existing) return store.coalesce(copy(existing), input.companyId, input.targetBaseSha);
      const prior = pull(input.repositoryId, input.pullNumber).find(row => row.companyId === input.companyId &&
        row.resultHeadSha === input.authorizedHeadSha && ['synced', 'completed'].includes(row.state));
      const generation = Math.max(0, ...pull(input.repositoryId, input.pullNumber).map(row => row.generation)) + 1;
      const row = { syncId: 'sync-' + randomUUID(), companyId: input.companyId, projectId: input.projectId, repositoryId: input.repositoryId,
        repository: input.repository, pullNumber: input.pullNumber, generation, sourceRunId: input.sourceRunId, requestRef: input.requestRef,
        originalHeadSha: prior?.originalHeadSha ?? input.authorizedHeadSha, authorizedHeadSha: input.authorizedHeadSha, baseSha: input.baseSha,
        targetBaseSha: input.targetBaseSha ?? null, state: 'queued', reason: null, attempts: 0, fence: 0, claimOwner: null, claimExpiresAt: null,
        nextAttemptAt: null, resultHeadSha: null, resultBaseSha: null, mapping: null, successorRunId: null, completedAt: null };
      rows.set(row.syncId, row);
      return { job: copy(row), created: true };
    },
    async coalesce(existing, companyId, targetBaseSha) {
      if (existing.companyId !== companyId) return { job: existing, created: false, conflict: 'pr-owned-by-another-company' };
      const row = rows.get(existing.syncId);
      if (targetBaseSha && targetBaseSha !== row.targetBaseSha && ['queued', 'retry-wait'].includes(row.state)) row.targetBaseSha = targetBaseSha;
      return { job: copy(row), created: false };
    },
    async claim({ owner, leaseMs = 120_000 } = {}) {
      release();
      const row = [...rows.values()].filter(active)
        .find(item => (item.nextAttemptAt == null || item.nextAttemptAt <= clock) && (item.claimExpiresAt == null || item.claimExpiresAt < clock));
      if (!row) return null;
      Object.assign(row, { claimOwner: owner, claimExpiresAt: clock + leaseMs, fence: row.fence + 1 });
      return copy(row);
    },
    assertClaim,
    async save(claimed, patch, options = {}) {
      return terminalSyncStates.includes(patch.state) ? store.terminate(claimed, patch, options) : saveFenced(claimed, patch, options);
    },
    async terminate(claimed, patch, options = {}) {
      if (!terminalSyncStates.includes(patch?.state)) throw new Error('Branch sync termination needs a terminal state');
      const saved = await saveFenced(claimed, patch, { ...options, keep: false });
      release(claimed.syncId);
      return saved;
    },
    async reconcile() { return release(); },
    async bindRequest(ref, companyId, syncId) {
      const row = rows.get(syncId);
      if (!row || row.companyId !== companyId || !active(row)) return { bound: false, reason: row && active(row) ? 'request-unavailable' : 'sync-finished' };
      if (ref.kind === 'refresh-successor') return { bound: true };
      const key = requestKey(ref, companyId);
      let entry = requests.get(key);
      if (!entry && !strict) { entry = { ref, companyId, state: null, reason: null }; requests.set(key, entry); }
      if (!entry || (strict && !bindable.includes(entry.state))) return { bound: false, reason: 'request-unavailable' };
      setRequest(entry, 'sync-pending', 'branch-sync-' + syncId);
      return { bound: true };
    },
    async setRequestState(ref, companyId, state, reason) { requestStates.push({ ref, companyId, state, reason: reason ?? null }); },
    async latest(repositoryId, pullNumber) { return copy(pull(repositoryId, pullNumber).sort((a, b) => b.generation - a.generation)[0]) ?? null; },
    async handoffCount({ repositoryId, pullNumber, authorizedHeadSha, reason }) {
      return pull(repositoryId, pullNumber).filter(row => row.authorizedHeadSha === authorizedHeadSha && row.reason === reason && row.state === 'handed-off').length;
    },
    async bySuccessor(companyId, runId) {
      return copy([...rows.values()].filter(row => row.companyId === companyId && row.successorRunId === runId).sort((a, b) => b.generation - a.generation)[0]) ?? null;
    },
    async chain({ companyId, repositoryId, pullNumber, fromHeadSha, toHeadSha }) {
      const steps = [];
      for (let cursor = toHeadSha; cursor !== fromHeadSha;) {
        if (steps.length >= 50) return null;
        const row = pull(repositoryId, pullNumber).filter(item => item.companyId === companyId && item.resultHeadSha === cursor &&
          ['synced', 'completed'].includes(item.state) && item.mapping).sort((a, b) => b.generation - a.generation)[0];
        if (!row || row.authorizedHeadSha === cursor) return null;
        steps.unshift(copy(row));
        cursor = row.authorizedHeadSha;
      }
      return steps;
    },
  };
  return store;
}
