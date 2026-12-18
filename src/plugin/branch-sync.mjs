import { syncPermissionForSuccessor } from './sync-authorization.mjs';
import { randomUUID } from 'node:crypto';
import { compatibilityIssues } from '../core/compatibility.mjs';
import { assertAutomationModeCeiling } from '../host/automation-mode.mjs';
import { verificationPolicy } from '../host/verification-policy.mjs';
import { FenceLost, needsChangeReasons } from './branch-sync-store.mjs';

// Safe branch synchronization after main advanced under an approved PR. The host merges main
// into the PR branch only when the project opted in, proves GitHub produced a clean integration
// of exactly the previous head and a newer main commit, and then starts a fresh verification run
// for the new head. Nothing here writes main, signs a decision or reuses an approval.
export const branchSyncLimits = Object.freeze({
  maxAttempts: 6, baseDelayMs: 30_000, maxDelayMs: 900_000, holdDelayMs: 300_000, readbackDelayMs: 15_000,
  leaseMs: 120_000, readbackAttempts: 4, readbackCycles: 3, maxRepairHandoffs: 2,
});

const sha = /^[a-f0-9]{40}$/;
const typed = new Set(['merge-conflict', 'head-diverged', 'fork-pull', 'diff-incomplete', 'sync-unverified', 'pull-unavailable']);

export const branchSyncEnabled = project =>
  project?.implementationBranchSyncEnabled === true && project.implementationMergeEnabled === true && project.githubAccess !== 'paperclip';

// A condition that may clear by itself (hold, pending receipt). It is retried later without
// spending the retry budget.
export class SyncDeferral extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
// A condition retrying cannot change. The refresh ends with this typed cause.
export class SyncBlock extends Error {
  constructor(reason, { handoff = false } = {}) { super(reason); this.reason = reason; this.handoff = handoff; }
}

// Called when a merge attempt found main ahead of the PR. Coalesces into the active refresh and
// holds the request so it stops polling GitHub while the refresh owns the PR.
export async function requestBranchSync({ store, companyId, run, project, repository, pullNumber, requestRef, headSha, error }) {
  if (!branchSyncEnabled(project) || !sha.test(headSha)) return { queued: false, reason: 'sync-disabled' };
  // A released request is scanned again on each tick. Recheck the current
  // policy before enqueue so a refusal creates no jobs and can clear without
  // another commit. The worker still checks for changes after enqueue.
  try { assertSuccessorSupported(run, project); }
  catch (error) {
    if (error instanceof SyncBlock) return { queued: false, reason: error.reason, blocked: true };
    throw error;
  }
  const latest = await store.latest(project.githubRepositoryId, pullNumber);
  // Verification can race an external Update branch before our first claim.
  // Neither the moving target nor the PR head is the old integration base.
  const plan = run.nodeStates?.modernize?.attempts?.at(-1)?.output?.adlcProductMethods?.modernize_report;
  const hint = [error?.mergeBaseSha,
    plan?.headSha === headSha && plan.baseBranch === 'main' && plan.mergeBaseSha,
    latest?.companyId === companyId && latest.resultHeadSha === headSha && latest.resultBaseSha,
  ].find(value => sha.test(value));
  if (!hint) return { queued: false, reason: 'merge-base-unavailable' };
  if (latest && ['blocked', 'handed-off'].includes(latest.state) && needsChangeReasons.includes(latest.reason) &&
    latest.authorizedHeadSha === headSha && latest.targetBaseSha && latest.targetBaseSha === error?.expectedBaseSha) {
    // Same head, same main, same refusal: nothing changed that a new attempt could use.
    return { queued: false, reason: latest.reason, blocked: true };
  }
  const result = await store.enqueue({ companyId, projectId: run.input.projectId, repositoryId: project.githubRepositoryId,
    repository, pullNumber, sourceRunId: run.id, requestRef, authorizedHeadSha: headSha, baseSha: hint,
    targetBaseSha: sha.test(error?.expectedBaseSha) ? error.expectedBaseSha : null });
  if (result.conflict) return { queued: false, reason: result.conflict };
  // A refresh can only bind a request of the same candidate head.
  if (result.job.authorizedHeadSha !== headSha) return { queued: false, reason: 'refresh-for-another-head' };
  // Hold the request only while the refresh is still active. Another request for the same head may
  // already own the job: it joins it, and every held request is released with the job. A finished job
  // or a final request leaves this one untouched and eligible for ordinary re-evaluation.
  const held = await store.bindRequest(requestRef, companyId, result.job.syncId);
  if (!held.bound) return { queued: false, reason: held.reason };
  return { queued: true, job: result.job, joined: !result.created };
}

// Main can move again before the successor reaches G5. Only the latest
// host-created successor of an admitted PR is eligible for another update.
// A user-supplied branch_sync input alone never authorizes a branch write.
export async function refreshDuringVerification({ store, companyId, run, project, repository, pullNumber, headSha, error }) {
  const link = run.input?.branch_sync;
  const pull = run.input?.pr_head;
  if (error?.code !== 'base-drift' || !branchSyncEnabled(project) || run.status !== 'running' ||
      run.graph?.id !== 'verification' || link?.kind !== 'verification' || !link.syncId ||
      run.input.paperclipCompanyId !== companyId || run.input.projectId !== project.id ||
      pull?.headSha !== headSha || pull.repository !== repository || pull.pullNumber !== pullNumber) return false;
  const latest = await store.latest(project.githubRepositoryId,pullNumber);
  if (latest?.syncId !== link.syncId || latest.state !== 'completed' || latest.successorRunId !== run.id ||
      latest.resultHeadSha !== headSha || latest.companyId !== companyId || latest.projectId !== project.id ||
      latest.repository !== repository || latest.mapping?.kind !== 'pure-branch-sync') return false;
  const queued = await requestBranchSync({ store, companyId, run, project, repository, pullNumber, headSha, error,
    requestRef:{kind:'refresh-successor',runId:run.id,priorSyncId:link.syncId} });
  return queued.queued;
}

function assertSuccessorSupported(run, project) {
  if (run.packId !== 'adlc' || run.graph?.id !== 'verification' || !run.input?.pr_head || !run.startedBy?.id ||
      !['human', 'agent'].includes(run.startedBy.kind)) {
    throw new SyncBlock('successor-unsupported');
  }
  if (run.input.maintenance_admission_receipt) throw new SyncBlock('maintenance-readmission-required');
  let policy;
  try { policy = verificationPolicy(run.graph); }
  catch { throw new SyncBlock('successor-unsupported'); }
  if (policy.automationCeiling) {
    try { assertAutomationModeCeiling(run.mode, project ?? {}); }
    catch { throw new SyncBlock('successor-mode-disallowed'); }
  }
}

export async function startSuccessorRun({ engine, host, run, project, headSha, syncId, kind, reason, groomingDelegation }) {
  assertSuccessorSupported(run, project);
  const { goalContext: _goal, parentWorkflow: _parentWorkflow, parentRunId: _parent, ...inherited } = run.input;
  // Grooming work keeps exact G5 approval on every head unless the grooming host allows
  // limited delegation for this project (opt-in, migration 041, trusted protected-input
  // observation). Even then the grant reaches G5 only through the grooming merge checks.
  const groomingWork = run.input.grooming_handoff !== undefined;
  const grant = kind === 'verification' && (!groomingWork || await groomingDelegation?.(run, project) === true) &&
    await syncPermissionForSuccessor({ engine, db:host.db, run, project, headSha, syncId });
  const mode = grant ? 'assisted' : groomingWork || run.input.branch_sync?.grant ? 'manual' : (run.mode ?? 'manual');
  if (grant) assertAutomationModeCeiling(mode,project);
  const input = { ...inherited, parentRunId: run.id, pr_head: { ...run.input.pr_head, version: headSha, headSha },
    branch_sync: { syncId, kind, ...(grant && {grant}), ...(reason && { reason }), previousHeadSha: run.input.pr_head.headSha, headSha } };
  const started = await engine.startRun({ packId: run.packId, packVersion: run.packVersion, graphId: run.graph.id,
    graphVersion: run.graph.version, input, mode,
    // The Pack adapter never lets the host system actor start a domain run. Like a child workflow, the
    // successor is started under the predecessor's immutable initiator, so the same start rules apply.
    actor: run.startedBy,
    idempotencyKey: 'branch-sync:' + syncId + ':' + kind });
  if (!started?.id) throw new Error('Successor verification run was not created');
  return started.id;
}

const delay = attempts => Math.min(branchSyncLimits.maxDelayMs, branchSyncLimits.baseDelayMs * 2 ** Math.max(0, attempts));
const cause = error => (typed.has(error?.code) || error instanceof SyncBlock) ? (error.reason ?? error.code) : null;

// Process claimed refreshes. `connect` returns a GitHub adapter with branch-update scope for the
// run's project, `loadRun` returns the current run, project and lineage readiness, and
// `startSuccessor` creates the linked verification run.
export async function runBranchSyncs({ store, connect, loadRun, receiptState, startSuccessor, sleep, owner = 'sync-' + randomUUID(), limit = 5, logger }) {
  const outcomes = [];
  for (let index = 0; index < limit; index++) {
    const claimed = await store.claim({ owner, leaseMs: branchSyncLimits.leaseMs });
    if (!claimed) break;
    try { outcomes.push({ syncId: claimed.syncId, ...await advance(claimed) }); }
    catch (error) {
      if (error instanceof FenceLost) { outcomes.push({ syncId: claimed.syncId, state: 'fenced' }); continue; }
      logger?.warn?.('Branch sync deferred', { syncId: claimed.syncId, code: error?.code ?? error?.name });
      outcomes.push({ syncId: claimed.syncId, state: 'error' });
    }
  }
  return outcomes;

  // `work.claimed` always holds the latest fenced view of the job, so a failure is settled against
  // what was last written rather than what was claimed.
  async function advance(claimed) {
    const work = { claimed };
    try {
      return claimed.state === 'synced' ? await finish(work) : await synchronize(work);
    } catch (error) {
      if (error instanceof FenceLost) throw error;
      return settle(work, error);
    }
  }

  async function write(work, patch, options) { return work.claimed = await store.save(work.claimed, patch, options); }
  async function release(work, state, reason, extra = {}, options = {}) {
    await write(work, { state, reason, ...extra }, options);
    return { state, reason };
  }

  async function settle(work, error) {
    const { claimed } = work;
    if (error instanceof SyncDeferral) return release(work, claimed.state === 'synced' ? 'synced' : 'retry-wait', error.reason, {}, { delayMs: branchSyncLimits.holdDelayMs });
    if (error instanceof SyncBlock && error.handoff) return handoff(work, error.reason);
    const code = cause(error);
    if (code === 'merge-conflict') return handoff(work, code);
    if (code) return block(work, code);
    const attempts = claimed.attempts + 1;
    logger?.warn?.('Branch sync step failed; will retry', { syncId: claimed.syncId, state: claimed.state, attempts,
      name: error?.name, code: error?.code });
    if (attempts >= branchSyncLimits.maxAttempts) return block(work, 'retries-exhausted', { attempts });
    const keep = ['updating', 'awaiting-readback', 'synced'].includes(claimed.state) ? claimed.state : 'retry-wait';
    return release(work, keep, 'transient-failure', { attempts }, { delayMs: delay(attempts) });
  }

  async function block(work, reason, extra = {}) {
    const { claimed } = work;
    // One terminal write ends the job and releases every request held for it (also how a stopped job ends).
    work.claimed = await store.terminate(work.claimed, { state: 'blocked', reason, ...extra });
    logger?.warn?.('Branch sync blocked', { syncId: claimed.syncId, reason });
    return { state: 'blocked', reason };
  }

  // A conflict or failed check needs engineering. The existing verification path starts again on the
  // unchanged head and routes its `modernize` rework; the budget caps repeated automatic hand-offs.
  async function handoff(work, reason) {
    const { claimed } = work;
    const spent = await store.handoffCount({ repositoryId: claimed.repositoryId, pullNumber: claimed.pullNumber,
      authorizedHeadSha: claimed.authorizedHeadSha, reason });
    if (spent >= branchSyncLimits.maxRepairHandoffs) return block(work, 'repair-budget-exhausted');
    const context = await loadRun(claimed);
    if (!context.run || context.hold) return block(work, context.hold ? 'run-on-hold' : 'run-missing');
    const runId = await startSuccessor({ context, claimed, headSha: claimed.authorizedHeadSha, kind: 'repair-handoff', reason });
    work.claimed = await store.terminate(work.claimed, { state: 'handed-off', reason, successorRunId: runId });
    return { state: 'handed-off', reason, successorRunId: runId };
  }

  async function guard(claimed) {
    const context = await loadRun(claimed);
    if (!context.run) throw new SyncBlock('run-missing');
    if (!branchSyncEnabled(context.project)) throw new SyncBlock('sync-disabled');
    const { status } = context.run;
    // An admitted request normally belongs to a completed verification. An
    // in-flight refresh loses its authority when that verification ends.
    if (['stopped', 'failed', 'rework_required'].includes(status) ||
        (status === 'completed' && claimed.requestRef?.kind === 'refresh-successor'))
      throw new SyncBlock('source-run-ended');
    if (context.hold || status === 'paused') throw new SyncDeferral('run-on-hold');
    if (claimed.requestRef?.kind === 'refresh-successor' && status !== 'running')
      throw new SyncBlock('source-run-unavailable');
    assertSuccessorSupported(context.run, context.project);
    if (context.engine && compatibilityIssues(context.run.pack, context.run.graph,
      {availableCapabilities:context.engine.availableCapabilities}).length)
      throw new SyncDeferral('verification-capability-unavailable');
    if (context.lineageError) throw new SyncBlock('scheduled-lineage');
    if (context.project.repository?.toLowerCase() !== claimed.repository.toLowerCase() ||
        Number(context.project.githubRepositoryId) !== Number(claimed.repositoryId)) throw new SyncBlock('sync-disabled');
    const receipt = await receiptState(claimed);
    if (receipt?.conflict) throw new SyncBlock('ownership-conflict');
    if (receipt?.mergeCommitSha) throw new SyncBlock('already-merged');
    if (receipt && !receipt.failure) throw new SyncDeferral('merge-receipt-pending');
    return context;
  }

  async function complete(work, reason) {
    work.claimed = await store.terminate(work.claimed, { state: 'completed', reason });
    return { state: 'completed', reason };
  }

  async function synchronize(work) {
    const { claimed } = work;
    const context = await guard(claimed);
    const github = await connect(claimed, context);
    const { repository, pullNumber } = claimed;
    const authorize = async () => {
      await store.assertClaim(work.claimed);
      const fresh = await guard(work.claimed);
      if (fresh.project.implementationBranchSyncEnabled !== true) throw new SyncBlock('sync-disabled');
    };
    const contractsRoot = context.project.contracts_root ?? context.project.contractsRoot ?? 'knowledge/contracts';
    const verify = async toHeadSha => recorded(work, await github.verifyBranchSync({ repository, fromHeadSha: claimed.authorizedHeadSha,
      toHeadSha, oldBaseSha: work.claimed.baseSha, contractsRoot }));
    const observed = await github.observeBranchSync({ repository, pullNumber });
    if (observed.merged) throw new SyncBlock('already-merged');
    if (!observed.open || observed.draft || observed.baseRef !== 'main' || !observed.baseRepository) throw new SyncBlock('pull-unavailable');
    // Either an earlier update landed and its response was lost, or someone edited the branch. Only a
    // head GitHub proves to be a clean sync of the authorized head is accepted.
    if (observed.headSha !== claimed.authorizedHeadSha) return verify(observed.headSha);
    if (observed.current) return complete(work, 'already-current');
    if (claimed.state === 'awaiting-readback' && claimed.attempts < branchSyncLimits.readbackCycles) {
      // GitHub accepted the update and has not applied it yet. Give it time before sending it again.
      return release(work, 'awaiting-readback', 'awaiting-github-readback', { attempts: claimed.attempts + 1 }, { delayMs: branchSyncLimits.readbackDelayMs });
    }
    // Write ahead: from here a lost response is recovered by reading the head back.
    await write(work, { state: 'updating', reason: 'update-sent', baseSha: observed.mergeBaseSha, targetBaseSha: observed.mainSha },
      { keep: true, leaseMs: branchSyncLimits.leaseMs });
    const result = await github.updatePullBranch({ repository, pullNumber, expectedHeadSha: claimed.authorizedHeadSha }, authorize,
      { readbackAttempts: branchSyncLimits.readbackAttempts, sleep });
    if (result.current) return complete(work, 'already-current');
    if (!result.headSha) {
      const attempts = work.claimed.attempts + 1;
      if (attempts >= branchSyncLimits.maxAttempts) return block(work, 'retries-exhausted', { attempts });
      return release(work, 'awaiting-readback', 'awaiting-github-readback', { attempts }, { delayMs: branchSyncLimits.readbackDelayMs });
    }
    return verify(result.headSha);
  }

  async function recorded(work, mapping) {
    await write(work, { state: 'synced', reason: mapping.syncOnlyEligible ? 'pure-sync' : 'sync-requires-review',
      resultHeadSha: mapping.toHeadSha, resultBaseSha: mapping.newBaseSha, mapping }, { keep: true, leaseMs: branchSyncLimits.leaseMs });
    return finish(work);
  }

  async function finish(work) {
    const { claimed } = work;
    // Recheck holds, project policy and any concurrent receipt after the
    // remote update, including on recovery from a lost worker lease.
    const context = await guard(claimed);
    // The old merge request and its approval belong to the previous head. The new head earns
    // its own verification, review and merge decision.
    let successorRunId = claimed.successorRunId;
    if (!successorRunId) {
      successorRunId = await startSuccessor({ context, claimed, headSha: claimed.resultHeadSha, kind: 'verification' });
      await write(work, { successorRunId }, { keep: true, leaseMs: branchSyncLimits.leaseMs });
    }
    work.claimed = await store.terminate(work.claimed, { state: 'completed', reason: 'successor-started' });
    return { state: 'completed', reason: 'successor-started', successorRunId };
  }
}
