import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresShadowDatabase } from '../helpers/postgres-shadow.mjs';
import { capacityGuardsForEntries, readCapacityGuards, insertCapacityGroup } from '../../src/plugin/scheduling-store.mjs';

test('capacity group CAS and duplicate errors are atomic in PostgreSQL', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t => {
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const entry=id=>({company_id:companyId,entry_id:id,delivery_key:'d',project_id:'p',role_class:'development',pool_id:'pool',resources:[],execution_id:id,reserved_at:'2026-12-13T00:00:00Z',request:{},scopes:[]});
 const scope=capacityGuardsForEntries([entry('sample')]);
 const guards=await readCapacityGuards(db,scope);
 assert.equal(await insertCapacityGroup(db,[entry('a')],guards),true);
 assert.equal(await insertCapacityGroup(db,[entry('stale')],guards),false);
 const fresh=await readCapacityGuards(db,scope);
 await assert.rejects(insertCapacityGroup(db,[entry('b'),entry('a')],fresh), error=>error.code==='23505');
 await assert.rejects(insertCapacityGroup(db,[entry('b'),{...entry('c'),execution_id:'a'}],fresh), error=>error.code==='23505');
 const rows=await sql.unsafe(`SELECT entry_id FROM ${namespace}.graph_capacity_entry ORDER BY entry_id`);
 assert.deepEqual(rows.map(r=>r.entry_id),['a']);
});

test('concurrent stale snapshots allow one capacity write and release invalidates revisions', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t => {
 const {db,companyId,sql,namespace,independentDatabase}=await createPostgresShadowDatabase(t,{full:true});
 const entry=id=>({company_id:companyId,entry_id:id,delivery_key:'d',project_id:'p',role_class:'development',pool_id:'pool',resources:[],execution_id:id,reserved_at:'2026-12-13T00:00:00Z',request:{},scopes:[]});
 const scope=capacityGuardsForEntries([entry('sample')]);
 const guards=await readCapacityGuards(db,scope);
 const results=await Promise.all(Array.from({length:8},(_,i)=>insertCapacityGroup(independentDatabase(),[entry(`entry-${i}`)],guards)));
 assert.equal(results.filter(Boolean).length,1);
 const before=await readCapacityGuards(db,scope);
 await sql.unsafe(`UPDATE ${namespace}.graph_capacity_entry SET state='released'`);
 assert.equal(await insertCapacityGroup(db,[entry('after')],before),false);
 assert.equal(await insertCapacityGroup(db,[entry('after')],await readCapacityGuards(db,scope)),true);
});

import { createCapacityService } from '../../src/plugin/capacity-service.mjs';
import { createCapacityFacts } from '../../src/plugin/capacity-facts.mjs';
import { writeDelivery, insertPolicy, setPolicyHead, getPool, writePool } from '../../src/plugin/scheduling-store.mjs';
import { createOwner } from '../../src/plugin/continuity-store.mjs';
import { pack } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import { sha256 } from '../../../PolyForge-Stacks/shared/adlc/scheduling/canonical.mjs';

async function setupAdmission(db, companyId, requests, poolCap=1, nativeBinding, approvedPlan, options={}) {
 const pin={packId:'adlc',packVersion:'1.1.0',graphId:'implementation',graphVersion:'0.2.0',graphDigest:'sha256:fa243a6977aa88fe5a6b527f2c4656fb18e6f376dc4bf090bb88231b0aad5382'};
 const plan=approvedPlan ?? {tickets:[{id:'T1',deliverable:'feature',owner:'dev',risk:'low',verification:'test',blockers:[],review:{scope:'ticket',seats:3}}]};
 const digest=sha256(plan);
 const doc={projectId:'p',requests,plan,approvedPlan:{revision:1,digest,baselineDigest:digest},pin,proposalPack:pack,projectConfig:{},deliveryLimits:{}};
 await writeDelivery(db,companyId,'d',null,doc);
 await createOwner(db,companyId,'d','instance',{activeOwner:{instanceId:'instance',epoch:1,state:'active'}});
 await insertPolicy(db,companyId,'project','p',1,{maxAgentsPerProject:5,maxAgentsPerProvider:5,maxStartsPerPoolPerMinute:20,costEstimate:{'other-ready':1}},'digest','owner');
 await setPolicyHead(db,companyId,'project','p',1);
 await writePool(db,'pool',null,{maxAgents:poolCap},{observations:[{source:'provider',unit:'tokens',value:100,total:100,observedAt:new Date().toISOString(),ttlMs:3600000}]});
 const nativeReader={async authorize(){return true;},async verifyLegacyExclusion(){return true;},async readFacts(_ctx,{requests:items}) {return Object.fromEntries(items.map(r=>[r.requestId,{impact:{ticketId:r.ticketId,planDigest:digest,risk:'low'},completedIds:[],promotedIds:[],accessibleIds:[],activeTickets:[],seat:{requestId:r.requestId,planDigest:digest,graphDigest:pin.graphDigest,status:'available'},...(nativeBinding ? {binding:nativeBinding(r,digest,pin)} : {}), ...(options.nativeFacts ? options.nativeFacts(r) : {})}]));}};
 const facts=createCapacityFacts({ctx:{db},nativeReader,companyId,projectId:'p',deliveryKey:'d',actor:{id:'lead'},instanceId:'instance'});
 return createCapacityService({db,facts,verifyExecutionProof:options.verifyExecutionProof});
}
const request=(id,extra={})=>({requestId:id,ticketId:'T1',projectId:'p',deliveryKey:'d',role:'development',pool:'pool',resources:[],...extra});

test('protected fact admission reserves a group, preserves commitment and retries idempotently', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const service=await setupAdmission(db,companyId,[request('a',{groupId:'g',groupSize:2}),request('b',{groupId:'g',groupSize:2})],2);
 const first=await service.admit({requestId:'a',eligibility:{trusted:true}});
 assert.equal(first.admitted,true,JSON.stringify(first));
 assert.equal((await service.admit({requestId:'a'})).idempotent,true);
 const rows=await sql.unsafe(`SELECT entry_id,commitment FROM ${namespace}.graph_capacity_entry ORDER BY entry_id`);
 assert.deepEqual(rows.map(r=>r.entry_id),['a','b']);
 assert.equal(rows[0].commitment.outstanding,true);
 assert.equal(rows[0].commitment.amount,1);
});

test('protected fact admission refuses an entire coupled group under a single slot', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const service=await setupAdmission(db,companyId,[request('a',{groupId:'g',groupSize:2}),request('b',{groupId:'g',groupSize:2})],1);
 const result=await service.admit({requestId:'a'});
 assert.equal(result.admitted,false);
 assert.equal(Number((await sql.unsafe(`SELECT count(*) n FROM ${namespace}.graph_capacity_entry`))[0].n),0);
});

test('eight service admissions compete for one shared pool slot', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const service=await setupAdmission(db,companyId,Array.from({length:8},(_,i)=>request(`r${i}`)));
 const results=await Promise.all(Array.from({length:8},(_,i)=>service.admit({requestId:`r${i}`})));
 assert.equal(results.filter(r=>r.admitted).length,1,JSON.stringify(results));
 assert.equal(Number((await sql.unsafe(`SELECT count(*) n FROM ${namespace}.graph_capacity_entry`))[0].n),1);
});

test('companies share pool capacity and released commitments remain durable', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,otherCompanyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const first=await setupAdmission(db,companyId,[request('a')]);
 const second=await setupAdmission(db,otherCompanyId,[request('b')]);
 assert.equal((await first.admit({requestId:'a'})).admitted,true);
 assert.equal((await second.admit({requestId:'b'})).admitted,false);
 await sql.unsafe(`UPDATE ${namespace}.graph_capacity_entry SET state='released',released_at=now(),release_cause='exit_confirmed' WHERE company_id=$1`,[companyId]);
 const stored=await sql.unsafe(`SELECT commitment FROM ${namespace}.graph_capacity_entry WHERE company_id=$1`,[companyId]);
 assert.equal(stored[0].commitment.outstanding,true);
 const after=await second.admit({requestId:'b'});
 assert.equal(after.admitted,true,JSON.stringify(after));
 const commitments=await sql.unsafe(`SELECT commitment FROM ${namespace}.graph_capacity_entry`);
 assert.equal(commitments.length,2);
 assert.ok(commitments.every(row=>row.commitment.outstanding));
});

test('admission resnapshots a stale revision and bounds repeated conflicts', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const shadow=await createPostgresShadowDatabase(t,{full:true});
 const {db,companyId,sql,namespace}=shadow;
 let conflicts=0, writes=0;
 const wrapped={...db,async execute(statement,parameters){
  if (statement.startsWith(`INSERT INTO ${namespace}.graph_capacity_entry`) && conflicts>0) {
   conflicts--; writes++;
   await sql.unsafe(`UPDATE ${namespace}.graph_pool SET revision=revision+1 WHERE pool_id='pool'`);
  }
  return db.execute(statement,parameters);
 }};
 const service=await setupAdmission(wrapped,companyId,[request('a'),request('b')],2);
 conflicts=1;
 assert.equal((await service.admit({requestId:'a'})).admitted,true);
 assert.equal(writes,1);
 conflicts=20; writes=0;
 const result=await service.admit({requestId:'b'});
 assert.equal(result.refusal.code,'admission_conflict');
 assert.equal(writes,8);
 assert.equal(Number((await sql.unsafe(`SELECT count(*) n FROM ${namespace}.graph_capacity_entry`))[0].n),1);
});

test('serialized eligibility cannot replace a protected fact service', async()=>{
 const service=createCapacityService({db:{namespace:'plugin_test'}});
 const result=await service.admit({requestId:'a',facts:{trusted:true},eligibility:{a:{trusted:true}}});
 assert.equal(result.refusal.code,'policy_unverifiable');
});

test('preexisting group member cannot lead to a partial service admission', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const group=[request('a',{groupId:'g',groupSize:2}),request('b',{groupId:'g',groupSize:2})];
 const service=await setupAdmission(db,companyId,group,2);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_capacity_entry (company_id,entry_id,delivery_key,project_id,role_class,pool_id,resources,state,reserved_at,request) VALUES ($1,'a','d','p','development','pool','[]','reserved',now(),'{}')`,[companyId]);
 assert.equal((await service.admit({requestId:'b'})).refusal.code,'admission_conflict');
 const rows=await sql.unsafe(`SELECT entry_id FROM ${namespace}.graph_capacity_entry`);
 assert.deepEqual(rows.map(r=>r.entry_id),['a']);
});

test('in-flight reservation retains start-rate capacity even after its reservation time ages', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const service=await setupAdmission(db,companyId,[request('a'),request('b')],3);
 await sql.unsafe(`UPDATE ${namespace}.graph_sched_policy SET policy=jsonb_set(policy,'{maxStartsPerPoolPerMinute}','1')`);
 assert.equal((await service.admit({requestId:'a'})).admitted,true);
 await sql.unsafe(`UPDATE ${namespace}.graph_capacity_entry SET reserved_at=now()-interval '1 day' WHERE entry_id='a'`);
 assert.equal((await service.admit({requestId:'b'})).refusal.code,'rate_limit');
 await sql.unsafe(`UPDATE ${namespace}.graph_sched_policy SET policy=jsonb_set(policy,'{maxStartsPerPoolPerMinute}','2')`);
 assert.equal((await service.admit({requestId:'b'})).admitted,true,'one pending entry must consume exactly one start');
});

test('started entries consume one actual rolling start rather than a second pending start', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const service=await setupAdmission(db,companyId,[request('a'),request('b')],3);
 await sql.unsafe(`UPDATE ${namespace}.graph_sched_policy SET policy=jsonb_set(policy,'{maxStartsPerPoolPerMinute}','2')`);
 assert.equal((await service.admit({requestId:'a'})).admitted,true);
 await sql.unsafe(`UPDATE ${namespace}.graph_capacity_entry SET state='started',started_at=now() WHERE entry_id='a'`);
 assert.equal((await service.admit({requestId:'b'})).admitted,true);
});

test('released unsettled commitment continues to consume provider balance', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const service=await setupAdmission(db,companyId,[request('a'),request('b')],3);
 await sql.unsafe(`UPDATE ${namespace}.graph_sched_policy SET policy=jsonb_set(policy,'{costEstimate,other-ready}','45')`);
 assert.equal((await service.admit({requestId:'a'})).admitted,true);
 await sql.unsafe(`UPDATE ${namespace}.graph_capacity_entry SET state='released',released_at=now(),release_cause='exit_confirmed' WHERE entry_id='a'`);
 assert.equal((await service.admit({requestId:'b'})).refusal.code,'finish_reserve');
});

test('legacy dispatcher slots block admission despite a drained-writer claim', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const service=await setupAdmission(db,companyId,[request('a')]);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_dispatch_slot (company_id,delivery_key,slot,attempt_key) VALUES ($1,'legacy',1,'old')`,[companyId]);
 assert.equal((await service.admit({requestId:'a'})).refusal.code,'legacy_snapshot_insufficient');
});

test('incomplete declared group is refused', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId}=await createPostgresShadowDatabase(t,{full:true});
 const service=await setupAdmission(db,companyId,[request('a',{groupId:'g',groupSize:2})]);
 assert.equal((await service.admit({requestId:'a'})).refusal.code,'coupled_incomplete');
});

test('approved inseparable membership is atomic without request group claims', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const tickets=['T1','T2'].map(id=>({id,deliverable:'feature',owner:'dev',risk:'low',verification:'test',blockers:[],review:{scope:'ticket',seats:3}}));
 const plan={tickets,inseparableGroups:[{members:['T1','T2']}],candidateReview:{independent:true,blind:true,seats:3,exactSha:true,binding:{kind:'internal'}}};
 const requests=[request('a'),request('b',{ticketId:'T2'})];
 const service=await setupAdmission(db,companyId,requests,1,undefined,plan);
 const rejected=await service.admit({requestId:'a'});
 assert.equal(rejected.admitted,false);
 assert.equal(Number((await sql.unsafe(`SELECT count(*) n FROM ${namespace}.graph_capacity_entry`))[0].n),0);
 const pool=await getPool(db,'pool');
 assert.equal(await writePool(db,'pool',Number(pool.revision),{...pool.config,maxAgents:2},pool.state),true);
 const admitted=await service.admit({requestId:'a'});
 assert.equal(admitted.admitted,true,JSON.stringify(admitted));
 const rows=await sql.unsafe(`SELECT entry_id FROM ${namespace}.graph_capacity_entry ORDER BY entry_id`);
 assert.deepEqual(rows.map(row=>row.entry_id),['a','b']);
});

test('proposed group writes must have approved boundaries and a combined check', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId}=await createPostgresShadowDatabase(t,{full:true});
 const plan={tickets:['T1','T2'].map(id=>({id,deliverable:'feature',owner:'dev',risk:'low',verification:'test',blockers:[],writes:['src/shared'],review:{scope:'ticket',seats:3}}))};
 const service=await setupAdmission(db,companyId,[request('a',{groupId:'g',groupSize:2}),request('b',{ticketId:'T2',groupId:'g',groupSize:2})],2,undefined,plan);
 const result=await service.admit({requestId:'a'});
 assert.equal(result.admitted,false);
});

test('graph state, configuration and native observations invalidate capacity guards', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const guard=[{companyId:'00000000-0000-0000-0000-000000000000',scopeKey:'instance'}];
 let prior=(await readCapacityGuards(db,guard))[0].revision;
 const changed=async action=>{ await action(); const next=(await readCapacityGuards(db,guard))[0].revision; assert.ok(next>prior); prior=next; };
 await changed(()=>sql.unsafe(`INSERT INTO ${namespace}.graph_state(company_id,section,entry,revision,document) VALUES ($1,'runs','r',1,'{}')`,[companyId]));
 await changed(()=>sql.unsafe(`INSERT INTO ${namespace}.graph_config(company_id,role_bindings,user_roles) VALUES ($1,'{}','{}')`,[companyId]));
 const {randomUUID}=await import('node:crypto');
 await changed(()=>sql.unsafe(`INSERT INTO ${namespace}.graph_execution_observation(company_id,entry_id,execution_id,graph_run_id,node_id,attempt,unit_id,agent_id,issue_id,fence,kind,event_type) VALUES ($1,'e','x','r','n',1,'u',$2,$3,0,'start','agent.run.started')`,[companyId,randomUUID(),randomUUID()]));
});

test('retry binds approved plan, graph pin, and all group members', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const group=[request('a',{groupId:'g',groupSize:2}),request('b',{groupId:'g',groupSize:2})];
 const service=await setupAdmission(db,companyId,group,2);
 assert.equal((await service.admit({requestId:'a'})).admitted,true);
 const original=(await sql.unsafe(`SELECT doc FROM ${namespace}.graph_sched_delivery WHERE company_id=$1`,[companyId]))[0].doc;
 for (const mutate of [doc=>{doc.approvedPlan.revision++},doc=>{doc.plan.tickets[0].deliverable='changed';doc.approvedPlan.digest=sha256(doc.plan);doc.approvedPlan.baselineDigest=doc.approvedPlan.digest},doc=>{doc.pin.graphDigest='changed'},doc=>{doc.requests[1].role='review'}]) {
  const changed=structuredClone(original); mutate(changed);
  await sql.unsafe(`UPDATE ${namespace}.graph_sched_delivery SET doc=$2::jsonb WHERE company_id=$1`,[companyId,JSON.stringify(changed)]);
  assert.equal((await service.admit({requestId:'a'})).refusal?.code,'admission_conflict');
 }
 await sql.unsafe(`UPDATE ${namespace}.graph_sched_delivery SET doc=$2::jsonb WHERE company_id=$1`,[companyId,JSON.stringify(original)]);
 assert.equal((await service.admit({requestId:'b'})).idempotent,true);
});

test('native reader binding must agree with host facts', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId}=await createPostgresShadowDatabase(t,{full:true});
 const service=await setupAdmission(db,companyId,[request('a')],1,()=>({ticketId:'other'}));
 assert.equal((await service.admit({requestId:'a'})).refusal.code,'native_binding_mismatch');
});


test('native active-ticket facts must be complete and preserve write conflicts', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 for (const [label, activeTickets, admitted] of [
  ['missing', undefined, false], ['null', null, false], ['string', 'invalid', false],
  ['malformed member', [{id:'other'}], false], ['empty', [], true],
  ['sparse tickets',new Array(1),false],
  ['sparse writes',[{id:'other',writes:new Array(1)}],false],
  ['partly sparse writes',[{id:'other',writes:[, 'elsewhere']}],false],
  ['null write',[{id:'other',writes:[null]}],false],
  ['blank write',[{id:'other',writes:['   ']}],false],
  ['read-only',[{id:'other',writes:[]}],true],
  ['nonconflicting', [{id:'other',writes:['elsewhere']}], true],
  ['conflicting', [{id:'other',writes:['src/shared']}], false],
 ]) {
  await t.test(label, async t=>{
   const {db,companyId}=await createPostgresShadowDatabase(t,{full:true});
   const plan={tickets:[{id:'T1',deliverable:'feature',owner:'dev',risk:'low',verification:'test',blockers:[],writes:['src/shared'],review:{scope:'ticket',seats:3}}]};
   const service=await setupAdmission(db,companyId,[request('a')],1,undefined,plan,{nativeFacts:()=>({activeTickets})});
   const result=await service.admit({requestId:'a'});
   assert.equal(result.admitted,admitted,JSON.stringify(result));
   if(!admitted && label !== 'conflicting')assert.equal(result.refusal?.code,'dependency_facts_missing');
  });
 }
});

test('retry binds original group claims and complete membership', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
 const group=[request('a',{groupId:'original',groupSize:2}),request('b',{groupId:'original',groupSize:2})];
 const service=await setupAdmission(db,companyId,group,3);
 assert.equal((await service.admit({requestId:'a'})).admitted,true);
 assert.equal((await service.admit({requestId:'a'})).idempotent,true);
 const original=(await sql.unsafe(`SELECT doc FROM ${namespace}.graph_sched_delivery WHERE company_id=$1`,[companyId]))[0].doc;
 for (const mutate of [doc=>doc.requests.forEach(r=>r.groupId='updated'), doc=>{doc.requests[1].groupId='other';doc.requests.forEach(r=>r.groupSize=1)}]) {
  const changed=structuredClone(original); mutate(changed);
  await sql.unsafe(`UPDATE ${namespace}.graph_sched_delivery SET doc=$2::jsonb WHERE company_id=$1`,[companyId,JSON.stringify(changed)]);
  assert.equal((await service.admit({requestId:'a'})).refusal?.code,'admission_conflict');
 }
});

test('native overlap exception rejects malformed boundary evidence', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 for (const [label,boundaries,combinedCheck,admitted] of [
  ['missing',undefined,'joint',false], ['object',{length:1},'joint',false],
  ['string','approved','joint',false], ['bad-ref',[null],'joint',false],
  ['sparse',new Array(1),'joint',false], ['partly sparse',[, 'approved'],'joint',false],
  ['bad-check',['approved'],true,false], ['valid',['approved'],'joint',true],
 ]) await t.test(label,async t=>{
  const {db,companyId}=await createPostgresShadowDatabase(t,{full:true});
  const ticket={id:'T1',deliverable:'feature',owner:'dev',risk:'low',verification:'test',blockers:[],writes:['src/shared'],boundaries:['approved'],combinedCheck:'joint',review:{scope:'ticket',seats:3}};
  const service=await setupAdmission(db,companyId,[request('a')],1,undefined,{tickets:[ticket]}, {
   nativeFacts:()=>({activeTickets:[{id:'other',writes:['src/shared'],boundaries,combinedCheck}]}),
  });
  const result=await service.admit({requestId:'a'});
  assert.equal(result.admitted,admitted,JSON.stringify(result));
  if (!admitted && label !== 'missing') assert.equal(result.refusal?.code,'dependency_facts_missing');
 });
});

test('verified never-started state frees start rate but retains occupancy and commitment until release', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 for (const cap of [1,2]) await t.test(`pool capacity ${cap}`,async t=>{
  const {db,companyId,sql,namespace}=await createPostgresShadowDatabase(t,{full:true});
  const service=await setupAdmission(db,companyId,[request('a'),request('b')],cap,undefined,undefined,{verifyExecutionProof:async proof=>proof.token==='verified'});
  await sql.unsafe(`UPDATE ${namespace}.graph_sched_policy SET policy=jsonb_set(policy,'{maxStartsPerPoolPerMinute}','1')`);
  assert.equal((await service.admit({requestId:'a'})).admitted,true);
  const transition={companyId,entryId:'a',fromState:'reserved',toState:'never_started_proved',fence:0,at:new Date().toISOString()};
  await assert.rejects(service.transitionEntry({...transition,proof:{token:'claimed'}}),/Verified execution proof/);
  assert.equal(await service.transitionEntry({...transition,proof:{token:'verified'}}),true);
  const before=(await sql.unsafe(`SELECT commitment FROM ${namespace}.graph_capacity_entry WHERE entry_id='a'`))[0].commitment;
  const result=await service.admit({requestId:'b'});
  assert.equal(result.admitted,cap===2,JSON.stringify(result));
  if (cap===1) {
   assert.equal(await service.releaseSlot({companyId,entryId:'a',fromState:'never_started_proved',fence:1,at:new Date().toISOString()}),true);
   assert.equal((await service.admit({requestId:'b'})).admitted,true);
  }
  const after=(await sql.unsafe(`SELECT commitment FROM ${namespace}.graph_capacity_entry WHERE entry_id='a'`))[0].commitment;
  assert.deepEqual(after,before);
 });
});
