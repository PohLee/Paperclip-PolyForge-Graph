import { schedulingTable } from './scheduling-store.mjs';

// Only the native, whitelisted heartbeat table may establish execution scope.
export async function readNativeRun(db, { companyId, agentId, runId, issueId }) {
  if (![companyId, agentId, runId, issueId].every(Boolean)) return null;
  const rows = await db.query(`SELECT id,status,finished_at FROM public.heartbeat_runs
    WHERE company_id=$1 AND agent_id=$2 AND id=$3 AND scope_kind='issue' AND issue_id=$4 LIMIT 1`,
  [companyId, agentId, runId, issueId]);
  return rows[0] ?? null;
}

export async function readExecutionBinding(db, { companyId, runId, nodeId, attempt, unitId, entryId }) {
  const entries = schedulingTable(db, 'graph_capacity_entry');
  const units = schedulingTable(db, 'graph_unit_dispatch');
  const leads = schedulingTable(db, 'graph_dispatch');
  const rows = await db.query(`SELECT e.entry_id,e.state,e.fence,e.role_class,e.execution_id,e.transition_proof,
    d.agent_id,d.agent_run_id,d.issue_id,l.agent_id AS lead_agent_id,l.agent_run_id AS lead_run_id
    FROM ${entries} e JOIN ${units} d ON d.company_id=e.company_id
      AND d.graph_run_id=$2 AND d.node_id=$3 AND d.attempt=$4 AND d.unit_id=$5
    JOIN ${leads} l ON l.company_id=d.company_id AND l.graph_run_id=d.graph_run_id
      AND l.node_id=d.node_id AND l.attempt=d.attempt AND l.phase='work'
    WHERE e.company_id=$1 AND e.entry_id=$6 AND e.request->>'runId'=$2
      AND e.request->>'nodeId'=$3 AND e.request->>'attempt'=$4::text AND e.request->>'unitId'=$5`,
  [companyId, runId, nodeId, attempt, unitId, entryId]);
  return rows.length === 1 ? rows[0] : null;
}

export async function recordExecutionEvent(ctx, event) {
  const executionId = event.payload?.runId ?? event.entityId;
  if (!event.companyId || !executionId || !['agent.run.started','agent.run.finished','agent.run.failed','agent.run.cancelled'].includes(event.eventType)) return;
  const units = schedulingTable(ctx.db, 'graph_unit_dispatch');
  const entries = schedulingTable(ctx.db, 'graph_capacity_entry');
  const rows = await ctx.db.query(`SELECT e.entry_id,d.graph_run_id,d.node_id,d.attempt,d.unit_id FROM ${units} d
    JOIN ${entries} e ON e.company_id=d.company_id AND e.execution_id=d.agent_run_id::text
      AND e.request->>'runId'=d.graph_run_id AND e.request->>'nodeId'=d.node_id
      AND e.request->>'attempt'=d.attempt::text AND e.request->>'unitId'=d.unit_id
    WHERE d.company_id=$1 AND d.agent_run_id=$2`, [event.companyId, executionId]);
  for (const row of rows) {
    const key = { companyId:event.companyId, runId:row.graph_run_id, nodeId:row.node_id,
      attempt:Number(row.attempt), unitId:row.unit_id, entryId:row.entry_id };
    const binding = await readExecutionBinding(ctx.db, key);
    if (!binding || binding.execution_id !== executionId || binding.agent_run_id !== executionId || binding.agent_id === binding.lead_agent_id) continue;
    const native = await readNativeRun(ctx.db, { companyId:key.companyId, agentId:binding.agent_id, runId:executionId, issueId:binding.issue_id });
    const start = event.eventType === 'agent.run.started';
    if (!native || (start ? native.status !== 'running' : !['succeeded','failed','cancelled','timed_out'].includes(native.status))) continue;
    if (start) {
      try {
        const issue = await ctx.issues.get(binding.issue_id, key.companyId);
        if (issue?.assigneeAgentId !== binding.agent_id) continue;
        const checkout = await ctx.issues.assertCheckoutOwner({issueId:binding.issue_id,companyId:key.companyId,actorAgentId:binding.agent_id,actorRunId:executionId});
        if ((checkout?.assigneeAgentId != null && checkout.assigneeAgentId !== binding.agent_id) ||
            (checkout?.checkoutRunId != null && checkout.checkoutRunId !== executionId)) continue;
      } catch (error) {
        if (['40001', '40P01'].includes(error?.code)) throw error;
        ctx.logger?.warn?.('Execution checkout observation not recorded', {
          companyId:key.companyId, entryId:key.entryId, reason:'checkout_unverified',
        });
        continue;
      }
    }
    const actual = { harness: typeof event.payload?.adapterType === 'string' ? event.payload.adapterType : 'unverified',
      model: typeof event.payload?.model === 'string' ? event.payload.model : 'unverified' };
    await ctx.db.execute(`INSERT INTO ${schedulingTable(ctx.db, 'graph_execution_observation')}
      (company_id,entry_id,execution_id,graph_run_id,node_id,attempt,unit_id,agent_id,issue_id,fence,kind,event_type,actual)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb) ON CONFLICT DO NOTHING`,
    [key.companyId,key.entryId,executionId,key.runId,key.nodeId,key.attempt,key.unitId,binding.agent_id,binding.issue_id,
      binding.fence,start?'start':'finish',event.eventType,JSON.stringify(actual)]);
  }
}
