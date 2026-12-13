import { PaperclipStore, getDispatch, getGraphConfig } from './store.mjs';
import { readNativeRun } from './execution-facts.mjs';
import { readOwner } from './continuity-store.mjs';
import { activeDispatchAttempt } from '../core/node-attempt.mjs';

// The reader is bound to a Graph dispatch by the worker. It never takes an
// eligibility object from a command, and does not assert capabilities that the
// Paperclip SDK does not provide.
export function createNativeCapacityReader({ ctx, runId, nodeId, attempt }) {
  if (!ctx?.db || !runId || nodeId !== 'build-tickets' || !Number.isSafeInteger(attempt) || attempt < 1) throw new TypeError('Bound build dispatch required');
  async function load({ companyId, projectId, deliveryKey, actor }) {
    if (!companyId || !projectId || !deliveryKey || actor?.kind !== 'agent' || !actor.id || !actor.executionId) return null;
    const store = new PaperclipStore(ctx.db, companyId);
    const state = await store.readRunState(runId);
    const run = state?.runs?.[runId];
    if (!run || run.id !== runId || run.status !== 'running' || run.input?.paperclipCompanyId !== companyId ||
        run.input?.projectId !== projectId || run.deliveryKey !== deliveryKey || run.packId !== 'adlc' || run.graph?.id !== 'implementation') return null;
    const active = activeDispatchAttempt(run.nodeStates?.[nodeId]);
    if (active?.phase !== 'work' || active.attempt !== attempt) return null;
    const dispatch = await getDispatch(ctx.db, companyId, runId, nodeId, attempt, 'work');
    if (!dispatch || dispatch.state !== 'woken' || dispatch.agent_id !== actor.id || dispatch.agent_run_id !== actor.executionId || !dispatch.issue_id) return null;
    const native = await readNativeRun(ctx.db, { companyId, agentId:actor.id, runId:actor.executionId, issueId:dispatch.issue_id });
    if (!native || native.status !== 'running' || native.finished_at != null) return null;
    const issue = await ctx.issues.get(dispatch.issue_id,companyId);
    if (!issue || issue.assigneeAgentId !== actor.id) return null;
    const checkout = await ctx.issues.assertCheckoutOwner({issueId:dispatch.issue_id,companyId,actorAgentId:actor.id,actorRunId:actor.executionId});
    if ((checkout?.assigneeAgentId != null && checkout.assigneeAgentId !== actor.id) || (checkout?.checkoutRunId != null && checkout.checkoutRunId !== actor.executionId)) return null;
    const config = await getGraphConfig(ctx.db,companyId);
    const lead = config.roleBindings?.['adlc:lead-engineer'] ?? config.roleBindings?.['lead-engineer'];
    if (lead !== actor.id) return null;
    return { run, config };
  }
  return Object.freeze({
    async authorize(_ctx, scope) { return Boolean(await load(scope)); },
    async inspect(scope) {
      const source = await load(scope);
      if (!source) return { authorized:false, reason:'caller_unverified' };
      const {run,config} = source;
      const planNode = run.nodeStates?.['plan-tickets'];
      const plan = planNode?.attempts?.at(-1)?.output?.adlcProductMethods?.scheduling_plan;
      const gate = run.nodeStates?.['schedule-gate'];
      const owner = await readOwner(ctx.db,scope.companyId,scope.deliveryKey);
      const seats = [];
      for (const [role,id] of Object.entries(config.roleBindings ?? {})) {
        const agent = await ctx.agents?.get?.(id,scope.companyId);
        seats.push({role,agentId:id,status:agent?.status ?? 'unverified'});
      }
      return { authorized:true, graph:{id:run.graph.id,version:run.graph.version}, projectId:scope.projectId,
        planPresent:!!plan, planGate:gate?.status === 'completed' ? gate.outcome : 'unverified',
        ownerState:owner?.state?.activeOwner?.state ?? 'unverified', frozen:owner?.freeze != null,
        seats, admissionAvailable:false, reason:'legacy_exclusion_unverified' };
    },
    // The SDK has no capability to exclude native or external legacy wakes.
    async verifyLegacyExclusion() { return false; },
    // Completion, pre-review, impact, and per-unit seat proofs are not yet
    // represented by a durable native reconciliation source in this host.
    async readFacts() { return null; },
  });
}
