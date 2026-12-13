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
  const result = await db.execute(`INSERT INTO ${table(db, 'graph_delivery_owner')} (company_id,delivery_id,writer_instance_id,epoch,revision,state) VALUES ($1,$2,$3,0,0,$4::jsonb) ON CONFLICT DO NOTHING`, [companyId,deliveryId,writerInstanceId,json(state)]);
  return result.rowCount === 1;
}
export async function readOwner(db, companyId, deliveryId) {
  const rows = await db.query(`SELECT writer_instance_id,epoch,revision,state,freeze FROM ${table(db, 'graph_delivery_owner')} WHERE company_id=$1 AND delivery_id=$2`, [companyId,deliveryId]);
  if (!rows[0]) return null;
  const row = rows[0], epoch = Number(row.epoch), revision = Number(row.revision);
  if (!fence(epoch) || !fence(revision)) throw new Error('Invalid continuity fence');
  return { writerInstanceId: row.writer_instance_id, epoch, revision, state: parse(row.state), freeze: parse(row.freeze) };
}
export async function claimOwner(db, companyId, deliveryId, expected, writerInstanceId, state, freeze = null) {
  if (!fence(expected?.epoch) || !fence(expected?.revision)) throw new Error('Invalid continuity fence');
  const result = await db.execute(`UPDATE ${table(db, 'graph_delivery_owner')} SET writer_instance_id=$5,epoch=epoch+1,revision=revision+1,state=$6::jsonb,freeze=$7::jsonb WHERE company_id=$1 AND delivery_id=$2 AND epoch=$3 AND revision=$4`, [companyId,deliveryId,expected.epoch,expected.revision,writerInstanceId,json(state),json(freeze)]);
  return result.rowCount === 1;
}
export async function listEvents(db, companyId, deliveryId) {
  const rows = await db.query(`SELECT seq,event_id,type,epoch,actor,body,prev,digest,at FROM ${table(db, 'graph_cont_event')} WHERE company_id=$1 AND delivery_id=$2 ORDER BY seq`, [companyId,deliveryId]);
  return rows.map(row => ({ schema:'polyforge.continuity-event/1', seq:Number(row.seq), eventId:row.event_id, type:row.type, deliveryId, epoch:Number(row.epoch), actor:parse(row.actor), body:parse(row.body), prev:row.prev, digest:row.digest, at:row.at instanceof Date ? row.at.toISOString() : row.at }));
}

// Reconciliation is a read-only preview over the verified durable event chain.
export async function previewContinuityReconciliation(db, companyId, binding, options = {}) {
  const events = await listEvents(db, companyId, binding.deliveryId);
  const state = continuityKernel.foldDelivery(events, binding);
  return continuityKernel.previewReconciliation({ state, observations: options.observations,
    limits: options.limits, now: options.now });
}

// All writes in this operation are single SQL statements. The event insert locks
// and checks the owner; its trigger atomically advances the projection.
export async function appendEvent(db, companyId, deliveryId, expected, event, projection) {
  if (!fence(expected?.epoch) || !fence(expected?.revision) || event.epoch !== expected.epoch || event.deliveryId !== deliveryId || !Number.isSafeInteger(event.seq) || event.seq < 1 || !event.eventId || !event.digest || !event.prev) throw new Error('Invalid continuity event or fence');
  const events = table(db, 'graph_cont_event'), owners = table(db, 'graph_delivery_owner');
  const result = await db.execute(`INSERT INTO ${events} (company_id,delivery_id,seq,event_id,type,epoch,actor,body,prev,digest,at,projection)
    SELECT $1,$2,$5,$6,$7,$3,$8::jsonb,$9::jsonb,$10,$11,$12,$13::jsonb FROM
    (SELECT company_id FROM ${owners} WHERE company_id=$1 AND delivery_id=$2 AND epoch=$3 AND revision=$4 FOR UPDATE) locked
    WHERE $5::bigint=COALESCE((SELECT MAX(seq)+1 FROM ${events} WHERE company_id=$1 AND delivery_id=$2),1)
      AND ($5::bigint=1 OR $10=(SELECT digest FROM ${events} WHERE company_id=$1 AND delivery_id=$2 AND seq=$5::bigint-1))
    ON CONFLICT DO NOTHING`, [companyId,deliveryId,expected.epoch,expected.revision,event.seq,event.eventId,event.type,json(event.actor),json(event.body),event.prev,event.digest,event.at,json(projection)]);
  if (result.rowCount === 1) return { status:'appended' };
  const existing = await db.query(`SELECT digest FROM ${events} WHERE company_id=$1 AND delivery_id=$2 AND event_id=$3`, [companyId,deliveryId,event.eventId]);
  if (existing[0]?.digest === event.digest) return { status:'duplicate' };
  if (existing[0]) {
    await db.execute(`INSERT INTO ${table(db, 'graph_cont_quarantine')} (company_id,delivery_id,quarantine_id,reason,record) VALUES ($1,$2,$3,$4,$5::jsonb)`, [companyId,deliveryId,randomUUID(),'event_conflict',json({ event, existingDigest:existing[0].digest })]);
    return { status:'event_conflict' };
  }
  return { status:'stale_or_invalid_chain' };
}
