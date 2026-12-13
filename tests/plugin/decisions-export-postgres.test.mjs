import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresShadowDatabase, postgresShadowAvailable } from '../helpers/postgres-shadow.mjs';
import { createGraphContinuityHost, createGraphDecisionExports } from '../../src/plugin/decisions-export.mjs';
import { createOwner, readOwner, listEvents } from '../../src/plugin/continuity-store.mjs';
import { continuityKernel as continuity } from '../../src/plugin/trusted-pack-adapters.mjs';

const at='2026-12-14T00:00:00.000Z';
async function fixture(t) {
  const pg=await createPostgresShadowDatabase(t,{full:true});
  const binding={projectId:'p',deliveryId:'decisions'},writerInstanceId='writer';
  await createOwner(pg.db,pg.companyId,binding.deliveryId,writerInstanceId,{activeOwner:{instanceId:writerInstanceId,epoch:1,state:'active'}});
  const accessService={
    ownerPrincipal:async()=>({id:'owner',kind:'human',audience:'owner',roles:['human-owner']}),
    authenticate:async context=>['owner','reviewer','blind'].includes(context) ? {id:context,kind:context==='owner'?'human':'agent',audience:context,roles:context==='owner'?['human-owner']:[]} : null,
    filterDigest:principal=>`policy-v1:${principal.audience}`,
    canView:(principal,_row,field)=>principal.audience==='owner' || field!=='reason',
  };
  const service=createGraphDecisionExports({...pg,binding,writerInstanceId,accessService});
  const host=createGraphContinuityHost({...pg,binding,writerInstanceId,exportService:service});
  const row={schemaVersion:1,seq:1,eventId:'decision-1',decisionId:'D1',atUtc:at,projectId:'p',deliveryId:binding.deliveryId,
    actorRef:'writer',role:'agent',action:'sequence',status:'proposed',choice:'safe',reason:'restricted-details'};
  const event=continuity.createEvent({binding,events:[],eventId:'event-1',type:'decision.recorded',epoch:1,actor:{ref:'writer'},body:{row},at});
  return {...pg,binding,writerInstanceId,accessService,service,host,event};
}
const options={skip:!postgresShadowAvailable};

test('Graph commit automatically publishes private TSV and current filtered views',options,async t=>{
  const f=await fixture(t),expected={epoch:1,revision:0};
  const result=await f.host.append(expected,f.event);
  assert.equal(result.status,'appended');assert.equal(result.exportStatus.status,'in_sync');
  const current={epoch:1,revision:1};
  const owner=await f.service.view(current,'owner');
  assert.equal(owner.status,'in_sync');assert.match(owner.bytes,/restricted-details/);
  const reviewer=await f.service.view(current,'reviewer');
  assert.equal(reviewer.status,'in_sync');assert.doesNotMatch(reviewer.bytes,/restricted-details/);assert.match(reviewer.bytes,/redacted/);
  assert.equal(reviewer.sidecar.decisionChainDigest,null);
  await assert.rejects(f.service.view(current,'blind'),/access_required/);
  await assert.rejects(f.service.view(current,'unknown'),/access_required/);
  assert.equal((await f.host.append(current,f.event)).status,'duplicate');
  assert.equal((await listEvents(f.db,f.companyId,f.binding.deliveryId)).length,1);
});

test('Graph detects altered export and current policy changes without replaying actions',options,async t=>{
  const f=await fixture(t);await f.host.append({epoch:1,revision:0},f.event);
  const current={epoch:1,revision:1};
  await f.sql.unsafe(`UPDATE ${f.namespace}.graph_cont_export SET bytes=bytes || 'tampered'`);
  assert.equal((await f.service.view(current,'owner')).status,'out_of_sync');
  assert.equal((await f.service.publish(current)).status,'out_of_sync');
  await assert.rejects(f.service.recover(current,'reviewer'),/access_required/);
  assert.equal((await f.service.recover(current,'owner')).status,'in_sync');
  assert.match((await f.service.view(current,'owner')).bytes,/restricted-details/);
  const history=await f.sql.unsafe(`SELECT record FROM ${f.namespace}.graph_cont_export_quarantine ORDER BY seq`);
  assert.ok(history.some(row=>row.record.bytes.endsWith('tampered')));
  f.accessService.filterDigest=principal=>`policy-v2:${principal.audience}`;
  f.accessService.canView=(_principal,_row,field)=>field!=='reason';
  assert.equal((await f.service.publish(current)).status,'in_sync');
  assert.doesNotMatch((await f.service.view(current,'owner')).bytes,/restricted-details/);
  assert.equal((await listEvents(f.db,f.companyId,f.binding.deliveryId)).length,1);
});

test('Graph stale and frozen writers cannot publish or read a later owner projection',options,async t=>{
  const f=await fixture(t);await f.host.append({epoch:1,revision:0},f.event);
  await assert.rejects(f.service.publish({epoch:1,revision:0}),/stale_writer/);
  await f.sql.unsafe(`UPDATE ${f.namespace}.graph_delivery_owner SET writer_instance_id='replacement',epoch=2,state=jsonb_set(jsonb_set(state,'{activeOwner,instanceId}','"replacement"'),'{activeOwner,epoch}','2') WHERE company_id=$1`,[f.companyId]);
  await assert.rejects(f.service.publish({epoch:2,revision:1}),/stale_writer/);
  await assert.rejects(f.service.view({epoch:2,revision:1},'owner'),/stale_writer/);
  assert.equal((await readOwner(f.db,f.companyId,f.binding.deliveryId)).writerInstanceId,'replacement');
});

test('Graph export failure stays separate from a committed append result',options,async t=>{
  const f=await fixture(t);
  const host=createGraphContinuityHost({...f,exportService:{async publish(){throw new Error('storage unavailable');}}});
  const result=await host.append({epoch:1,revision:0},f.event);
  assert.equal(result.status,'appended');assert.equal(result.exportStatus.status,'out_of_sync');
  assert.equal((await listEvents(f.db,f.companyId,f.binding.deliveryId)).length,1);
  assert.equal((await f.service.publish({epoch:1,revision:1})).status,'in_sync');
});
