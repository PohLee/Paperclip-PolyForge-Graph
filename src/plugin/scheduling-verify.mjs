import { schedulingTable } from './scheduling-store.mjs';

// The caller supplies the lead identity and review check from trusted host state,
// never from the submitted receipt. Rejections are returned only after the host
// has durably recorded both the audit entry and the quarantined result.
export async function verifyUnitExecution({ db, companyId, runId, nodeId, attempt, unitId,
  entryId, executionId, agentId, leadAgentId, fence, result,
  checkReviewIndependence, quarantine }) {
  if (typeof quarantine !== 'function') throw new TypeError('Durable quarantine is required');
  const reject = async reason => {
    await quarantine({ companyId, runId, nodeId, attempt, unitId, entryId, executionId,
      agentId, result, code: 'unmanaged_execution', reason });
    return { verified: false, code: 'unmanaged_execution', reason };
  };
  if (![companyId, runId, nodeId, unitId, entryId, executionId, agentId, leadAgentId].every(x => typeof x === 'string' && x.length) ||
      !Number.isSafeInteger(attempt) || attempt < 1 || !Number.isSafeInteger(fence) || fence < 0) return reject('identity_missing');
  if (agentId === leadAgentId) return reject('lead_execution');
  const entries = schedulingTable(db, 'graph_capacity_entry');
  const dispatches = schedulingTable(db, 'graph_unit_dispatch');
  const rows = await db.query(`SELECT e.state,e.fence,e.role_class,e.execution_id,d.agent_id,d.agent_run_id
    FROM ${entries} e JOIN ${dispatches} d ON d.company_id=e.company_id
      AND d.graph_run_id=$3 AND d.node_id=$4 AND d.attempt=$5 AND d.unit_id=$6
    WHERE e.company_id=$1 AND e.entry_id=$2
      AND e.request->>'runId'=$3 AND e.request->>'nodeId'=$4
      AND e.request->>'attempt'=$5::text AND e.request->>'unitId'=$6`,
  [companyId, entryId, runId, nodeId, attempt, unitId]);
  const row = rows[0];
  if (!row || rows.length !== 1) return reject('reservation_missing');
  if (!['started', 'exit_confirmed'].includes(row.state)) return reject('reservation_not_started');
  if (Number(row.fence) !== fence) return reject('fenced');
  if (row.execution_id !== executionId || row.agent_run_id !== executionId || row.agent_id !== agentId) return reject('identity_mismatch');
  if (row.role_class === 'review') {
    if (typeof checkReviewIndependence !== 'function' || await checkReviewIndependence({ companyId, runId, nodeId, attempt, unitId, entryId, verifiedExecution: { agentId, executionId } }) !== true) return reject('review_not_independent');
  }
  return reject('durable_execution_proof_unavailable');
}

// The factory is host-created; forRun captures the registry's authenticated actor and pinned run.
export function createUnitExecutionVerifier({ ctx, engineFor }) {
  if (!ctx?.db || typeof engineFor !== 'function') throw new TypeError('Host context and engine registry are required');
  return {
    forRun({ companyId, run, actor }) {
      return async request => {
        const { randomUUID } = await import('node:crypto');
        const { readExecutionBinding, readNativeRun } = await import('./execution-facts.mjs');
        const claim = request && typeof request === 'object' ? request : {};
        const key = { companyId, runId:run?.id, nodeId:claim.nodeId, attempt:claim.attempt,
          unitId:claim.unitId, entryId:claim.entryId };
        const reject = async reason => {
          if (!companyId) throw new Error('Authenticated company scope required for quarantine');
          await ctx.db.execute(`INSERT INTO ${schedulingTable(ctx.db, 'graph_sched_quarantine')}
            (company_id,quarantine_id,reason,record) VALUES ($1,$2,$3,$4::jsonb)`,
          [companyId,randomUUID(),reason,JSON.stringify({ ...key, actor, claim })]);
          return { verified:false, code:'unmanaged_execution', reason };
        };
        if (!run?.id || actor?.kind !== 'agent' || !actor.id || !actor.executionId ||
            ![key.nodeId,key.unitId,key.entryId].every(x => typeof x === 'string' && x.length) ||
            !Number.isSafeInteger(key.attempt) || key.attempt < 1 ||
            (claim.runId != null && claim.runId !== run.id) || (claim.companyId != null && claim.companyId !== companyId)) return reject('identity_missing');
        const binding = await readExecutionBinding(ctx.db, key);
        if (!binding) return reject('reservation_missing');
        if (actor.id !== binding.lead_agent_id || actor.executionId !== binding.lead_run_id) return reject('caller_mismatch');
        if (!binding.agent_id || !binding.issue_id || !binding.execution_id || binding.agent_id === binding.lead_agent_id) return reject('lead_execution');
        if (!['started','exit_confirmed'].includes(binding.state)) return reject('reservation_not_started');
        if (binding.agent_run_id !== binding.execution_id ||
            (claim.agentId != null && claim.agentId !== binding.agent_id) ||
            (claim.executionId != null && claim.executionId !== binding.execution_id)) return reject('identity_mismatch');
        const native = await readNativeRun(ctx.db, { companyId, agentId:binding.agent_id, runId:binding.execution_id, issueId:binding.issue_id });
        if (!native || !['running','succeeded','failed','cancelled','timed_out'].includes(native.status)) return reject('native_run_missing_or_invalid');
        const currentFence = Number(binding.fence);
        if (!Number.isSafeInteger(currentFence) || currentFence < 0) return reject('fenced');
        let terminalFence = currentFence;
        if (binding.state === 'exit_confirmed') {
          let saved;
          try { saved = typeof binding.transition_proof === 'string' ? JSON.parse(binding.transition_proof) : binding.transition_proof; }
          catch { return reject('terminal_transition_proof_missing'); }
          const prior = saved?.context;
          if (!saved?.proof || prior?.companyId !== companyId || prior.entryId !== key.entryId ||
              prior.toState !== 'exit_confirmed' || !['started','cancel_requested','unknown'].includes(prior.fromState) ||
              !Number.isSafeInteger(prior.fence) || prior.fence < 0 || prior.fence + 1 !== currentFence)
            return reject('terminal_transition_proof_missing');
          terminalFence = prior.fence;
        }
        if (native.status === 'running') {
          if (binding.state !== 'started') return reject('terminal_native_run_required');
          try {
            const issue = await ctx.issues.get(binding.issue_id,companyId);
            if (issue?.assigneeAgentId !== binding.agent_id) throw new Error('Issue assignment mismatch');
            const checkout = await ctx.issues.assertCheckoutOwner({issueId:binding.issue_id,companyId,actorAgentId:binding.agent_id,actorRunId:binding.execution_id});
            if ((checkout?.assigneeAgentId != null && checkout.assigneeAgentId !== binding.agent_id) ||
                (checkout?.checkoutRunId != null && checkout.checkoutRunId !== binding.execution_id)) throw new Error('Checkout mismatch');
          } catch { return reject('checkout_mismatch'); }
        } else if (binding.state !== 'exit_confirmed') return reject('terminal_transition_proof_missing');
        const observations = await ctx.db.query(`SELECT kind,fence FROM ${schedulingTable(ctx.db, 'graph_execution_observation')}
          WHERE company_id=$1 AND entry_id=$2 AND execution_id=$3 AND graph_run_id=$4 AND node_id=$5
            AND attempt=$6 AND unit_id=$7 AND agent_id=$8 AND issue_id=$9`,
        [companyId,key.entryId,binding.execution_id,key.runId,key.nodeId,key.attempt,key.unitId,binding.agent_id,binding.issue_id]);
        const starts = observations.filter(item => item.kind === 'start' && Number.isSafeInteger(Number(item.fence)) && Number(item.fence) >= 0 && Number(item.fence) <= terminalFence);
        if (!starts.length) return reject('durable_start_missing');
        // The native completion callback can arrive after the proof-backed
        // terminal transition increments the fence. It must still belong to
        // this exact execution and cannot come from a future reservation fence.
        if (native.status !== 'running' && !observations.some(item => item.kind === 'finish' && Number.isSafeInteger(Number(item.fence)) && Number(item.fence) <= currentFence && starts.some(start => Number(start.fence) <= Number(item.fence)))) return reject('durable_start_or_finish_missing');
        // A heartbeat run is not proof of a fresh isolated model session.
        if (binding.role_class === 'review') return reject('review_session_isolation_unproven');
        if (native.status === 'running') return { verified:false, phase:'in_flight', startVerified:true, entryId:key.entryId, executionId:binding.execution_id };
        return { verified:true, phase:'completed', entryId:key.entryId, executionId:binding.execution_id };
      };
    },
  };
}
