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
  return { verified: true, entryId, executionId };
}
