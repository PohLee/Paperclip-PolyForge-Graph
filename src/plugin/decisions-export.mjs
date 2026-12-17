import { continuityKernel as continuity } from './trusted-pack-adapters.mjs';
import { readOwner, listEvents, appendEvent } from './continuity-store.mjs';
import { schedulingTable } from './scheduling-store.mjs';

const fail = code => { const error = new Error(code); error.code = code; throw error; };
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;

// Factory inputs are protected host services. No worker route accepts access
// functions or binding/owner identity from submitted command JSON.
export function createGraphDecisionExports({ db, companyId, binding, writerInstanceId, accessService, policy = {} }) {
  if (!db || !companyId || !binding?.projectId || !binding.deliveryId || !writerInstanceId ||
      ['authenticate','ownerPrincipal','canView','filterDigest'].some(key => typeof accessService?.[key] !== 'function')) fail('export_host_unavailable');
  const exportsTable = schedulingTable(db, 'graph_cont_export');
  const owners = schedulingTable(db, 'graph_delivery_owner');
  async function checkOwner(expected) {
    const owner = await readOwner(db, companyId, binding.deliveryId);
    const active = owner?.state?.activeOwner;
    if (!owner || owner.writerInstanceId !== writerInstanceId || owner.epoch !== expected?.epoch || owner.revision !== expected?.revision ||
        owner.freeze != null || active?.instanceId !== writerInstanceId || active.epoch !== owner.epoch || active.state !== 'active' || active.freeze != null) fail('stale_writer');
    return owner;
  }
  async function load(expected) {
    const owner = await checkOwner(expected);
    const events = await listEvents(db, companyId, binding.deliveryId);
    const state = continuity.foldDelivery(events, binding, policy);
    await checkOwner(expected);
    return { owner, events, state };
  }
  async function ownerScope() {
    const principal = await accessService.ownerPrincipal();
    if (!principal?.id || principal.kind !== 'human' || principal.audience !== 'owner' || !principal.roles?.includes('human-owner')) fail('access_required');
    const filterDigest = accessService.filterDigest(principal);
    if (typeof filterDigest !== 'string' || !filterDigest) fail('access_required');
    return { principal, scope: { kind:'owner', audience:'owner', filterDigest } };
  }
  function projection(snapshot, principal, scope, generatedAt) {
    return continuity.buildExport(snapshot.state.decisionHistory, { deliveryId:binding.deliveryId, scope,
      decisionChainDigest:continuity.decisionChain(snapshot.events).decisionChainDigest, generatedAt,
      canView:(_audience,row,field) => accessService.canView(principal,row,field) === true });
  }
  async function stored(expected, filterDigest) {
    const rows = await db.query(`SELECT writer_instance_id,event_head,bytes,sidecar FROM ${exportsTable}
      WHERE company_id=$1 AND delivery_id=$2 AND epoch=$3 AND revision=$4 AND filter_digest=$5`,
    [companyId,binding.deliveryId,expected.epoch,expected.revision,filterDigest]);
    return rows[0] ? { ...rows[0], sidecar:parse(rows[0].sidecar) } : null;
  }
  function verified(row, snapshot, owner) {
    if (!row || row.writer_instance_id !== writerInstanceId || row.event_head !== snapshot.state.head.digest) return false;
    const rebuilt = projection(snapshot,owner.principal,owner.scope,row.sidecar?.generatedAt);
    return continuity.verifyExport(row.bytes,row.sidecar,rebuilt).status === 'in_sync';
  }
  async function publish(expected) {
    const snapshot = await load(expected), owner = await ownerScope();
    const previous = await stored(expected,owner.scope.filterDigest);
    if (previous) {
      const status = verified(previous,snapshot,owner) ? 'in_sync' : 'out_of_sync';
      await checkOwner(expected);
      return { status, revision:expected.revision };
    }
    const output = projection(snapshot,owner.principal,owner.scope,new Date().toISOString());
    const result = await db.execute(`INSERT INTO ${exportsTable}
      (company_id,delivery_id,epoch,revision,filter_digest,writer_instance_id,event_head,bytes,sidecar)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb FROM ${owners}
      WHERE company_id=$1 AND delivery_id=$2 AND epoch=$3 AND revision=$4 AND writer_instance_id=$6 AND "freeze" IS NULL
        AND state->'activeOwner'->>'instanceId'=$6 AND state->'activeOwner'->>'epoch'=epoch::text
        AND state->'activeOwner'->>'state'='active' AND (state->'activeOwner'->'freeze' IS NULL OR state->'activeOwner'->'freeze'='null'::jsonb)
      FOR UPDATE ON CONFLICT DO NOTHING`,
    [companyId,binding.deliveryId,expected.epoch,expected.revision,owner.scope.filterDigest,writerInstanceId,snapshot.state.head.digest,output.bytes,JSON.stringify(output.sidecar)]);
    await checkOwner(expected);
    if (result.rowCount !== 1) {
      const concurrent = await stored(expected,owner.scope.filterDigest);
      return { status:verified(concurrent,snapshot,owner) ? 'in_sync' : 'out_of_sync', revision:expected.revision };
    }
    return { status:'in_sync', revision:expected.revision };
  }
  async function view(expected, nativeContext) {
    const snapshot = await load(expected), viewer = await accessService.authenticate(nativeContext);
    if (!viewer?.id || !viewer.audience || viewer.audience === 'blind' || viewer.audience === 'owner' &&
        (viewer.kind !== 'human' || !viewer.roles?.includes('human-owner'))) fail('access_required');
    const owner = await ownerScope(), row = await stored(expected,owner.scope.filterDigest);
    if (!verified(row,snapshot,owner)) return { status:'out_of_sync', reason:row ? 'export_mismatch' : 'export_missing' };
    const filterDigest = accessService.filterDigest(viewer);
    if (typeof filterDigest !== 'string' || !filterDigest) fail('access_required');
    const scope = { kind:viewer.audience === 'owner' ? 'owner' : 'filtered', audience:viewer.audience, filterDigest };
    const output = projection(snapshot,viewer,scope,new Date().toISOString());
    await checkOwner(expected);
    return { status:'in_sync', bytes:output.bytes, sidecar:output.sidecar };
  }
  async function recover(expected,nativeContext) {
    const viewer = await accessService.authenticate(nativeContext);
    if (!viewer?.id || viewer.kind !== 'human' || viewer.audience !== 'owner' || !viewer.roles?.includes('human-owner')) fail('access_required');
    const snapshot = await load(expected), owner = await ownerScope(), row = await stored(expected,owner.scope.filterDigest);
    if (!row || verified(row,snapshot,owner)) return publish(expected);
    const output = projection(snapshot,owner.principal,owner.scope,new Date().toISOString());
    // The trigger preserves the replaced projection in the private quarantine
    // table within this same statement. No decision or execution is replayed.
    const result = await db.execute(`UPDATE ${exportsTable} e SET bytes=$7,sidecar=$8::jsonb,event_head=$9,generation=e.generation+1
      FROM (SELECT company_id,delivery_id FROM ${owners}
        WHERE company_id=$1 AND delivery_id=$2 AND epoch=$3 AND revision=$4 AND writer_instance_id=$6 AND "freeze" IS NULL
        AND state->'activeOwner'->>'instanceId'=$6 AND state->'activeOwner'->>'epoch'=epoch::text AND state->'activeOwner'->>'state'='active'
        AND (state->'activeOwner'->'freeze' IS NULL OR state->'activeOwner'->'freeze'='null'::jsonb) FOR UPDATE) o
      WHERE e.company_id=o.company_id AND e.delivery_id=o.delivery_id AND e.epoch=$3 AND e.revision=$4 AND e.filter_digest=$5`,
    [companyId,binding.deliveryId,expected.epoch,expected.revision,owner.scope.filterDigest,writerInstanceId,output.bytes,JSON.stringify(output.sidecar),snapshot.state.head.digest]);
    await checkOwner(expected);
    return {status:result.rowCount === 1 ? 'in_sync' : 'out_of_sync',revision:expected.revision};
  }
  return Object.freeze({ publish, view, recover });
}

// Export failure is a separate outcome after the event commit. A caller must
// not repeat an already committed material action because its projection failed.
export function createGraphContinuityHost({ db, companyId, binding, writerInstanceId, exportService, policy = {} }) {
  return Object.freeze({ async append(expected,event) {
    const result = await appendEvent(db,companyId,binding.deliveryId,{...expected,writerInstanceId},event,binding,policy);
    if (!['appended','duplicate'].includes(result.status)) return result;
    let exportStatus;
    try {
      const owner = await readOwner(db,companyId,binding.deliveryId);
      exportStatus = typeof exportService?.publish === 'function' ? await exportService.publish({epoch:owner.epoch,revision:owner.revision})
        : {status:'unavailable',reason:'export_host_unavailable'};
      if (!exportStatus || !['in_sync','out_of_sync','unavailable'].includes(exportStatus.status)) exportStatus={status:'out_of_sync',reason:'invalid_export_service'};
    } catch (error) { exportStatus={status:'out_of_sync',reason:error.code ?? 'export_failed'}; }
    return { ...result, exportStatus };
  } });
}
