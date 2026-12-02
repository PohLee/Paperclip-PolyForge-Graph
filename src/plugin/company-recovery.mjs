import { table } from './store.mjs';

export const recoveryAgentKey = 'company:graph-recovery';

export async function provisionRecovery(host, companyId) {
  if (!host.manifest.agents?.some(agent => agent.agentKey === recoveryAgentKey)) return null;
  return host.agents.managed.reconcile(recoveryAgentKey, companyId);
}

// A native timer supplies a fresh, company-scoped event even after a worker restart.
export async function isRecoveryHeartbeat(host, event) {
  if (!event.companyId || event.entityType !== 'heartbeat_run' || event.payload?.invocationSource !== 'timer'
      || !event.payload.agentId || event.actorId !== event.payload.agentId) return false;
  const binding = await host.agents.managed.get(recoveryAgentKey, event.companyId);
  return binding?.agentId === event.payload.agentId;
}

export async function recoverCompany({ db, companyId, dispatchRun, reconcileProducts, reconcileShadows, warn,
  now = Date.now, budgetMs = 20_000 }) {
  const deadline = now() + budgetMs;
  const state = table(db.namespace, 'graph_state');
  async function recoverRuns() {
    const rows = await db.query(`SELECT entry FROM ${state} WHERE company_id=$1 AND section='runs'
      AND document->>'status' IN ('running','paused')
      AND (document->>'status'='running' OR document->>'pendingHuman' IS NOT NULL OR document->>'takeover' IS NOT NULL
        OR document->'conflicts' @> '[{"status":"waiting_human"}]'::jsonb)
      AND (last_recovery_check IS NULL OR last_recovery_check < now()-interval '20 seconds')
      ORDER BY last_recovery_check NULLS FIRST,entry LIMIT 4`, [companyId]);
    for (const {entry} of rows) {
      if (now() >= deadline) break;
      const claimed = await db.execute(`UPDATE ${state} SET last_recovery_check=now()
        WHERE company_id=$1 AND section='runs' AND entry=$2
        AND (last_recovery_check IS NULL OR last_recovery_check < now()-interval '20 seconds')`, [companyId, entry]);
      if (claimed.rowCount) {
        try { await dispatchRun(entry); } catch (error) { warn('run', error, entry); }
      }
    }
  }
  async function recoverProducts() {
    const pending = await db.query(`SELECT 1 FROM ${state} p WHERE p.company_id=$1 AND p.section='decisions'
      AND p.document->>'type'='product' AND p.document->>'status'='proposed'
      AND NOT EXISTS (SELECT 1 FROM ${state} r WHERE r.company_id=$1 AND r.section='decisions'
        AND r.document->>'type'='product' AND r.document->>'proposalId'=p.document->>'id'
        AND r.document->>'status' IN ('approved','rejected','invalidated')) LIMIT 1`, [companyId]);
    if (pending.length) await reconcileProducts();
  }
  // Independent native receipts let a slow or failed run coexist with pending approvals.
  await Promise.all([['run', recoverRuns], ['shadow', reconcileShadows], ['product', recoverProducts]]
    .map(async ([kind, recover]) => {
      try { await recover(); } catch (error) { warn(kind, error); }
    }));
}
