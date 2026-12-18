import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { continuityKernel, schedulingKernel } from './trusted-pack-adapters.mjs';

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
  const result = await db.execute(`UPDATE ${table(db, 'graph_delivery_owner')} SET writer_instance_id=$5,epoch=epoch+1,revision=revision+1, state=jsonb_set(jsonb_set(state,'{activeOwner,instanceId}',to_jsonb($5::text)),'{activeOwner,epoch}',to_jsonb(epoch+1)) WHERE company_id=$1 AND delivery_id=$2 AND epoch=$3 AND revision=$4 AND writer_instance_id=$6 AND "freeze" IS NULL AND state->'activeOwner'->>'instanceId'=writer_instance_id AND state->'activeOwner'->>'epoch'=epoch::text AND state->'activeOwner'->>'state'='active' AND (state->'activeOwner'->'freeze' IS NULL OR state->'activeOwner'->'freeze'='null'::jsonb) AND NOT EXISTS (SELECT 1 FROM ${table(db, 'graph_cont_event')} e WHERE e.company_id=$1 AND e.delivery_id=$2 AND e.type IN ('owner.freeze','owner.thaw'))`, [companyId,deliveryId,expected.epoch,expected.revision,writerInstanceId,expected.writerInstanceId]);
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
  if (typeof event.type !== 'string' || event.type.startsWith('owner.') || event.type.startsWith('handoff.')) throw new Error('Continuity control event requires a dedicated operation');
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

const controlError = code => { const error = new Error(code); error.code = code; throw error; };
const same = (a,b) => schedulingKernel.canonical(a) === schedulingKernel.canonical(b);
export function graphHandoffAuthorityMessage(action, binding, owner, freeze) {
  const body = { action, projectId:binding.projectId, deliveryId:binding.deliveryId, handoffId:freeze.handoffId, freezeDigest:freeze.freezeDigest, materialsDigest:freeze.materialsDigest, frozenAuditReceiptDigest:freeze.frozenAuditReceiptDigest, receivingInstanceId:freeze.receivingInstanceId, epoch:owner.epoch, revision:owner.revision };
  return Buffer.from(`polyforge.handoff-owner/1\n${schedulingKernel.canonical(body)}`);
}

// The host constructs this factory from protected configuration, never command JSON.
export function createGraphHandoff({ db, companyId, binding, instancePrivateKey, ownerKeys, receiverTrust, receiverProofService, capacitySettlementService, verificationPolicy = {} }) {
  if (!db || !companyId || !binding?.projectId || !binding?.deliveryId || !binding?.deliveryKey || !instancePrivateKey || !Array.isArray(ownerKeys)) controlError('handoff_host_unavailable');
  const localInstance = continuityKernel.instanceId(createPublicKey(instancePrivateKey));
  const keys = structuredClone(ownerKeys);
  const handoffPolicy = Object.freeze({
    receiverTrust,
    verifyControl(action, receipt, owner, frozen) {
      const found = keys.filter(key => key.id === receipt?.keyId && key.kind === 'human' && key.roles?.includes('human-owner'));
      if (found.length !== 1 || typeof receipt?.signature !== 'string') return null;
      try {
        const key = found[0];
        return verify(null, graphHandoffAuthorityMessage(action, binding, owner, frozen), key.publicKey, Buffer.from(receipt.signature,'base64'))
          ? {id:key.id,kind:'human',roles:[...key.roles]} : null;
      } catch { return null; }
    },
    verifyReceiverProof(proof, frozen) {
      return continuityKernel.verifyRefusalProof(proof, frozen, receiverTrust).valid && !!proof.ledgerId && proof.decisionReceipt?.ledgerId === proof.ledgerId && proof.decisionReceipt?.freezeDigest === frozen.freezeDigest && same(proof.decisionReceipt?.freezeKey, frozen.freezeKey) && receiverProofService?.verifyDurableRefusal(proof, frozen) === true;
    },
  });
  const policy = Object.freeze({ ...verificationPolicy, handoffPolicy });
  const owners = table(db,'graph_delivery_owner'), eventsTable = table(db,'graph_cont_event'), scopes = table(db,'graph_capacity_scope'), entries = table(db,'graph_capacity_entry'), holds = table(db,'graph_capacity_resource_hold');
  async function load() {
    const owner = await readOwner(db,companyId,binding.deliveryId);
    if (!owner) controlError('delivery_missing');
    const events = await listEvents(db,companyId,binding.deliveryId);
    const state = continuityKernel.foldDelivery(events,binding,policy);
    const writer = state.delivery.writer;
    if (writer && (writer.instanceId !== owner.writerInstanceId || writer.epoch !== owner.epoch || writer.mode !== owner.state?.activeOwner?.state || (writer.mode === 'frozen' && (writer.revision !== owner.revision || !same(writer.freeze,owner.freeze))))) controlError('owner_projection_mismatch');
    return { owner, events, state };
  }
  async function capacityRevision() {
    const rows = await db.query(`SELECT revision FROM ${scopes} WHERE company_id=$1 AND scope_key=$2`,['00000000-0000-0000-0000-000000000000','instance']);
    const revision = Number(rows[0]?.revision);
    if (!rows.length || !fence(revision)) controlError('capacity_guard_missing');
    return revision;
  }
  async function assertCapacitySettled() {
    const rows = await db.query(`SELECT e.*,EXISTS (SELECT 1 FROM ${holds} h WHERE h.company_id=e.company_id AND h.entry_id=e.entry_id) AS has_holds FROM ${entries} e WHERE e.company_id=$1 AND e.delivery_key=$2 ORDER BY e.entry_id`,[companyId,binding.deliveryKey]);
    for (const row of rows) {
      if (row.state !== 'released' || row.has_holds || typeof capacitySettlementService?.verifySettlement !== 'function' || capacitySettlementService.verifySettlement(structuredClone(row)) !== true) controlError('capacity_unsettled');
    }
  }
  function checkReceiver(id) {
    const peer = receiverTrust?.[id];
    try {
      const key = peer?.publicKey?.type === 'public' ? peer.publicKey : createPublicKey(peer?.publicKey);
      const digest = `sha256:${createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex')}`;
      if (continuityKernel.instanceId(key) !== id || peer.spkiDigest !== digest || !fence(peer.ledgerHeadSeen?.seq) || (peer.ledgerHeadSeen.seq === 0 ? peer.ledgerHeadSeen.digest !== null : typeof peer.ledgerHeadSeen.digest !== 'string')) controlError('unknown_instance');
    } catch { controlError('unknown_instance'); }
  }
  async function insertControl(event, expected, projection, scopeRevision, frozen) {
    const result = await db.execute(`INSERT INTO ${eventsTable} (company_id,delivery_id,seq,event_id,type,epoch,actor,body,prev,digest,at,projection)
      SELECT $1,$2,$5,$6,$7,$3,$8::jsonb,$9::jsonb,$10,$11,$12,$13::jsonb
      FROM (SELECT revision FROM ${scopes} WHERE company_id=$15 AND scope_key='instance' AND revision=$16 FOR UPDATE) capacity_guard
      CROSS JOIN (SELECT company_id FROM ${owners} WHERE company_id=$1 AND delivery_id=$2 AND epoch=$3 AND revision=$4 AND writer_instance_id=$14 AND (($7='owner.freeze' AND "freeze" IS NULL AND state->'activeOwner'->>'state'='active') OR ($7='owner.thaw' AND "freeze"=$17::jsonb AND state->'activeOwner'->>'state'='frozen')) AND state->'activeOwner'->>'instanceId'=writer_instance_id AND state->'activeOwner'->>'epoch'=epoch::text FOR UPDATE) locked
      WHERE $5::bigint=COALESCE((SELECT MAX(seq)+1 FROM ${eventsTable} WHERE company_id=$1 AND delivery_id=$2),1)
       AND ($5::bigint=1 OR $10=(SELECT digest FROM ${eventsTable} WHERE company_id=$1 AND delivery_id=$2 AND seq=$5::bigint-1))
       AND ($7<>'owner.freeze' OR NOT EXISTS (SELECT 1 FROM ${entries} e WHERE e.company_id=$1 AND e.delivery_key=$18 AND (e.state<>'released' OR EXISTS (SELECT 1 FROM ${holds} h WHERE h.company_id=e.company_id AND h.entry_id=e.entry_id))))
      ON CONFLICT DO NOTHING`, [companyId,binding.deliveryId,expected.epoch,expected.revision,event.seq,event.eventId,event.type,json(event.actor),json(event.body),event.prev,event.digest,event.at,json(projection),localInstance,'00000000-0000-0000-0000-000000000000',scopeRevision,json(frozen),binding.deliveryKey]);
    return result.rowCount === 1;
  }
  async function freeze({ expected, receivingInstanceId, frozenAuditReceiptDigest, materialsDigest, authorization, eventId, at }) {
    if (!continuityKernel.isCanonicalEventTime(at) || typeof eventId !== 'string' || !eventId || typeof receivingInstanceId !== 'string' || !receivingInstanceId || typeof frozenAuditReceiptDigest !== 'string' || !frozenAuditReceiptDigest || typeof materialsDigest !== 'string' || !materialsDigest || !fence(expected?.epoch) || expected.epoch < 1 || !fence(expected?.revision)) controlError('invalid_handoff_request');
    const scopeRevision = await capacityRevision();
    const {owner,events,state} = await load();
    const last = events.at(-1);
    if (owner.freeze && owner.writerInstanceId === localInstance && last?.type === 'owner.freeze' && last.eventId === eventId && last.at === at && last.body.owner.epoch === expected.epoch && last.body.owner.revision === expected.revision && last.body.freeze.receivingInstanceId === receivingInstanceId && last.body.freeze.frozenAuditReceiptDigest === frozenAuditReceiptDigest && last.body.freeze.materialsDigest === materialsDigest && same(last.body.authorization,authorization)) return {status:'duplicate',owner,freeze:owner.freeze,event:last};
    if (owner.writerInstanceId !== localInstance || owner.epoch !== expected.epoch || owner.revision !== expected.revision || owner.freeze != null || owner.state?.activeOwner?.state !== 'active') controlError('stale_writer');
    checkReceiver(receivingInstanceId);
    if (Object.values(state.jobs).some(job=>!['receipted','cancelled','never_started_proved'].includes(job.state))) controlError('jobs_unsettled');
    if (Object.values(state.costs).some(cost=>cost.type==='cost.claimed')) controlError('cost_unsettled');
    await assertCapacitySettled();
    const old = { writerInstanceId:localInstance,epoch:owner.epoch,revision:owner.revision,state:'active',freeze:null };
    const frozen = continuityKernel.freezeHandoff(old,{instanceId:localInstance,epoch:owner.epoch,revision:owner.revision,projectId:binding.projectId,deliveryId:binding.deliveryId},receivingInstanceId,frozenAuditReceiptDigest,materialsDigest);
    if (state.handoff[frozen.handoffId]) controlError('reissue_forbidden');
    if (!handoffPolicy.verifyControl('freeze',authorization,old,frozen)) controlError('local_authority_required');
    const event = continuityKernel.createEvent({binding,events,eventId,type:'owner.freeze',epoch:owner.epoch,at,actor:{ref:localInstance,kind:'instance'},body:{owner:old,freeze:frozen,authorization}});
    const projection = continuityKernel.foldDelivery([...events,event],binding,policy);
    projection.activeOwner = {instanceId:localInstance,epoch:owner.epoch,state:'frozen',freeze:frozen};
    if (!await insertControl(event,expected,projection,scopeRevision,null)) controlError('stale_or_unsettled');
    return {status:'frozen',owner:await readOwner(db,companyId,binding.deliveryId),freeze:frozen,event};
  }
  async function thaw({ expected, proof, authorization, eventId, at }) {
    if (!continuityKernel.isCanonicalEventTime(at) || typeof eventId !== 'string' || !eventId || !fence(expected?.epoch) || expected.epoch < 1 || !fence(expected?.revision)) controlError('invalid_handoff_request');
    const scopeRevision = await capacityRevision();
    const {owner,events} = await load(); const last=events.at(-1);
    if (!owner.freeze && owner.writerInstanceId===localInstance && last?.type==='owner.thaw' && last.eventId===eventId && last.at===at && last.body.owner.epoch===expected.epoch && last.body.owner.revision===expected.revision && same(last.body.authorization,authorization) && same(last.body.proof,proof)) return {status:'duplicate',owner,event:last};
    if (owner.writerInstanceId!==localInstance || owner.epoch!==expected.epoch || owner.revision!==expected.revision || !owner.freeze || owner.state?.activeOwner?.state!=='frozen') controlError('stale_writer');
    const frozen=owner.freeze, old={writerInstanceId:localInstance,epoch:owner.epoch,revision:owner.revision,state:'frozen',freeze:frozen};
    const identity=handoffPolicy.verifyControl('thaw',authorization,old,frozen);
    const next=continuityKernel.thawHandoff(old,frozen,proof,receiverTrust,identity);
    if (!handoffPolicy.verifyReceiverProof(proof,frozen)) controlError('invalid_receiver_proof');
    const event=continuityKernel.createEvent({binding,events,eventId,type:'owner.thaw',epoch:owner.epoch,at,actor:{ref:localInstance,kind:'instance'},body:{owner:old,freeze:frozen,proof,authorization}});
    const projection=continuityKernel.foldDelivery([...events,event],binding,policy);
    projection.activeOwner={instanceId:localInstance,epoch:next.epoch,state:'active'};
    if (!await insertControl(event,expected,projection,scopeRevision,frozen)) controlError('stale_or_unsettled');
    return {status:'thawed',owner:await readOwner(db,companyId,binding.deliveryId),event};
  }
  return Object.freeze({freeze,thaw,read:load,policy});
}
