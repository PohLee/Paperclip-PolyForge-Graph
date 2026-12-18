import { randomUUID } from 'node:crypto';
import { table } from './store.mjs';

// Persistent branch refresh generations. Every write after a claim carries the claim's
// fence, so a slow or expired worker cannot overwrite the state of a newer one.
export const activeSyncStates = Object.freeze(['queued', 'updating', 'awaiting-readback', 'synced', 'retry-wait']);
export const terminalSyncStates = Object.freeze(['completed', 'handed-off', 'blocked']);
// Blocked for these causes, the same head against the same main cannot change by retrying.
export const needsChangeReasons = Object.freeze(['merge-conflict', 'head-diverged', 'repair-budget-exhausted',
  'retries-exhausted', 'fork-pull', 'diff-incomplete', 'sync-unverified', 'pull-unavailable']);

const sha = /^[a-f0-9]{40}$/;
const activeList = activeSyncStates.map(state => "'" + state + "'").join(',');
const columns = {
  state: 'state', reason: 'reason', attempts: 'attempts', baseSha: 'base_sha', targetBaseSha: 'target_base_sha',
  resultHeadSha: 'result_head_sha', resultBaseSha: 'result_base_sha', successorRunId: 'successor_run_id',
};
const asJson = value => typeof value === 'string' ? JSON.parse(value) : value;

export class FenceLost extends Error {
  constructor() { super('Branch sync claim was lost'); this.code = 'fence-lost'; }
}

function job(row) {
  if (!row) return null;
  return {
    syncId: row.sync_id, companyId: row.company_id, projectId: row.project_id,
    repositoryId: Number(row.repository_id), repository: row.repository, pullNumber: Number(row.pull_number),
    generation: Number(row.generation), sourceRunId: row.source_run_id, requestRef: asJson(row.request_ref),
    originalHeadSha: row.original_head_sha, authorizedHeadSha: row.authorized_head_sha, baseSha: row.base_sha,
    targetBaseSha: row.target_base_sha ?? null, state: row.state, reason: row.reason ?? null,
    attempts: Number(row.attempts), fence: Number(row.fence), claimOwner: row.claim_owner ?? null,
    resultHeadSha: row.result_head_sha ?? null, resultBaseSha: row.result_base_sha ?? null,
    mapping: row.mapping == null ? null : asJson(row.mapping), successorRunId: row.successor_run_id ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at ?? null,
  };
}

export function createBranchSyncStore(db) {
  const syncs = table(db.namespace, 'adlc_branch_syncs');
  const requests = table(db.namespace, 'adlc_merge_requests');

  async function read(syncId) {
    return job((await db.query(`SELECT * FROM ${syncs} WHERE sync_id=$1`, [syncId]))[0]);
  }
  async function active(repositoryId, pullNumber) {
    return job((await db.query(`SELECT * FROM ${syncs} WHERE repository_id=$1 AND pull_number=$2 AND state IN (${activeList})`,
      [repositoryId, pullNumber]))[0]);
  }

  // Release every request held for a terminal refresh. The outcome is derived from the job row, so the
  // statement is idempotent and equally valid right after the job write or later as a repair: a request
  // moves only while it still says 'sync-pending' for exactly this job and belongs to the job's company.
  // Anything final or newer (recorded, conflict, held for another generation) never matches.
  async function releaseRequests(syncId = null) {
    const superseded = "(s.state='handed-off' OR (s.state='completed' AND s.reason='successor-started'))";
    const result = await db.execute(`UPDATE ${requests} r SET
      execution_state=CASE WHEN s.state='blocked' THEN 'verification-failed' WHEN ${superseded} THEN 'superseded' ELSE NULL END,
      execution_reason=CASE WHEN s.state='blocked' THEN 'branch-sync-' || COALESCE(s.reason,'blocked')
        WHEN ${superseded} THEN 'branch-sync-' || s.sync_id ELSE NULL END,
      updated_at=now()
      FROM ${syncs} s WHERE s.state IN ('completed','handed-off','blocked') AND ($1::text IS NULL OR s.sync_id=$1)
      AND r.company_id=s.company_id AND r.execution_state='sync-pending' AND r.execution_reason='branch-sync-' || s.sync_id`,
    [syncId]);
    return result.rowCount;
  }

  // Fenced job write. Every write after a claim carries the claim's fence.
  async function saveFenced(claimed, patch, { delayMs, keep = false, leaseMs = 120_000 } = {}) {
    const sets = [], values = [claimed.syncId, claimed.fence, claimed.claimOwner];
    for (const [key, column] of Object.entries(columns)) {
      if (!Object.hasOwn(patch, key)) continue;
      values.push(patch[key]);
      sets.push(`${column}=$${values.length}`);
    }
    if (Object.hasOwn(patch, 'mapping')) {
      values.push(patch.mapping == null ? null : JSON.stringify(patch.mapping));
      sets.push(`mapping=$${values.length}::jsonb`);
    }
    values.push(delayMs ?? -1);
    sets.push(`next_attempt_at=CASE WHEN $${values.length}::bigint < 0 THEN NULL ELSE now()+($${values.length}::bigint * interval '1 millisecond') END`);
    if (keep) {
      values.push(leaseMs);
      sets.push(`claim_expires_at=now()+($${values.length}::bigint * interval '1 millisecond')`);
    } else sets.push('claim_owner=NULL', 'claim_expires_at=NULL');
    if (terminalSyncStates.includes(patch.state)) sets.push('completed_at=now()');
    const result = await db.execute(`UPDATE ${syncs} SET ${sets.join(',')}, updated_at=now()
      WHERE sync_id=$1 AND fence=$2 AND claim_owner=$3 AND claim_expires_at > now()`, values);
    if (result.rowCount !== 1) throw new FenceLost();
    return { ...claimed, ...patch, claimOwner: keep ? claimed.claimOwner : null };
  }

  async function terminate(claimed, patch, options = {}) {
    if (!terminalSyncStates.includes(patch?.state)) throw new Error('Branch sync termination needs a terminal state');
    const saved = await saveFenced(claimed, patch, { ...options, keep: false });
    // The plugin runtime allows one plain statement per call, so job and requests cannot share a transaction.
    // The job write is the commit point; the release is derived from it and repaired by `reconcile` (run on
    // every claim) should this process stop between the two statements.
    await releaseRequests(claimed.syncId);
    return saved;
  }

  return {
    read,
    active,

    // Coalesce: a PR has at most one active refresh. A newer target only moves a refresh
    // that has not started writing, and never consumes a retry or repair attempt.
    async enqueue(input) {
      const { companyId, projectId, repositoryId, repository, pullNumber, sourceRunId, requestRef,
        authorizedHeadSha, baseSha, targetBaseSha } = input;
      if (![authorizedHeadSha, baseSha].every(value => sha.test(value)) || (targetBaseSha && !sha.test(targetBaseSha))) {
        throw new Error('Invalid branch sync request');
      }
      const existing = await active(repositoryId, pullNumber);
      if (existing) return this.coalesce(existing, companyId, targetBaseSha);
      const prior = (await db.query(`SELECT original_head_sha FROM ${syncs} WHERE company_id=$1 AND repository_id=$2 AND pull_number=$3
        AND result_head_sha=$4 AND state IN ('synced','completed') LIMIT 1`, [companyId, repositoryId, pullNumber, authorizedHeadSha]))[0];
      const result = await db.execute(`INSERT INTO ${syncs} (sync_id,company_id,project_id,repository_id,repository,pull_number,generation,
        source_run_id,request_ref,original_head_sha,authorized_head_sha,base_sha,target_base_sha,state)
        VALUES ($1,$2,$3,$4,$5,$6,(SELECT COALESCE(MAX(generation),0)+1 FROM ${syncs} WHERE repository_id=$4 AND pull_number=$6),
        $7,$8::jsonb,$9,$10,$11,$12,'queued') ON CONFLICT DO NOTHING`,
      ['sync-' + randomUUID(), companyId, projectId, repositoryId, repository, pullNumber, sourceRunId, JSON.stringify(requestRef),
        prior?.original_head_sha ?? authorizedHeadSha, authorizedHeadSha, baseSha, targetBaseSha ?? null]);
      const current = await active(repositoryId, pullNumber);
      if (!current) throw new Error('Branch sync could not be recorded');
      return result.rowCount === 1 ? { job: current, created: true } : this.coalesce(current, companyId, targetBaseSha);
    },

    async coalesce(existing, companyId, targetBaseSha) {
      if (existing.companyId !== companyId) return { job: existing, created: false, conflict: 'pr-owned-by-another-company' };
      if (targetBaseSha && targetBaseSha !== existing.targetBaseSha && ['queued', 'retry-wait'].includes(existing.state)) {
        await db.execute(`UPDATE ${syncs} SET target_base_sha=$2, updated_at=now() WHERE sync_id=$1 AND state IN ('queued','retry-wait')
          AND fence=$3`, [existing.syncId, targetBaseSha, existing.fence]);
      }
      return { job: await read(existing.syncId), created: false };
    },

    // Take the oldest due refresh. The conditional update is the claim: two workers racing
    // on the same row observe the same fence and exactly one update matches.
    async claim({ owner, leaseMs = 120_000, limit = 10 } = {}) {
      await releaseRequests();
      const rows = await db.query(`SELECT * FROM ${syncs} WHERE state IN (${activeList})
        AND (next_attempt_at IS NULL OR next_attempt_at <= now()) AND (claim_expires_at IS NULL OR claim_expires_at < now())
        ORDER BY updated_at LIMIT $1`, [limit]);
      for (const row of rows) {
        const result = await db.execute(`UPDATE ${syncs} SET claim_owner=$2, claim_expires_at=now()+($3::bigint * interval '1 millisecond'),
          fence=fence+1, updated_at=now() WHERE sync_id=$1 AND fence=$4 AND state IN (${activeList})
          AND (claim_expires_at IS NULL OR claim_expires_at < now())`, [row.sync_id, owner, leaseMs, row.fence]);
        if (result.rowCount === 1) return read(row.sync_id);
      }
      return null;
    },

    async assertClaim(claimed) {
      const rows = await db.query(`SELECT 1 FROM ${syncs} WHERE sync_id=$1 AND fence=$2 AND claim_owner=$3 AND claim_expires_at > now()`,
        [claimed.syncId, claimed.fence, claimed.claimOwner]);
      if (!rows.length) throw new FenceLost();
    },

    // Fenced write. `delayMs` schedules the next attempt and `keep` retains the claim while the worker
    // continues. A terminal state goes through `terminate`, so requests held for the refresh are never
    // left behind by a caller that forgets them.
    async save(claimed, patch, options = {}) {
      return terminalSyncStates.includes(patch.state) ? terminate(claimed, patch, options) : saveFenced(claimed, patch, options);
    },

    // End the refresh and release every request held for it: the owner and any other request that joined
    // the same head. Each moves to the job's outcome: blocked -> verification-failed, handed off or
    // successor started -> superseded, already current -> free for ordinary re-evaluation. This is also how
    // a stopped job ends: block(work, reason) terminates with 'blocked'.
    terminate,

    // Repair after an interrupted terminate: release requests whose job is already terminal. Returns the count.
    reconcile: () => releaseRequests(),

    // Hold a request for an active refresh in one guarded statement. The job row is locked while the request
    // moves, so a concurrent terminate either runs afterwards and releases the hold or has already finished
    // and the hold is refused. The request must belong to the job's company and must not be final. A refusal
    // leaves the request untouched, eligible for ordinary re-evaluation: { bound: false, reason }.
    async bindRequest(ref, companyId, syncId) {
      if (ref.kind === 'refresh-successor') { // No merge request exists yet; only the job matters.
        const current = await read(syncId);
        return current && current.companyId === companyId && activeSyncStates.includes(current.state)
          ? { bound: true } : { bound: false, reason: 'sync-finished' };
      }
      const result = await db.execute(`UPDATE ${requests} r SET execution_state='sync-pending', execution_reason='branch-sync-' || s.sync_id,
        updated_at=now() FROM (SELECT sync_id FROM ${syncs} WHERE sync_id=$7 AND company_id=$1 AND state IN (${activeList}) FOR SHARE) s
        WHERE r.company_id=$1 AND r.run_id=$2 AND r.node_id=$3 AND r.attempt_index=$4 AND r.kind=$5 AND r.fingerprint=$6
        AND r.disposition='admitted' AND (r.execution_state IS NULL OR r.execution_state IN ('verified','verification-failed','sync-pending'))`,
      [companyId, ref.runId, ref.nodeId, ref.attemptIndex, ref.kind, ref.fingerprint, syncId]);
      if (result.rowCount === 1) return { bound: true };
      const current = await read(syncId);
      return { bound: false, reason: current && activeSyncStates.includes(current.state) ? 'request-unavailable' : 'sync-finished' };
    },

    // Unfenced request write for operators and tests. The refresh itself uses `bindRequest` and `terminate`.
    async setRequestState(ref, companyId, state, reason) {
      if (ref.kind === 'refresh-successor') return; // No new merge request exists yet.
      await db.execute(`UPDATE ${requests} SET execution_state=$7, execution_reason=$8, updated_at=now()
        WHERE company_id=$1 AND run_id=$2 AND node_id=$3 AND attempt_index=$4 AND kind=$5 AND fingerprint=$6 AND disposition='admitted'
        AND execution_state IS DISTINCT FROM 'recorded' AND execution_state IS DISTINCT FROM 'ownership-conflict'`,
      [companyId, ref.runId, ref.nodeId, ref.attemptIndex, ref.kind, ref.fingerprint, state, reason ?? null]);
    },

    async latest(repositoryId, pullNumber) {
      return job((await db.query(`SELECT * FROM ${syncs} WHERE repository_id=$1 AND pull_number=$2 ORDER BY generation DESC LIMIT 1`,
        [repositoryId, pullNumber]))[0]);
    },

    // Automatic repair hand-offs already spent on the same failure of the same head.
    async handoffCount({ repositoryId, pullNumber, authorizedHeadSha, reason }) {
      const rows = await db.query(`SELECT count(*) AS n FROM ${syncs} WHERE repository_id=$1 AND pull_number=$2
        AND authorized_head_sha=$3 AND reason=$4 AND state='handed-off'`, [repositoryId, pullNumber, authorizedHeadSha, reason]);
      return Number(rows[0]?.n ?? 0);
    },

    async bySuccessor(companyId, runId) {
      return job((await db.query(`SELECT * FROM ${syncs} WHERE company_id=$1 AND successor_run_id=$2 ORDER BY generation DESC LIMIT 1`,
        [companyId, runId]))[0]);
    },

    // Walk recorded generations from `toHeadSha` back to `fromHeadSha`. Each link was written only
    // after the host verified GitHub's parents, tree and change set for that step.
    async chain({ companyId, repositoryId, pullNumber, fromHeadSha, toHeadSha }) {
      if (![fromHeadSha, toHeadSha].every(value => sha.test(value))) return null;
      const steps = [];
      for (let cursor = toHeadSha; cursor !== fromHeadSha;) {
        if (steps.length >= 50) return null;
        const row = job((await db.query(`SELECT * FROM ${syncs} WHERE company_id=$1 AND repository_id=$2 AND pull_number=$3
          AND result_head_sha=$4 AND state IN ('synced','completed') AND mapping IS NOT NULL ORDER BY generation DESC LIMIT 1`,
        [companyId, repositoryId, pullNumber, cursor]))[0]);
        if (!row || row.authorizedHeadSha === cursor) return null;
        steps.unshift(row);
        cursor = row.authorizedHeadSha;
      }
      return steps;
    },
  };
}

// Trusted server-side mapping from an authorized head to a later head. Everything comes from
// rows this host wrote after reading GitHub; callers supply identifiers, never evidence.
// `chain` has the shape the continuity kernel's clean-sync reconciliation consumes.
export async function resolvePureSyncMapping(db, { companyId, repositoryId, pullNumber, fromHeadSha, toHeadSha }, store = createBranchSyncStore(db)) {
  if (fromHeadSha === toHeadSha) return { pureSync: true, fromHeadSha, toHeadSha, chain: [], steps: [], syncOnlyEligible: true, ineligibleReasons: [] };
  const rows = await store.chain({ companyId, repositoryId, pullNumber, fromHeadSha, toHeadSha });
  if (!rows?.length) return null;
  const steps = rows.map(row => ({
    syncId: row.syncId, generation: row.generation, projectId: row.projectId, sourceRunId: row.sourceRunId, successorRunId: row.successorRunId,
    fromHeadSha: row.authorizedHeadSha, toHeadSha: row.resultHeadSha, oldBaseSha: row.baseSha, newBaseSha: row.resultBaseSha,
    mapping: row.mapping,
  }));
  const valid = steps.every(step => step.mapping?.kind === 'pure-branch-sync' && step.mapping.fromHeadSha === step.fromHeadSha &&
    step.mapping.toHeadSha === step.toHeadSha && step.mapping.oldBaseSha === step.oldBaseSha && step.mapping.newBaseSha === step.newBaseSha &&
    step.mapping.parents?.[0] === step.fromHeadSha && step.mapping.parents?.[1] === step.newBaseSha &&
    step.mapping.treeSha === step.mapping.expectedTreeSha);
  if (!valid) return null;
  const reasons = [...new Set(steps.flatMap(step => step.mapping.ineligibleReasons ?? []))];
  return {
    pureSync: true, fromHeadSha, toHeadSha, steps,
    chain: steps.map(step => ({ previousHead: step.fromHeadSha, previousBase: step.oldBaseSha, head: step.toHeadSha,
      base: step.newBaseSha, clean: true, complete: true, unaffected: step.mapping.syncOnlyEligible === true })),
    syncOnlyEligible: steps.every(step => step.mapping.syncOnlyEligible === true), ineligibleReasons: reasons,
  };
}
