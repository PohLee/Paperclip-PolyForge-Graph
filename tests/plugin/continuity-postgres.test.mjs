import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createOwner, claimOwner, appendEvent, readOwner, listEvents } from '../../src/plugin/continuity-store.mjs';
import { createEvent, eventDigest, foldDelivery } from '../../../PolyForge-Stacks/shared/adlc/continuity/index.mjs';
import { createPostgresShadowDatabase } from '../helpers/postgres-shadow.mjs';
const migration = await readFile(new URL('../../migrations/035_continuity_owner_epoch.sql', import.meta.url), 'utf8');

test('PostgreSQL rejects handcrafted noncanonical timestamps before durable mutation', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId}=await createPostgresShadowDatabase(t,{full:true});
 const binding={projectId:'p',deliveryId:'timestamps'}, expected={epoch:1,revision:0,writerInstanceId:'a'};
 await createOwner(db,companyId,binding.deliveryId,'a',{activeOwner:{instanceId:'a',epoch:1,state:'active'}});
 const canonical=createEvent({binding,events:[],eventId:'start',type:'delivery.started',epoch:1,actor:{ref:'a'},body:{},at:'2026-12-13T01:00:00.000Z'});
 for (const at of ['2026-12-13T01:00:00Z','2026-12-13T02:00:00+01:00','not-a-date']) {
  const event={...canonical,at}; event.digest=eventDigest(event);
  const result=await appendEvent(db,companyId,binding.deliveryId,expected,event,binding).catch(()=>({status:'rejected'}));
  assert.notEqual(result.status,'appended',at);
  assert.deepEqual(await listEvents(db,companyId,binding.deliveryId),[]);
  assert.equal((await readOwner(db,companyId,binding.deliveryId)).revision,0);
 }
 assert.equal((await appendEvent(db,companyId,binding.deliveryId,expected,canonical,binding)).status,'appended');
 assert.equal(foldDelivery(await listEvents(db,companyId,binding.deliveryId),binding).head.digest,canonical.digest);
});

test('PostgreSQL cannot bypass reconciliation through an unknown job', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId}=await createPostgresShadowDatabase(t,{full:true});
 const binding={projectId:'p',deliveryId:'recovery'};
 await createOwner(db,companyId,binding.deliveryId,'a',{activeOwner:{instanceId:'a',epoch:1,state:'active'}});
 const steps=[
  ['job.intent_written',{operationId:'op',kind:'dispatch',subject:{sha:'a'},resources:[],evidenceDigests:['sha']}],
  ['job.blocked',{operationId:'op'}],['job.unknown',{operationId:'op'}],
  ['job.finished',{operationId:'op',proof:{operationId:'op',observedState:'finished',receiptRef:'forged'}}],
  ['job.verified',{operationId:'op'}],['job.receipted',{operationId:'op'}],
 ];
 let rejected=false;
 for (const [index,[type,body]] of steps.entries()) {
  const prior=await listEvents(db,companyId,binding.deliveryId),owner=await readOwner(db,companyId,binding.deliveryId);
  const event=createEvent({binding,events:prior,eventId:`recovery-${index}`,type,epoch:owner.epoch,actor:{ref:'a'},body,at:'2026-12-13T01:00:00.000Z'});
  const result=await appendEvent(db,companyId,binding.deliveryId,owner,event,binding).catch(()=>({status:'rejected'}));
  if(result.status!=='appended') {
   rejected=true;
   assert.deepEqual(await listEvents(db,companyId,binding.deliveryId),prior);
   assert.equal((await readOwner(db,companyId,binding.deliveryId)).revision,owner.revision);
   break;
  }
 }
 assert.equal(rejected,true,'a fabricated receipt must not become authoritative');
 assert.ok(!['finished','verified','receipted'].includes(foldDelivery(await listEvents(db,companyId,binding.deliveryId),binding).jobs.op.state));
});

test('PostgreSQL rejects invalid authoritative decisions and conflicting quota usage', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId}=await createPostgresShadowDatabase(t,{full:true});
 const binding={projectId:'p',deliveryId:'authoritative'};
 await createOwner(db,companyId,binding.deliveryId,'a',{activeOwner:{instanceId:'a',epoch:1,state:'active'}});
 const append=async(type,body,id)=>{
  const owner=await readOwner(db,companyId,binding.deliveryId), events=await listEvents(db,companyId,binding.deliveryId);
  const event=createEvent({binding,events,eventId:id,type,epoch:owner.epoch,actor:{ref:'a'},body,at:'2026-12-13T01:00:00.000Z'});
  return appendEvent(db,companyId,binding.deliveryId,owner,event,binding).catch(()=>({status:'rejected'}));
 };
 const row={schemaVersion:1,seq:1,eventId:'approval',decisionId:'D',atUtc:'2026-12-13T01:00:00.000Z',projectId:'p',deliveryId:binding.deliveryId,actorRef:'owner',role:'owner',action:'scope',status:'approved',authorityRef:'forged'};
 const bad=[['decision.approved',{decisionId:'D'}],['decision.approved',{row}],['pool.usage_recorded',{poolId:'a',entryRef:'e',usageKey:'cost',units:1,window:1}]];
 for(const [index,[type,body]] of bad.entries()){
  assert.notEqual((await append(type,body,`bad-${index}`)).status,'appended');
  assert.equal((await readOwner(db,companyId,binding.deliveryId)).revision,0);
  assert.deepEqual(await listEvents(db,companyId,binding.deliveryId),[]);
 }
 const usage={poolId:'a',entryRef:'e',usageKey:'cost',units:1,window:{start:'2026-12-13T00:00:00Z',end:'2026-12-13T05:00:00Z'}};
 assert.equal((await append('pool.usage_recorded',usage,'usage')).status,'appended');
 assert.notEqual((await append('pool.usage_recorded',{...usage,units:2},'conflict')).status,'appended');
 assert.equal((await readOwner(db,companyId,binding.deliveryId)).revision,1);
 assert.equal(foldDelivery(await listEvents(db,companyId,binding.deliveryId),binding).pools.a.usage[0].units,1);
});

test('PostgreSQL enforces persistent writer, epoch, revision and freeze fences', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {sql,db,namespace,companyId:company}=await createPostgresShadowDatabase(t,{full:true});
 const binding={projectId:'p',deliveryId:'d'}, a={epoch:1,revision:0,writerInstanceId:'a'};
 const initial={activeOwner:{instanceId:'a',epoch:1,state:'active'}};
 const make=(events,id,epoch)=>createEvent({binding,events,eventId:id,type:'delivery.started',epoch,actor:{ref:'a'},body:{},at:'2026-12-13T01:00:00Z'});
 const first=make([],'one',1);
 assert.equal(await createOwner(db,company,'d','a',initial),true);
 assert.equal((await appendEvent(db,company,'d',a,first,binding)).status,'appended');
 const persisted = await listEvents(db,company,'d');
 assert.equal(persisted[0].at,'2026-12-13T01:00:00.000Z');
 assert.equal(foldDelivery(persisted,binding).head.digest,first.digest);
 assert.equal((await appendEvent(db,company,'d',a,first,binding)).status,'duplicate');
 const conflicting=createEvent({binding,events:[],eventId:'one',type:'delivery.started',epoch:1,actor:{ref:'a'},body:{changed:true},at:'2026-12-13T01:00:00Z'});
 assert.equal((await appendEvent(db,company,'d',a,conflicting,binding)).status,'stale_or_invalid_chain');
 const quarantine=await sql.unsafe(`SELECT COUNT(*)::int AS count FROM ${namespace}.graph_cont_quarantine WHERE company_id=$1`,[company]);
 assert.equal(quarantine[0].count,0,'a stale caller cannot write quarantine');
 const claims=await Promise.all(['b','c'].map(id=>claimOwner(db,company,'d',{...a,revision:1,authorizeTakeover:()=>true},id)));
 assert.equal(claims.filter(Boolean).length,1);
 const owner=await readOwner(db,company,'d'), next=make([first],'two',2), expected={epoch:2,revision:2,writerInstanceId:owner.writerInstanceId};
 assert.equal((await appendEvent(db,company,'d',{...expected,writerInstanceId:'a'},next,binding)).status,'stale_or_invalid_chain');
 await sql.unsafe(`UPDATE ${namespace}.graph_delivery_owner SET "freeze"='{}'::jsonb WHERE company_id=$1`,[company]);
 assert.equal((await appendEvent(db,company,'d',expected,next,binding)).status,'stale_or_invalid_chain');
 assert.equal(await claimOwner(db,company,'d',{...expected,authorizeTakeover:()=>true},'z'),false);
 await sql.unsafe(`UPDATE ${namespace}.graph_delivery_owner SET "freeze"=NULL,state=jsonb_set(state,'{activeOwner,instanceId}','"intruder"'::jsonb) WHERE company_id=$1`,[company]);
 assert.equal((await appendEvent(db,company,'d',expected,next,binding)).status,'stale_or_invalid_chain');
 assert.equal(await claimOwner(db,company,'d',{...expected,authorizeTakeover:()=>true},'z'),false);
});
test('migration 035 upgrades valid epoch-zero owner and refuses invalid legacy ownership', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {sql,namespace:ns}=await createPostgresShadowDatabase(t);
 await sql.unsafe(`CREATE TABLE ${ns}.graph_delivery_owner(company_id uuid NOT NULL,delivery_id text NOT NULL,writer_instance_id text NOT NULL,epoch bigint NOT NULL,revision bigint NOT NULL,state jsonb NOT NULL,"freeze" jsonb)`);
 const id=randomUUID();
 await sql.unsafe(`INSERT INTO ${ns}.graph_delivery_owner VALUES ($1,'d','a',0,0,$2::jsonb,NULL)`,[id,JSON.stringify({activeOwner:{instanceId:'a',epoch:0,state:'active'}})]);
 await sql.unsafe(migration.replaceAll('plugin_polyforge_graph_ff7d84e8bb',ns));
 const rows=await sql.unsafe(`SELECT epoch,state FROM ${ns}.graph_delivery_owner`);assert.equal(Number(rows[0].epoch),1);assert.equal(rows[0].state.activeOwner.epoch,1);
 await sql.unsafe(`ALTER TABLE ${ns}.graph_delivery_owner DROP CONSTRAINT graph_delivery_owner_epoch_check`);
 await sql.unsafe(`UPDATE ${ns}.graph_delivery_owner SET epoch=0,state='{}'::jsonb`);
 await assert.rejects(sql.unsafe(migration.replaceAll('plugin_polyforge_graph_ff7d84e8bb',ns)),/invalid legacy continuity ownership/);
});
