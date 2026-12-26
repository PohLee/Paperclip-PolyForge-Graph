import { assembleState, changedStateParts } from './state-parts.mjs';
import { canonical } from '../core/canonical.mjs';
import { RevisionConflict, normalizeDeliveryLimits } from '../core/index.mjs';
import { createHash, randomUUID } from 'node:crypto';


const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex');

export function table(namespace, name) {
  if (!/^plugin_[a-z0-9_]+$/.test(namespace)) throw new Error('Invalid host database namespace');
  return `${namespace}.${name}`;
}

function field(row, snake, camel) { return row?.[snake] ?? row?.[camel]; }

function dispatchRow(row) {
  if (!row) return null;
  return {
    issue_id: field(row, 'issue_id', 'issueId'),
    agent_id: field(row, 'agent_id', 'agentId'),
    agent_run_id: field(row, 'agent_run_id', 'agentRunId'),
    node_id: field(row, 'node_id', 'nodeId'),
    attempt: row.attempt,
    phase: row.phase,
    state: row.state,
    checkout_verified_at: field(row, 'checkout_verified_at', 'checkoutVerifiedAt'),
    updated_at: field(row, 'updated_at', 'updatedAt'),
  };
}

function dispatchRequestRow(row) {
  if (!row) return null;
  const roles = field(row, 'actor_roles', 'actorRoles');
  return {
    id: row.id, at: field(row, 'created_at', 'createdAt'),
    type: 'paperclip_dispatch_recovery', status: 'approved', outcome: 'requested',
    actor: { id: field(row, 'actor_user_id', 'actorUserId'), kind: 'human',
      roles: typeof roles === 'string' ? JSON.parse(roles) : roles, executionId: null },
    reason: row.reason, feature: row.feature ?? null,
    runId: field(row, 'graph_run_id', 'graphRunId'), issueId: field(row, 'issue_id', 'issueId'), nodeId: null,
    packId: field(row, 'pack_id', 'packId'), packVersion: field(row, 'pack_version', 'packVersion'),
    graphId: field(row, 'graph_id', 'graphId'), graphVersion: field(row, 'graph_version', 'graphVersion'),
  };
}

export async function appendDispatchRequest(db, request) {
  const { companyId, runId, issueId, actor, reason, feature, packId, packVersion, graphId, graphVersion, idempotencyKey } = request;
  if (!companyId || !runId || !issueId || !reason || actor?.kind !== 'human' ||
      !actor.id || !actor.roles?.includes('human-owner') || !packId || !packVersion || !graphId || !graphVersion) {
    throw new Error('A company-scoped, authorized dispatch request is required');
  }
  const key = idempotencyKey ? `dispatch-recovery:${runId}:${idempotencyKey}` : null;
  const identity = { id: actor.id, kind: 'human', roles: [...actor.roles], executionId: null };
  const requestFingerprint = digest({ companyId, runId, issueId, actor: identity, reason, feature: feature ?? null,
    packId, packVersion, graphId, graphVersion });
  if (key) {
    const legacyRows = await db.query(
      `SELECT document AS saved FROM ${table(db.namespace, 'graph_state')} WHERE company_id=$1 AND section='idempotency' AND entry=$2`,
      [companyId, `decision:${key}`],
    );
    const saved = legacyRows[0]?.saved;
    if (saved) {
      const old = typeof saved === 'string' ? JSON.parse(saved) : saved;
      const expected = { type: 'paperclip_dispatch_recovery', status: 'approved', outcome: 'requested', reason,
        actor: identity, question: null, options: [], evidence: [], artifacts: [], knownRisks: [], unresolved: [],
        supersedes: null, runId, nodeId: null, projectId: null, taskId: null, issueId, affectedRefs: [] };
      if (canonical(JSON.parse(old.fingerprint)) !== canonical(expected)) {
        throw new Error('Idempotency key reused with different request or actor');
      }
      return old.result;
    }
  }
  const id = randomUUID();
  const inserted = await db.execute(
    `INSERT INTO ${table(db.namespace, 'graph_dispatch_requests')}
     (id,company_id,graph_run_id,issue_id,actor_user_id,actor_roles,reason,feature,
       pack_id,pack_version,graph_id,graph_version,idempotency_key,request_fingerprint)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (company_id,idempotency_key) DO NOTHING`,
    [id, companyId, runId, issueId, actor.id, JSON.stringify(identity.roles), reason, feature ?? null,
      packId, packVersion, graphId, graphVersion, key, requestFingerprint],
  );
  const rows = await db.query(
    `SELECT * FROM ${table(db.namespace, 'graph_dispatch_requests')}
     WHERE company_id=$1 AND ${inserted.rowCount === 1 ? 'id=$2' : 'idempotency_key=$2'}`,
    [companyId, inserted.rowCount === 1 ? id : key],
  );
  const row = rows[0];
  if (!row || field(row, 'request_fingerprint', 'requestFingerprint') !== requestFingerprint) {
    throw new Error('Idempotency key reused with different request or actor');
  }
  return dispatchRequestRow(row);
}

export async function listDispatchRequests(db, companyId, runId = null) {
  const rows = await db.query(
    `SELECT * FROM ${table(db.namespace, 'graph_dispatch_requests')}
     WHERE company_id=$1${runId ? ' AND graph_run_id=$2' : ''} ORDER BY created_at DESC`,
    runId ? [companyId, runId] : [companyId],
  );
  return rows.map(dispatchRequestRow);
}

export class PaperclipStore {
  constructor(db, companyId) { this.db = db; this.companyId = companyId; }

  async read() {
    const name = table(this.db.namespace, 'graph_state');
    let state = this.snapshot;
    // Page large histories over the host RPC. If a writer overtakes a page,
    // its newer revision is included in the next pass before publishing the snapshot.
    for (;;) {
      const since = state?.revision ?? -1;
      let afterSection = null, afterEntry = null, through = null;
      const rows = [];
      do {
        const page = await this.db.query(`WITH candidates AS MATERIALIZED (
          SELECT revision, document, section, entry FROM ${name} WHERE company_id=$1 AND revision>$2
            AND ($3::text IS NULL OR (section,entry)>($3,$4)) AND ($5::bigint IS NULL OR revision<=$5)
          ORDER BY section,entry LIMIT 33
        ), sized AS (SELECT *, row_number() OVER w AS n, count(*) OVER () AS total,
          sum(octet_length(document::text)) OVER (ORDER BY section,entry ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS preceding_bytes
          FROM candidates WINDOW w AS (ORDER BY section,entry))
        SELECT revision,document,section,entry,n<total AS more FROM sized
        WHERE n<=32 AND COALESCE(preceding_bytes,0)<1048576 ORDER BY section,entry`,
        [this.companyId, since, afterSection, afterEntry, through]);
        if (!page.length) break;
        through ??= Number(page[0].revision);
        rows.push(...page);
        if (!page.at(-1).more) break;
        afterSection = page.at(-1).section;
        afterEntry = page.at(-1).entry;
      } while (true);
      if (rows.length) state = assembleState(rows, state);
      if (afterSection === null) break;
    }
    if (state && (!this.snapshot || this.snapshot.revision < state.revision)) this.snapshot = state;
    return state ? structuredClone(state) : null;
  }

  async readRunState(runId) {
    const name = table(this.db.namespace, 'graph_state');
    // One MVCC snapshot includes the leaf, all parents and the delivery clocks.
    // Only unmigrated child clocks need the historical ancestor pause events.
    const rows = await this.db.query(`WITH RECURSIVE lineage(entry,document) AS (
      SELECT entry,document FROM ${name} WHERE company_id=$1 AND section='runs' AND entry=$2
      UNION
      SELECT p.entry,p.document FROM ${name} p JOIN lineage c
        ON p.entry=c.document#>>'{parentWorkflow,runId}' WHERE p.company_id=$1 AND p.section='runs'
    ) SELECT revision,document,section,entry FROM ${name}
      WHERE company_id=$1 AND (section='' OR (section='runs' AND entry IN (SELECT entry FROM lineage))
        OR (section='deliveries' AND entry IN (SELECT document->>'deliveryKey' FROM lineage))
        OR (((section='audit' AND document->>'runId' IN (SELECT entry FROM lineage))
            OR (section='control.audit' AND document#>>'{newRef,runId}' IN (SELECT entry FROM lineage)))
          AND EXISTS (SELECT 1 FROM lineage WHERE document#>>'{parentWorkflow,runId}' IS NOT NULL
            AND document#>>'{deliveryClock,ancestorHoldsAccounted}' IS DISTINCT FROM 'true')))`, [this.companyId, runId]);
    const state = assembleState(rows);
    if (state) state.audit = Object.values(state.audit);
    if (state?.control?.audit) state.control.audit = Object.values(state.control.audit);
    return state;
  }

  async readDeliveryRuns(deliveryKey) {
    const rows = await this.db.query(`SELECT revision,document,section,entry FROM ${table(this.db.namespace, 'graph_state')}
      WHERE company_id=$1 AND (section='' OR (section='runs' AND document->>'deliveryKey'=$2
        AND document->>'status' IN ('running','paused')))`, [this.companyId, deliveryKey]);
    return assembleState(rows);
  }

  async readControlMetadata() {
    const rows = await this.db.query(`SELECT document->'control' AS control FROM ${table(this.db.namespace, 'graph_state')}
      WHERE company_id=$1 AND section=''`, [this.companyId]);
    return rows[0]?.control;
  }

  async write(state, expectedRevision) {
    if (state.revision !== expectedRevision + 1) throw new Error('Graph state revision must advance by one');
    const name = table(this.db.namespace, 'graph_state');
    if (expectedRevision === 0) {
      await this.db.execute(`INSERT INTO ${name} (company_id,revision,document)
        VALUES ($1,0,'{"revision":0}'::jsonb) ON CONFLICT DO NOTHING`, [this.companyId]);
    }
    if (expectedRevision && this.snapshot?.revision !== expectedRevision) await this.read();
    const prior = this.snapshot;
    if (prior && prior.revision !== expectedRevision) throw new RevisionConflict();
    const changes = changedStateParts(prior, state);
    const result = await this.db.execute(`INSERT INTO ${name} (company_id,revision,section,entry,document)
      SELECT $1,$2,part.section,part.entry,COALESCE(part.document,'null'::jsonb) FROM
        (SELECT company_id FROM ${name} WHERE company_id=$1 AND section='' AND revision=$4 FOR UPDATE) locked
        CROSS JOIN jsonb_to_recordset($3::jsonb) AS part(section text,entry text,document jsonb)
      ON CONFLICT (company_id,section,entry) DO UPDATE SET
        revision=EXCLUDED.revision,document=EXCLUDED.document,updated_at=now()`,
      [this.companyId, state.revision, JSON.stringify(changes), expectedRevision]);
    if (!result.rowCount) throw new RevisionConflict();
    if (!this.snapshot || this.snapshot.revision < state.revision) this.snapshot = structuredClone(state);
  }
}

export async function companiesWithTemporaryWork(db) {
  const rows = await db.query(`SELECT DISTINCT company_id FROM ${table(db.namespace, 'graph_temporary_agent_launch')}
    WHERE status<>'closed' ORDER BY company_id`);
  return rows.map(row => field(row, 'company_id', 'companyId'));
}

export async function listShadowAgentMetadata(db, companyId, boundIds) {
  if (!boundIds.length) return [];
  const rows = await db.query(`SELECT jsonb_build_object(
    'adapterType', adapter_type, 'status', status,
    'adapterConfig', jsonb_build_object('timeoutSec', adapter_config->'timeoutSec'),
    'runtimeConfig', jsonb_build_object('heartbeat',
      jsonb_build_object('maxConcurrentRuns', runtime_config#>'{heartbeat,maxConcurrentRuns}')),
    'budgetMonthlyCents', budget_monthly_cents, 'spentMonthlyCents', spent_monthly_cents
  ) AS agent FROM public.agents
  WHERE company_id=$1 AND id::text IN (SELECT jsonb_array_elements_text($2::jsonb))`,
  [companyId, JSON.stringify(boundIds)]);
  return rows.map(row => row.agent);
}

export async function listGraphCompanies(db) {
  const rows = await db.query(`SELECT company_id FROM ${table(db.namespace, 'graph_state')} WHERE section=''`);
  return rows.map((row) => field(row, 'company_id', 'companyId')).filter((id) => typeof id === 'string' && id);
}

export async function getGraphConfig(db, companyId) {
  const rows = await db.query(
    `SELECT role_bindings, user_roles, default_mode, delivery_limits, revision FROM ${table(db.namespace, 'graph_config')} WHERE company_id = $1`,
    [companyId],
  );
  const row = rows[0];
  const storedLimits = row && field(row, 'delivery_limits', 'deliveryLimits');
  const deliveryLimitOverrides = (typeof storedLimits === 'string' ? JSON.parse(storedLimits) : storedLimits) ?? {};
  return row ? {
    roleBindings: typeof field(row, 'role_bindings', 'roleBindings') === 'string' ? JSON.parse(field(row, 'role_bindings', 'roleBindings')) : field(row, 'role_bindings', 'roleBindings'),
    userRoles: typeof field(row, 'user_roles', 'userRoles') === 'string' ? JSON.parse(field(row, 'user_roles', 'userRoles')) : field(row, 'user_roles', 'userRoles'),
    defaultMode: field(row, 'default_mode', 'defaultMode') ?? 'manual',
    revision: Number(row.revision ?? 0),
    deliveryLimits: normalizeDeliveryLimits(deliveryLimitOverrides), deliveryLimitOverrides,
  } : { roleBindings: {}, userRoles: {}, defaultMode: 'manual', deliveryLimits: normalizeDeliveryLimits(), deliveryLimitOverrides, revision: 0 };
}

export async function setGraphConfig(db, companyId, config) {
  const revision = config.revision ?? (await getGraphConfig(db, companyId)).revision;
  if (!await compareAndSetGraphConfig(db, companyId, revision, config)) {
    throw new Error('Graph configuration changed during update; retry the request');
  }
}

export async function getChannelConfig(db, companyId) {
  const rows = await db.query(`SELECT settings FROM ${table(db.namespace, 'graph_channel_config')} WHERE company_id=$1`, [companyId]);
  const value = rows[0]?.settings;
  return typeof value === 'string' ? JSON.parse(value) : value ?? {};
}

export async function getEvidenceProviders(db, companyId) {
  const rows = await db.query(`SELECT providers FROM ${table(db.namespace, 'graph_evidence_config')} WHERE company_id=$1`, [companyId]);
  const value = rows[0]?.providers;
  return typeof value === 'string' ? JSON.parse(value) : value ?? [];
}

export async function setEvidenceProviders(db, companyId, providers) {
  await db.execute(`INSERT INTO ${table(db.namespace, 'graph_evidence_config')} (company_id,providers)
    VALUES ($1,$2::jsonb) ON CONFLICT (company_id) DO UPDATE SET providers=EXCLUDED.providers,updated_at=now()`,
  [companyId, JSON.stringify(providers)]);
}

export async function setChannelConfig(db, companyId, settings) {
  await db.execute(`INSERT INTO ${table(db.namespace, 'graph_channel_config')} (company_id,settings)
    VALUES ($1,$2::jsonb) ON CONFLICT (company_id) DO UPDATE SET settings=EXCLUDED.settings,updated_at=now()`,
  [companyId, JSON.stringify(settings)]);
}

export async function listChannelConfigs(db) {
  const rows = await db.query(`SELECT company_id,settings FROM ${table(db.namespace, 'graph_channel_config')}`);
  return rows.map((row) => ({ companyId: field(row, 'company_id', 'companyId'),
    settings: typeof row.settings === 'string' ? JSON.parse(row.settings) : row.settings }));
}

export async function claimNotificationDelivery(db, companyId, notificationId, channel) {
  const result = await db.execute(`INSERT INTO ${table(db.namespace, 'graph_notification_delivery')}
    (company_id,notification_id,channel,status) VALUES ($1,$2,$3,'claimed') ON CONFLICT DO NOTHING`,
  [companyId, notificationId, channel]);
  if (result.rowCount === 1) return true;
  // Recover rows created by older versions that recorded a known-unsent
  // notification as unconfigured. Conditional update makes only one retry win.
  const reclaimed = await db.execute(`UPDATE ${table(db.namespace, 'graph_notification_delivery')}
    SET status='claimed',receipt=NULL,reason=NULL,updated_at=now()
    WHERE company_id=$1 AND notification_id=$2 AND channel=$3 AND status='unconfigured'`,
  [companyId, notificationId, channel]);
  return reclaimed.rowCount === 1;
}

export async function finishNotificationDelivery(db, companyId, notificationId, channel, result) {
  await db.execute(`UPDATE ${table(db.namespace, 'graph_notification_delivery')}
    SET status=$4,receipt=$5::jsonb,reason=$6,updated_at=now()
    WHERE company_id=$1 AND notification_id=$2 AND channel=$3 AND status='claimed'`,
  [companyId, notificationId, channel, result.status, JSON.stringify(result.receipt ?? null), result.reason ?? null]);
}

export async function listNotificationDeliveries(db, companyId) {
  const rows = await db.query(`SELECT notification_id,channel,status,receipt,reason,updated_at
    FROM ${table(db.namespace, 'graph_notification_delivery')} WHERE company_id=$1 ORDER BY updated_at DESC`, [companyId]);
  return rows.map((row) => ({ notificationId: field(row, 'notification_id', 'notificationId'),
    channel: row.channel, status: row.status, receipt: row.receipt, reason: row.reason,
    updatedAt: field(row, 'updated_at', 'updatedAt') }));
}

export async function dispatchExecutionFinished(db, companyId, agentId, executionId) {
  const rows = await db.query('SELECT finished_at FROM public.heartbeat_runs WHERE company_id=$1 AND agent_id=$2 AND id=$3 AND finished_at IS NOT NULL',
    [companyId, agentId, executionId]);
  return rows.length > 0;
}

export async function getDispatch(db, companyId, runId, nodeId, attempt, phase) {
  const rows = await db.query(
    `SELECT issue_id, agent_id, agent_run_id, state, checkout_verified_at, updated_at FROM ${table(db.namespace, 'graph_dispatch')}
     WHERE company_id=$1 AND graph_run_id=$2 AND node_id=$3 AND attempt=$4 AND phase=$5`,
    [companyId, runId, nodeId, attempt, phase],
  );
  return dispatchRow(rows[0]);
}

export async function claimDispatch(db, companyId, runId, nodeId, attempt, phase, agentId) {
  const inserted = await db.execute(
    `INSERT INTO ${table(db.namespace, 'graph_dispatch')}
     (company_id,graph_run_id,node_id,attempt,phase,agent_id,state)
     VALUES ($1,$2,$3,$4,$5,$6,'claimed') ON CONFLICT DO NOTHING`,
    [companyId,runId,nodeId,attempt,phase,agentId],
  );
  if (inserted.rowCount === 1) return true;
  const reclaimed = await db.execute(
    `UPDATE ${table(db.namespace, 'graph_dispatch')}
     SET updated_at=now() WHERE company_id=$1 AND graph_run_id=$2 AND node_id=$3
       AND attempt=$4 AND phase=$5 AND state='claimed' AND issue_id IS NULL
       AND updated_at < now() - interval '30 seconds'`,
    [companyId,runId,nodeId,attempt,phase],
  );
  return reclaimed.rowCount === 1;
}

export async function recordPackRuntime(db, companyId, runId, identity) {
  const tableName = table(db.namespace, 'graph_pack_runtime');
  await db.execute(`INSERT INTO ${tableName}
    (company_id,graph_run_id,pack_id,pack_version,pack_digest,adapter_id,adapter_version,adapter_bundle_digest)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (company_id,graph_run_id) DO NOTHING`,
  [companyId, runId, identity.packId, identity.packVersion, identity.packDigest,
    identity.adapterId, identity.adapterVersion, identity.adapterBundleDigest]);
  const rows = await db.query(`SELECT pack_id,pack_version,pack_digest,adapter_id,adapter_version,adapter_bundle_digest
    FROM ${tableName} WHERE company_id=$1 AND graph_run_id=$2`, [companyId, runId]);
  const row = rows[0];
  const recorded = row && { packId: field(row, 'pack_id', 'packId'), packVersion: field(row, 'pack_version', 'packVersion'),
    packDigest: field(row, 'pack_digest', 'packDigest'), adapterId: field(row, 'adapter_id', 'adapterId'),
    adapterVersion: field(row, 'adapter_version', 'adapterVersion'),
    adapterBundleDigest: field(row, 'adapter_bundle_digest', 'adapterBundleDigest') };
  if (!recorded || canonical(recorded) !== canonical(identity)) throw new Error('Pinned Pack host adapter identity changed for run');
  return recorded;
}

export async function getPackRuntime(db, companyId, runId) {
  const rows = await db.query(`SELECT pack_id,pack_version,pack_digest,adapter_id,adapter_version,adapter_bundle_digest
    FROM ${table(db.namespace, 'graph_pack_runtime')} WHERE company_id=$1 AND graph_run_id=$2`, [companyId, runId]);
  const row = rows[0];
  return row ? { packId: field(row, 'pack_id', 'packId'), packVersion: field(row, 'pack_version', 'packVersion'),
    packDigest: field(row, 'pack_digest', 'packDigest'), adapterId: field(row, 'adapter_id', 'adapterId'),
    adapterVersion: field(row, 'adapter_version', 'adapterVersion'),
    adapterBundleDigest: field(row, 'adapter_bundle_digest', 'adapterBundleDigest') } : null;
}

export async function compareAndSetGraphConfig(db, companyId, expectedRevision, config) {
  const deliveryLimits = config.deliveryLimitOverrides ?? config.deliveryLimits ?? {};
  normalizeDeliveryLimits(deliveryLimits);
  const result = await db.execute(`INSERT INTO ${table(db.namespace, 'graph_config')} AS current
    (company_id, role_bindings, user_roles, default_mode, delivery_limits, revision)
    VALUES ($1, $2::jsonb, $3::jsonb, $4, $5::jsonb, 1)
    ON CONFLICT (company_id) DO UPDATE SET
      role_bindings=EXCLUDED.role_bindings, user_roles=EXCLUDED.user_roles,
      default_mode=EXCLUDED.default_mode, delivery_limits=EXCLUDED.delivery_limits,
      revision=current.revision + 1, updated_at=now()
    WHERE current.revision=$6`,
  [companyId, JSON.stringify(config.roleBindings), JSON.stringify(config.userRoles),
    config.defaultMode, JSON.stringify(deliveryLimits), expectedRevision]);
  return result.rowCount === 1;
}

export async function patchGraphRoleBindings(db, companyId, assignments) {
  if (!Object.keys(assignments).length) return await getGraphConfig(db, companyId);
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await getGraphConfig(db, companyId);
    for (const [role, agentId] of Object.entries(assignments)) {
      if (current.roleBindings[role] && current.roleBindings[role] !== agentId) {
        throw new Error(`Existing ${role} binding differs from its managed agent; resolve the organization conflict`);
      }
    }
    const next = { ...current, roleBindings: { ...current.roleBindings, ...assignments } };
    if (await compareAndSetGraphConfig(db, companyId, current.revision, next)) return next;
  }
  throw new Error('Graph role bindings changed during provisioning; retry the request');
}

export async function reconcileDispatchSlots(db, companyId, deliveryKey, liveAttemptKeys, revision) {
  if (!Number.isSafeInteger(revision)) throw new Error('Graph revision required to reconcile dispatch slots');
  await db.execute(`DELETE FROM ${table(db.namespace, 'graph_dispatch_slot')}
    WHERE company_id=$1 AND delivery_key=$2
      AND EXISTS (SELECT 1 FROM ${table(db.namespace, 'graph_state')} WHERE company_id=$1 AND section='' AND revision=$4)
      AND NOT (attempt_key IN (SELECT value FROM jsonb_array_elements_text($3::jsonb)))`,
  [companyId, deliveryKey, JSON.stringify(liveAttemptKeys), revision]);
  const rows = await db.query(`SELECT attempt_key FROM ${table(db.namespace, 'graph_dispatch_slot')}
    WHERE company_id=$1 AND delivery_key=$2`, [companyId, deliveryKey]);
  return rows.map((row) => field(row, 'attempt_key', 'attemptKey'));
}

export async function reserveDispatchSlot(db, { companyId, deliveryKey, attemptKey, limit }) {
  if (!Number.isInteger(limit) || limit < 0 || limit > 5) throw new Error('Invalid Graph dispatch slot limit');
  const slotTable = table(db.namespace, 'graph_dispatch_slot');
  for (let attempt = 0; attempt <= limit; attempt++) {
    const existing = await db.query(`SELECT slot FROM ${slotTable}
      WHERE company_id=$1 AND delivery_key=$2 AND attempt_key=$3`, [companyId, deliveryKey, attemptKey]);
    if (existing.length) return true;
    if (attempt === limit) break;
    const inserted = await db.execute(`INSERT INTO ${slotTable}
      (company_id, delivery_key, slot, attempt_key)
      SELECT $1, $2, candidate.slot, $3
      FROM generate_series(1, $4::integer) AS candidate(slot)
      WHERE NOT EXISTS (SELECT 1 FROM ${slotTable} occupied
        WHERE occupied.company_id=$1 AND occupied.delivery_key=$2 AND occupied.slot=candidate.slot)
      ORDER BY candidate.slot LIMIT 1 ON CONFLICT DO NOTHING`,
    [companyId, deliveryKey, attemptKey, limit]);
    if (inserted.rowCount === 1) return true;
  }
  return false;
}

export async function releaseDispatchWakeup(db, companyId, runId, nodeId, attempt, phase) {
  const result = await db.execute(`UPDATE ${table(db.namespace, 'graph_dispatch')} SET state='issued',updated_at=now()
    WHERE company_id=$1 AND graph_run_id=$2 AND node_id=$3 AND attempt=$4 AND phase=$5
      AND state='waking' AND agent_run_id IS NULL`, [companyId,runId,nodeId,attempt,phase]);
  return result.rowCount === 1;
}

export async function claimDispatchWakeup(db, companyId, runId, nodeId, attempt, phase) {
  const claimed = await db.execute(
    `UPDATE ${table(db.namespace, 'graph_dispatch')} SET state='waking',updated_at=now()
     WHERE company_id=$1 AND graph_run_id=$2 AND node_id=$3 AND attempt=$4 AND phase=$5
       AND (state='issued' OR (state='waking' AND updated_at < now() - interval '5 minutes'))
       AND issue_id IS NOT NULL AND agent_run_id IS NULL`,
    [companyId,runId,nodeId,attempt,phase],
  );
  return claimed.rowCount === 1;
}

export async function bindDispatchRunFromCheckout(db, companyId, runId, nodeId, attempt, phase, issueId, agentId, agentRunId) {
  const bound = await db.execute(
    `UPDATE ${table(db.namespace, 'graph_dispatch')} SET agent_run_id=$8,state='woken',checkout_verified_at=now(),updated_at=now()
     WHERE company_id=$1 AND graph_run_id=$2 AND node_id=$3 AND attempt=$4 AND phase=$5
       AND issue_id=$6 AND agent_id=$7 AND state IN ('issued','waking') AND agent_run_id IS NULL`,
    [companyId,runId,nodeId,attempt,phase,issueId,agentId,agentRunId],
  );
  return bound.rowCount === 1;
}

export async function updateDispatch(db, companyId, runId, nodeId, attempt, phase, patch) {
  if (patch.issueId) {
    const attached = await db.execute(
      `UPDATE ${table(db.namespace, 'graph_dispatch')} SET issue_id=$6,state='issued',updated_at=now()
       WHERE company_id=$1 AND graph_run_id=$2 AND node_id=$3 AND attempt=$4 AND phase=$5
         AND state='claimed' AND issue_id IS NULL`,
      [companyId,runId,nodeId,attempt,phase,patch.issueId],
    );
    if (attached.rowCount !== 1) {
      const current = await getDispatch(db, companyId, runId, nodeId, attempt, phase);
      if (current?.issue_id !== patch.issueId) throw new RevisionConflict();
    }
  }
  if (patch.state === 'woken') {
    if (!patch.agentRunId) throw new Error('A confirmed Paperclip run ID is required to complete dispatch wakeup');
    const updated = await db.execute(
    `UPDATE ${table(db.namespace, 'graph_dispatch')} SET agent_run_id=$6,state='woken',updated_at=now()
     WHERE company_id=$1 AND graph_run_id=$2 AND node_id=$3 AND attempt=$4 AND phase=$5
       AND state='waking' AND agent_run_id IS NULL`,
    [companyId,runId,nodeId,attempt,phase,patch.agentRunId],
    );
    if (updated.rowCount !== 1) {
      const current = await getDispatch(db, companyId, runId, nodeId, attempt, phase);
      if (current?.state !== 'woken' || current.agent_run_id !== patch.agentRunId) throw new RevisionConflict();
    }
  }
}

export async function getDispatchForIssue(db, companyId, issueId, runId, nodeId) {
  const rows = await db.query(
    `SELECT issue_id,agent_id,agent_run_id,attempt,phase,state,checkout_verified_at FROM ${table(db.namespace, 'graph_dispatch')}
     WHERE company_id=$1 AND issue_id=$2 AND graph_run_id=$3 AND node_id=$4
     ORDER BY attempt DESC LIMIT 1`,
    [companyId,issueId,runId,nodeId],
  );
  return dispatchRow(rows[0]);
}

export async function getDispatchForRunIssue(db, companyId, issueId, runId) {
  const rows = await db.query(
    `SELECT issue_id,agent_id,agent_run_id,node_id,attempt,phase,state,checkout_verified_at FROM ${table(db.namespace, 'graph_dispatch')}
     WHERE company_id=$1 AND issue_id=$2 AND graph_run_id=$3 LIMIT 1`,
    [companyId,issueId,runId],
  );
  return dispatchRow(rows[0]);
}

export async function hasDispatchForIssue(db, companyId, issueId) {
  const rows = await db.query(
    `SELECT 1 FROM ${table(db.namespace, 'graph_dispatch')}
     WHERE company_id=$1 AND issue_id=$2 LIMIT 1`,
    [companyId, issueId],
  );
  return rows.length > 0;
}

export async function dispatchedRunIds(db, companyId, agentId) {
  const rows = await db.query(`SELECT DISTINCT graph_run_id FROM ${table(db.namespace, 'graph_dispatch')}
    WHERE company_id=$1 AND agent_id=$2`, [companyId, agentId]);
  return rows.map(row => field(row, 'graph_run_id', 'graphRunId'));
}

export async function markDispatchCheckoutVerified(db, companyId, runId, nodeId, attempt, phase, issueId, agentId, agentRunId) {
  const result = await db.execute(`UPDATE ${table(db.namespace, 'graph_dispatch')} SET checkout_verified_at=now(),updated_at=now()
    WHERE company_id=$1 AND graph_run_id=$2 AND node_id=$3 AND attempt=$4 AND phase=$5
      AND issue_id=$6 AND agent_id=$7 AND agent_run_id=$8 AND state='woken'`,
  [companyId,runId,nodeId,attempt,phase,issueId,agentId,agentRunId]);
  return result.rowCount === 1;
}

export async function pendingMergeDiscovery(db, limit) {
  const rows = await db.query(
    `SELECT s.company_id, d.last_revision FROM ${table(db.namespace, 'graph_state')} s
     LEFT JOIN ${table(db.namespace, 'adlc_merge_discovery')} d USING (company_id)
     WHERE s.section='' AND s.revision > COALESCE(d.last_revision, 0)
     ORDER BY d.updated_at NULLS FIRST, s.updated_at, s.company_id LIMIT $1`, [limit]);
  return rows.map(row => ({ companyId: row.company_id, lastRevision: row.last_revision }));
}

function graphRevisionMatches(db, revisionParameter) {
  return `EXISTS (SELECT 1 FROM ${table(db.namespace, 'graph_state')}
    WHERE company_id=$1 AND section='' AND revision=$${revisionParameter} FOR SHARE)`;
}

export async function saveMergeRequest(db, companyId, revision, row) {
  const storedRepository = "stored.request_json->>'repository'";
  const incomingRepository = "EXCLUDED.request_json->>'repository'";
  const fingerprintDiffers = 'stored.fingerprint <> EXCLUDED.fingerprint';
  const fingerprintChanged = `${storedRepository} IS NOT NULL AND ${incomingRepository} IS NOT NULL AND ${fingerprintDiffers}`;
  const preserveRequest = `${storedRepository} IS NOT NULL AND (${incomingRepository} IS NULL OR ${fingerprintDiffers})`;
  // Revocation at this revision keeps the admitted request and fingerprint for audit.
  await db.execute(`INSERT INTO ${table(db.namespace, 'adlc_merge_requests')} AS stored
    (company_id, run_id, node_id, attempt_index, kind, fingerprint, request_json, disposition, reason, observed_revision)
    SELECT $1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10
    WHERE ${graphRevisionMatches(db, 10)}
    ON CONFLICT (company_id, run_id, node_id, attempt_index, kind) DO UPDATE SET
      fingerprint = CASE WHEN ${preserveRequest} THEN stored.fingerprint ELSE EXCLUDED.fingerprint END,
      request_json = CASE WHEN ${preserveRequest} THEN stored.request_json ELSE EXCLUDED.request_json END,
      disposition = CASE WHEN ${fingerprintChanged} THEN 'fingerprint-conflict' ELSE EXCLUDED.disposition END,
      reason = CASE WHEN ${fingerprintChanged} THEN 'fingerprint-changed' ELSE EXCLUDED.reason END,
      observed_revision = EXCLUDED.observed_revision, updated_at = now()
    WHERE EXCLUDED.fingerprint IS NOT NULL
      AND stored.disposition <> 'fingerprint-conflict'
      AND stored.observed_revision <= EXCLUDED.observed_revision
      AND (stored.observed_revision < EXCLUDED.observed_revision OR
        (EXCLUDED.reason IS DISTINCT FROM 'untrusted-runtime-binding' AND
          (stored.fingerprint IS NULL OR ${fingerprintDiffers})))`,
  [companyId, row.runId, row.nodeId, row.attemptIndex, row.kind, row.fingerprint,
    JSON.stringify(row.request), row.disposition, row.reason, revision]);
}

export async function rejectSupersededMergeRequests(db, companyId, revision, { runId, nodeId, kind, currentAttempt }) {
  await db.execute(`UPDATE ${table(db.namespace, 'adlc_merge_requests')}
    SET disposition='rejected-admission', reason='superseded-attempt', observed_revision=$6, updated_at=now()
    WHERE company_id=$1 AND run_id=$2 AND node_id=$3 AND kind=$4 AND attempt_index IS DISTINCT FROM $5::integer
      AND observed_revision < $6 AND disposition <> 'fingerprint-conflict'
      AND ${graphRevisionMatches(db, 6)}`,
  [companyId, runId, nodeId, kind, currentAttempt, revision]);
}

export async function revokeUntrustedMergeRequests(db, companyId, revision, { runId, nodeId, kind }) {
  await db.execute(`UPDATE ${table(db.namespace, 'adlc_merge_requests')}
    SET disposition='rejected-admission', reason='untrusted-runtime-binding', observed_revision=$5, updated_at=now()
    WHERE company_id=$1 AND run_id=$2 AND node_id=$3 AND kind=$4 AND disposition='admitted'
      AND observed_revision <= $5 AND ${graphRevisionMatches(db, 5)}`,
  [companyId, runId, nodeId, kind, revision]);
}

export async function markMergeDiscoveryAttempt(db, companyId) {
  await db.execute(`INSERT INTO ${table(db.namespace, 'adlc_merge_discovery')} (company_id, last_revision)
    VALUES ($1,0) ON CONFLICT (company_id) DO UPDATE SET updated_at=now()`, [companyId]);
}

export async function advanceMergeDiscovery(db, companyId, lastRevision, revision) {
  const checkpoint = table(db.namespace, 'adlc_merge_discovery');
  const result = lastRevision == null
    ? await db.execute(`INSERT INTO ${checkpoint} (company_id, last_revision) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [companyId, revision])
    : await db.execute(`UPDATE ${checkpoint} SET last_revision=$2, updated_at=now() WHERE company_id=$1 AND last_revision=$3`,
      [companyId, revision, lastRevision]);
  return result.rowCount === 1;
}

export async function listMergeRequests(db, companyId, runId) {
  const rows = await db.query(`SELECT node_id, attempt_index, kind, fingerprint, request_json, disposition, reason, execution_state, execution_reason
    FROM ${table(db.namespace, 'adlc_merge_requests')}
    WHERE company_id=$1 AND run_id=$2 ORDER BY node_id, attempt_index, kind`, [companyId, runId]);
  return rows.map(row => ({ nodeId: row.node_id, attemptIndex: row.attempt_index, kind: row.kind,
    fingerprint: row.fingerprint, request: typeof row.request_json === 'string' ? JSON.parse(row.request_json) : row.request_json,
    disposition: row.disposition, reason: row.reason,
    ...(row.execution_state && { executionState: row.execution_state, executionReason: row.execution_reason }) }));
}
