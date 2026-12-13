// The caller supplies the transaction boundary for multi-row operations.
export function schedulingTable(db, name) {
  if (!/^plugin_[a-z0-9_]+$/.test(db.namespace) || !/^graph_[a-z_]+$/.test(name)) throw new Error('Invalid database identifier');
  return `${db.namespace}.${name}`;
}
const json = value => JSON.stringify(value);
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;

export async function readDelivery(db, companyId, deliveryKey) {
  const rows = await db.query(`SELECT revision,doc FROM ${schedulingTable(db, 'graph_sched_delivery')} WHERE company_id=$1 AND delivery_key=$2`, [companyId, deliveryKey]);
  return rows[0] ? { revision: Number(rows[0].revision), doc: parse(rows[0].doc) } : null;
}
export async function writeDelivery(db, companyId, deliveryKey, expectedRevision, doc) {
  const table = schedulingTable(db, 'graph_sched_delivery');
  const result = expectedRevision === null
    ? await db.execute(`INSERT INTO ${table} (company_id,delivery_key,revision,doc) VALUES ($1,$2,0,$3::jsonb) ON CONFLICT DO NOTHING`, [companyId, deliveryKey, json(doc)])
    : await db.execute(`UPDATE ${table} SET revision=revision+1,doc=$4::jsonb WHERE company_id=$1 AND delivery_key=$2 AND revision=$3`, [companyId, deliveryKey, expectedRevision, json(doc)]);
  return result.rowCount === 1;
}
export async function insertPolicy(db, companyId, scopeKind, scopeId, revision, policy, digest, actor) {
  return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_sched_policy')} (company_id,scope_kind,scope_id,revision,policy,digest,actor) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)`, [companyId,scopeKind,scopeId,revision,json(policy),digest,actor]);
}
export async function setPolicyHead(db, companyId, scopeKind, scopeId, revision, expectedRevision = null) {
  const table = schedulingTable(db, 'graph_sched_policy_head');
  const result = expectedRevision === null ? await db.execute(`INSERT INTO ${table} (company_id,scope_kind,scope_id,revision) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [companyId,scopeKind,scopeId,revision]) : await db.execute(`UPDATE ${table} SET revision=$4 WHERE company_id=$1 AND scope_kind=$2 AND scope_id=$3 AND revision=$5`, [companyId,scopeKind,scopeId,revision,expectedRevision]);
  return result.rowCount === 1;
}
export async function getPolicy(db, companyId, scopeKind, scopeId) {
  const rows = await db.query(`SELECT p.revision,p.policy,p.digest,p.actor,p.created_at FROM ${schedulingTable(db, 'graph_sched_policy')} p JOIN ${schedulingTable(db, 'graph_sched_policy_head')} h ON p.company_id=h.company_id AND p.scope_kind=h.scope_kind AND p.scope_id=h.scope_id AND p.revision=h.revision WHERE h.company_id=$1 AND h.scope_kind=$2 AND h.scope_id=$3`, [companyId,scopeKind,scopeId]);
  return rows[0] ? { ...rows[0], policy: parse(rows[0].policy) } : null;
}
export async function ensureScope(db, companyId, scopeKey) {
  return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_capacity_scope')} (company_id,scope_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [companyId,scopeKey]);
}
export async function insertEntry(db, companyId, entry) {
  return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_capacity_entry')} (company_id,entry_id,delivery_key,project_id,wave_id,role_class,pool_id,resources,state,execution_id,reserved_at,fence,request) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13::jsonb) ON CONFLICT DO NOTHING`, [companyId,entry.entryId,entry.deliveryKey,entry.projectId,entry.waveId ?? null,entry.roleClass,entry.poolId,json(entry.resources ?? []),entry.state,entry.executionId ?? null,entry.reservedAt,entry.fence ?? 0,json(entry.request)]);
}
export async function listEntries(db, companyId, deliveryKey) {
  return db.query(`SELECT * FROM ${schedulingTable(db, 'graph_capacity_entry')} WHERE company_id=$1 AND delivery_key=$2 ORDER BY entry_id`, [companyId,deliveryKey]);
}
// Pool occupancy is instance-wide; the remaining kernel scopes belong to the
// requesting company. Keep proof-pending entries occupied until released.
export function occupancyForKernel(row, companyId) {
  const state = ({ started: 'running', exit_confirmed: 'unknown',
    cancel_requested: 'cancel-pending', never_started_proved: 'unknown' })[row.state] ?? row.state;
  const request = parse(row.request) ?? {};
  const resources = parse(row.resources) ?? [];
  const pool = row.pool_id;
  const sameCompany = row.company_id === companyId;
  const scopes = sameCompany ? ['company', `project:${row.project_id}`] : [];
  if (sameCompany && row.wave_id) scopes.push(`wave:${row.wave_id}`);
  if (sameCompany && row.delivery_key) scopes.push(`delivery:${row.delivery_key}`);
  if (sameCompany && row.role_class === 'review') scopes.push(`role:review:${row.project_id}`);
  if (pool) {
    if (sameCompany) scopes.push(`provider:${row.project_id}:${pool}`);
    scopes.push(`pool:${pool}`);
  }
  if (sameCompany) for (const resource of resources) scopes.push(`resource:${resource.kind}`);
  return { ...request, entryId: row.entry_id, state, projectId: row.project_id,
    deliveryKey: row.delivery_key, role: row.role_class, pool,
    resources: sameCompany ? resources : [], scopes, fence: Number(row.fence) };
}

export async function listActiveOccupancy(db, companyId, poolId) {
  const rows = await db.query(`SELECT * FROM ${schedulingTable(db, 'graph_capacity_entry')} WHERE (company_id=$1 OR pool_id=$2) AND state IN ('reserved','sent','started','exit_confirmed','never_started_proved','cancel_requested','unknown') ORDER BY company_id,entry_id`, [companyId,poolId]);
  return rows.map(row => occupancyForKernel(row, companyId));
}
export async function transitionEntry(db, companyId, entryId, fromState, toState, fence, at, releaseCause = null) {
  const result = await db.execute(`UPDATE ${schedulingTable(db, 'graph_capacity_entry')} SET state=$4,sent_at=CASE WHEN $4='sent' THEN $6 ELSE sent_at END,started_at=CASE WHEN $4='started' THEN $6 ELSE started_at END,released_at=CASE WHEN $4='released' THEN $6 ELSE released_at END,release_cause=CASE WHEN $4='released' THEN $7 ELSE release_cause END WHERE company_id=$1 AND entry_id=$2 AND state=$3 AND fence=$5`, [companyId,entryId,fromState,toState,fence,at,releaseCause]);
  return result.rowCount === 1;
}
export async function addResourceHold(db, companyId, kind, id, entryId, mode) {
  return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_capacity_resource_hold')} (company_id,resource_kind,resource_id,entry_id,mode) VALUES ($1,$2,$3,$4,$5)`, [companyId,kind,id,entryId,mode]);
}
export async function removeResourceHolds(db, companyId, entryId) {
  return db.execute(`DELETE FROM ${schedulingTable(db, 'graph_capacity_resource_hold')} WHERE company_id=$1 AND entry_id=$2`, [companyId,entryId]);
}
export async function listResourceHolds(db, companyId, kind, id) {
  return db.query(`SELECT entry_id,mode FROM ${schedulingTable(db, 'graph_capacity_resource_hold')} WHERE company_id=$1 AND resource_kind=$2 AND resource_id=$3 ORDER BY entry_id`, [companyId,kind,id]);
}
export async function getPool(db, poolId) {
  const rows = await db.query(`SELECT * FROM ${schedulingTable(db, 'graph_pool')} WHERE pool_id=$1`, [poolId]);
  return rows[0] ?? null;
}
export async function writePool(db, poolId, expectedRevision, config, state) {
  const table = schedulingTable(db, 'graph_pool');
  const result = expectedRevision === null ? await db.execute(`INSERT INTO ${table} (pool_id,config,state) VALUES ($1,$2::jsonb,$3::jsonb) ON CONFLICT DO NOTHING`, [poolId,json(config),json(state)]) : await db.execute(`UPDATE ${table} SET config=$3::jsonb,state=$4::jsonb,revision=revision+1 WHERE pool_id=$1 AND revision=$2`, [poolId,expectedRevision,json(config),json(state)]);
  return result.rowCount === 1;
}
export async function putPoolShare(db, share) {
  return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_pool_share')} (pool_id,company_id,project_id,host_id,max_agents,max_starts_per_minute) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (pool_id,company_id,project_id,host_id) DO UPDATE SET max_agents=$5,max_starts_per_minute=$6`, [share.poolId,share.companyId,share.projectId,share.hostId,share.maxAgents,share.maxStartsPerMinute]);
}
export async function listPoolShares(db, poolId) { return db.query(`SELECT * FROM ${schedulingTable(db, 'graph_pool_share')} WHERE pool_id=$1 ORDER BY company_id,project_id,host_id`, [poolId]); }
export async function recordPoolStart(db, poolId, at, entryId, kind) { return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_pool_start')} (pool_id,started_at,entry_id,kind) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [poolId,at,entryId,kind]); }
export async function listPoolStarts(db, poolId, since) { return db.query(`SELECT * FROM ${schedulingTable(db, 'graph_pool_start')} WHERE pool_id=$1 AND started_at >= $2 ORDER BY started_at,entry_id`, [poolId,since]); }
export async function appendEvent(db, companyId, deliveryKey, seq, type, payload, at) { return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_sched_event')} (company_id,delivery_key,seq,type,payload,at) VALUES ($1,$2,$3,$4,$5::jsonb,$6)`, [companyId,deliveryKey,seq,type,json(payload),at]); }
export async function listEvents(db, companyId, deliveryKey) { return db.query(`SELECT seq,type,payload,at FROM ${schedulingTable(db, 'graph_sched_event')} WHERE company_id=$1 AND delivery_key=$2 ORDER BY seq`, [companyId,deliveryKey]); }
export async function enqueuePromotion(db, companyId, repositoryId, targetBranch, seq, candidateId, promotionKey) { return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_promotion_queue')} (company_id,repository_id,target_branch,seq,candidate_id,state,promotion_key) VALUES ($1,$2,$3,$4,$5,'queued',$6) ON CONFLICT DO NOTHING`, [companyId,repositoryId,targetBranch,seq,candidateId,promotionKey]); }
export async function listPromotions(db, companyId, repositoryId, targetBranch) { return db.query(`SELECT seq,candidate_id,state,promotion_key FROM ${schedulingTable(db, 'graph_promotion_queue')} WHERE company_id=$1 AND repository_id=$2 AND target_branch=$3 ORDER BY seq`, [companyId,repositoryId,targetBranch]); }
export async function transitionPromotion(db, companyId, promotionKey, fromState, toState) { const result = await db.execute(`UPDATE ${schedulingTable(db, 'graph_promotion_queue')} SET state=$4 WHERE company_id=$1 AND promotion_key=$2 AND state=$3`, [companyId,promotionKey,fromState,toState]); return result.rowCount === 1; }
