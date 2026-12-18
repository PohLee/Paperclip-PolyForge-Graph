import { randomUUID } from 'node:crypto';
import { FenceLost, activeSyncStates, terminalSyncStates } from '../../src/plugin/branch-sync-store.mjs';

// In-memory twin of createBranchSyncStore for tests that need no database. The shared contract
// suite runs against both, so the two cannot drift apart silently.
export function createMemoryBranchSyncStore() {
  const rows = new Map();
  let clock = Date.now();
  const requestStates = [];
  const active = row => activeSyncStates.includes(row.state);
  const copy = row => row && structuredClone(row);
  const pull = (repositoryId, pullNumber) => [...rows.values()].filter(row => row.repositoryId === repositoryId && row.pullNumber === pullNumber);

  const store = {
    rows, requestStates,
    advance(ms) { clock += ms; },
    expireClaim(syncId) { rows.get(syncId).claimExpiresAt = clock - 1; },
    makeDue(syncId) { rows.get(syncId).nextAttemptAt = null; },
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
      const row = [...rows.values()].filter(active)
        .find(item => (item.nextAttemptAt == null || item.nextAttemptAt <= clock) && (item.claimExpiresAt == null || item.claimExpiresAt < clock));
      if (!row) return null;
      Object.assign(row, { claimOwner: owner, claimExpiresAt: clock + leaseMs, fence: row.fence + 1 });
      return copy(row);
    },
    async assertClaim(claimed) {
      const row = rows.get(claimed.syncId);
      if (row.fence !== claimed.fence || row.claimOwner !== claimed.claimOwner || !(row.claimExpiresAt > clock)) throw new FenceLost();
    },
    async save(claimed, patch, { delayMs, keep = false, leaseMs = 120_000 } = {}) {
      await store.assertClaim(claimed);
      const row = rows.get(claimed.syncId);
      for (const key of ['state', 'reason', 'attempts', 'baseSha', 'targetBaseSha', 'resultHeadSha', 'resultBaseSha', 'successorRunId', 'mapping']) {
        if (Object.hasOwn(patch, key)) row[key] = structuredClone(patch[key]);
      }
      row.nextAttemptAt = delayMs == null ? null : clock + delayMs;
      if (keep) row.claimExpiresAt = clock + leaseMs; else { row.claimOwner = null; row.claimExpiresAt = null; }
      if (terminalSyncStates.includes(patch.state)) row.completedAt = clock;
      return { ...claimed, ...patch, claimOwner: keep ? claimed.claimOwner : null };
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
