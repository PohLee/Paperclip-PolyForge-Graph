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

// Global jobs may inspect plugin storage. Only a verified company invocation records a heartbeat.
export async function reportMissingRecovery(db, warn) {
  const state = table(db.namespace, 'graph_state');
  const missing = `section='' AND (last_recovery_check IS NULL OR last_recovery_check < now()-interval '5 minutes')
    AND (recovery_warned_at IS NULL OR recovery_warned_at < now()-interval '1 hour')`;
  const rows = await db.query(`SELECT company_id FROM ${state} root WHERE ${missing}
    AND (jsonb_array_length(COALESCE(document#>'{control,enabledPacks}','[]'::jsonb))>0
      OR EXISTS (SELECT 1 FROM ${state} run WHERE run.company_id=root.company_id AND run.section='runs'
        AND run.document->>'status' IN ('running','paused')))
    ORDER BY recovery_warned_at NULLS FIRST,company_id LIMIT 16`);
  for (const { company_id: companyId } of rows) {
    const claim = await db.execute(`UPDATE ${state} SET recovery_warned_at=now() WHERE company_id=$1 AND ${missing}`, [companyId]);
    if (claim.rowCount) warn('No recent Graph recovery heartbeat. Provision the enabled Pack and check its native timer.', { companyId });
  }
}

export async function recoverCompany({ db, companyId, dispatchRun, reconcileProducts, reconcileShadows, warn,
  now = Date.now, budgetMs = 20_000 }) {
  const deadline = now() + budgetMs;
  const state = table(db.namespace, 'graph_state');
  await db.execute(`UPDATE ${state} SET last_recovery_check=now(),recovery_warned_at=NULL
    WHERE company_id=$1 AND section=''`, [companyId]);
  async function recoverRuns() {
    async function candidates(status) {
      return db.query(`SELECT entry FROM ${state} WHERE company_id=$1 AND section='runs' AND document->>'status'=$2
        AND ($2='running' OR document->>'pendingHuman' IS NOT NULL OR document->>'takeover' IS NOT NULL
          OR document->'conflicts' @> '[{"status":"waiting_human"}]'::jsonb)
        AND (last_recovery_check IS NULL OR last_recovery_check < now()-interval '20 seconds')
        ORDER BY last_recovery_check NULLS FIRST,entry LIMIT 4`, [companyId, status]);
    }
    const [running, paused] = await Promise.all([candidates('running'), candidates('paused')]);
    // Reserve opportunities for each class even when many human approvals are outstanding.
    const rows = Array.from({ length: 4 }, (_, i) => [running[i], paused[i]]).flat().filter(Boolean).slice(0, 4);
    await Promise.all(rows.map(async ({ entry }) => {
      if (now() >= deadline) return;
      try {
        const claimed = await db.execute(`UPDATE ${state} SET last_recovery_check=now()
          WHERE company_id=$1 AND section='runs' AND entry=$2
          AND (last_recovery_check IS NULL OR last_recovery_check < now()-interval '20 seconds')`, [companyId, entry]);
        if (claimed.rowCount) {
          await dispatchRun(entry);
        }
      } catch (error) { warn('run', error, entry); }
    }));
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
