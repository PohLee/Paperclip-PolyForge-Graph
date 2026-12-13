import { randomUUID } from 'node:crypto';
import { continuityKernel } from './trusted-pack-adapters.mjs';

function table(db, name) {
  if (!/^plugin_[a-z0-9_]+$/.test(db.namespace) || !/^graph_[a-z_]+$/.test(name)) throw new Error('Invalid database identifier');
  return `${db.namespace}.${name}`;
}
const json = value => JSON.stringify(value);
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const fence = value => Number.isSafeInteger(value) && value >= 0;

export async function createOwner(db, companyId, deliveryId, writerInstanceId, state) {
  if (!writerInstanceId || !state || state.activeOwner?.instanceId !== writerInstanceId || state.activeOwner?.epoch !== 1 || state.activeOwner?.state !== 'active' || state.activeOwner?.freeze != null) throw new Error('Invalid continuity ownership');
  const result = await db.execute(`INSERT INTO ${table(db, 'graph_delivery_owner')} (company_id,delivery_id,writer_instance_id,epoch,revision,state) VALUES ($1,$2,$3,1,0,$4::jsonb) ON CONFLICT DO NOTHING`, [companyId,deliveryId,writerInstanceId,json(state)]);
  return result.rowCount === 1;
}
export async function readOwner(db, companyId, deliveryId) {
  const rows = await db.query(`SELECT writer_instance_id,epoch,revision,state,"freeze" FROM ${table(db, 'graph_delivery_owner')} WHERE company_id=$1 AND delivery_id=$2`, [companyId,deliveryId]);
  if (!rows[0]) return null;
  const row = rows[0], epoch = Number(row.epoch), revision = Number(row.revision);
  if (!fence(epoch) || !fence(revision)) throw new Error('Invalid continuity fence');
  return { writerInstanceId: row.writer_instance_id, epoch, revision, state: parse(row.state), freeze: parse(row.freeze) };
}
export async function claimOwner(db, companyId, deliveryId, expected, writerInstanceId, state, freeze = null) {
  if (!fence(expected?.epoch) || !fence(expected?.revision) || !expected.writerInstanceId || !writerInstanceId) throw new Error('Invalid continuity fence');
  if (freeze !== null) throw new Error('claimOwner cannot change freeze');
  const current = await readOwner(db, companyId, deliveryId);
  if (!current || typeof expected.authorizeTakeover !== 'function' || await expected.authorizeTakeover({companyId, deliveryId, current, writerInstanceId}) !== true) throw new Error('takeover_authority_required');
  const result = await db.execute(`UPDATE ${table(db, 'graph_delivery_owner')} SET writer_instance_id=$5,epoch=epoch+1,revision=revision+1, state=jsonb_set(jsonb_set(state,'{activeOwner,instanceId}',to_jsonb($5::text)),'{activeOwner,epoch}',to_jsonb(epoch+1)) WHERE company_id=$1 AND delivery_id=$2 AND epoch=$3 AND revision=$4 AND writer_instance_id=$6 AND "freeze" IS NULL AND state->'activeOwner'->>'instanceId'=writer_instance_id AND state->'activeOwner'->>'epoch'=epoch::text AND state->'activeOwner'->>'state'='active' AND (state->'activeOwner'->'freeze' IS NULL OR state->'activeOwner'->'freeze'='null'::jsonb)`, [companyId,deliveryId,expected.epoch,expected.revision,writerInstanceId,expected.writerInstanceId]);
  return result.rowCount === 1;
}
export async function listEvents(db, companyId, deliveryId) {
  const rows = await db.query(`SELECT seq,event_id,type,epoch,actor,body,prev,digest,at FROM ${table(db, 'graph_cont_event')} WHERE company_id=$1 AND delivery_id=$2 ORDER BY seq`, [companyId,deliveryId]);
  return rows.map(row => ({ schema:'polyforge.continuity-event/1', seq:Number(row.seq), eventId:row.event_id, type:row.type, deliveryId, epoch:Number(row.epoch), actor:parse(row.actor), body:parse(row.body), prev:row.prev, digest:row.digest, at:row.at instanceof Date ? row.at.toISOString() : row.at }));
}

// Reconciliation is a read-only preview over the verified durable event chain.
export async function previewContinuityReconciliation(db, companyId, binding, options = {}) {
  const events = await listEvents(db, companyId, binding.deliveryId);
  const state = continuityKernel.foldDelivery(events, binding, options);
  return continuityKernel.previewReconciliation({ state, observations: options.observations,
    limits: options.limits, now: options.now });
}

// All writes in this operation are single SQL statements. The event insert locks
// and checks the owner; its trigger atomically advances the projection.
export async function appendEvent(db, companyId, deliveryId, expected, event, binding, policy = {}) {
  if (!fence(expected?.epoch) || !fence(expected?.revision) || event.epoch !== expected.epoch || event.deliveryId !== deliveryId || !Number.isSafeInteger(event.seq) || event.seq < 1 || !event.eventId || !event.digest || !event.prev) throw new Error('Invalid continuity event or fence');
  if (!expected.writerInstanceId || !binding || binding.deliveryId !== deliveryId) throw new Error('Writer and delivery binding required');
  if (!continuityKernel.isCanonicalEventTime(event.at)) return { status:'stale_or_invalid_chain' };
  const owner = await readOwner(db, companyId, deliveryId);
  const active = owner?.state?.activeOwner;
  if (!owner || owner.writerInstanceId !== expected.writerInstanceId || owner.epoch !== expected.epoch || owner.revision < expected.revision || owner.freeze != null || active?.instanceId !== owner.writerInstanceId || active?.epoch !== owner.epoch || active?.state !== 'active' || active?.freeze != null) return { status:'stale_or_invalid_chain' };
  const existingEvents = await listEvents(db, companyId, deliveryId);
  let projection;
  try { projection = continuityKernel.foldDelivery([...existingEvents, event], binding, policy); }
  catch {
    const prior = existingEvents.find(row => row.eventId === event.eventId);
    if (prior && prior.digest === event.digest && continuityKernel.eventDigest(event) === event.digest) return {status:'duplicate'};
    if (prior) {
      const quarantined = await db.execute(`INSERT INTO ${table(db, 'graph_cont_quarantine')} (company_id,delivery_id,quarantine_id,reason,record) SELECT $1,$2,$3,$4,$5::jsonb FROM ${table(db, 'graph_delivery_owner')} WHERE company_id=$1 AND delivery_id=$2 AND epoch=$6 AND revision=$7 AND writer_instance_id=$8 AND "freeze" IS NULL AND state->'activeOwner'->>'instanceId'=writer_instance_id AND state->'activeOwner'->>'epoch'=epoch::text AND state->'activeOwner'->>'state'='active' AND (state->'activeOwner'->'freeze' IS NULL OR state->'activeOwner'->'freeze'='null'::jsonb) FOR UPDATE`, [companyId,deliveryId,randomUUID(),'event_conflict',json({event,existingDigest:prior.digest}),expected.epoch,expected.revision,expected.writerInstanceId]);
      return {status:quarantined.rowCount === 1 ? 'event_conflict' : 'stale_or_invalid_chain'};
    }
    return {status:'stale_or_invalid_chain'};
  }
  projection.activeOwner = { instanceId: expected.writerInstanceId, epoch: expected.epoch, state: 'active' };
  const events = table(db, 'graph_cont_event'), owners = table(db, 'graph_delivery_owner');
  const result = await db.execute(`INSERT INTO ${events} (company_id,delivery_id,seq,event_id,type,epoch,actor,body,prev,digest,at,projection)
    SELECT $1,$2,$5,$6,$7,$3,$8::jsonb,$9::jsonb,$10,$11,$12,$13::jsonb FROM
    (SELECT company_id FROM ${owners} WHERE company_id=$1 AND delivery_id=$2 AND epoch=$3 AND revision=$4 AND writer_instance_id=$14 AND "freeze" IS NULL AND state->'activeOwner'->>'instanceId'=writer_instance_id AND state->'activeOwner'->>'epoch'=epoch::text AND state->'activeOwner'->>'state'='active' AND (state->'activeOwner'->'freeze' IS NULL OR state->'activeOwner'->'freeze'='null'::jsonb) FOR UPDATE) locked
    WHERE $5::bigint=COALESCE((SELECT MAX(seq)+1 FROM ${events} WHERE company_id=$1 AND delivery_id=$2),1)
      AND ($5::bigint=1 OR $10=(SELECT digest FROM ${events} WHERE company_id=$1 AND delivery_id=$2 AND seq=$5::bigint-1))
    ON CONFLICT DO NOTHING`, [companyId,deliveryId,expected.epoch,expected.revision,event.seq,event.eventId,event.type,json(event.actor),json(event.body),event.prev,event.digest,event.at,json(projection),expected.writerInstanceId]);
  if (result.rowCount === 1) return { status:'appended' };
  const existing = await db.query(`SELECT digest FROM ${events} WHERE company_id=$1 AND delivery_id=$2 AND event_id=$3`, [companyId,deliveryId,event.eventId]);
  if (existing[0]?.digest === event.digest) return { status:'duplicate' };
  if (existing[0]) {
    const quarantined = await db.execute(`INSERT INTO ${table(db, 'graph_cont_quarantine')} (company_id,delivery_id,quarantine_id,reason,record) SELECT $1,$2,$3,$4,$5::jsonb FROM ${owners} WHERE company_id=$1 AND delivery_id=$2 AND epoch=$6 AND revision=$7 AND writer_instance_id=$8 AND "freeze" IS NULL AND state->'activeOwner'->>'instanceId'=writer_instance_id AND state->'activeOwner'->>'epoch'=epoch::text AND state->'activeOwner'->>'state'='active' AND (state->'activeOwner'->'freeze' IS NULL OR state->'activeOwner'->'freeze'='null'::jsonb) FOR UPDATE`, [companyId,deliveryId,randomUUID(),'event_conflict',json({ event, existingDigest:existing[0].digest }),expected.epoch,expected.revision,expected.writerInstanceId]);
    return { status:quarantined.rowCount === 1 ? 'event_conflict' : 'stale_or_invalid_chain' };
  }
  return { status:'stale_or_invalid_chain' };
}
