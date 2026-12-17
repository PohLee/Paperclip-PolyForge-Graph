import test from 'node:test';
import assert from 'node:assert/strict';
import { createUnitExecutionVerifier } from '../../src/plugin/scheduling-verify.mjs';
import { recordExecutionEvent } from '../../src/plugin/execution-facts.mjs';
import { createCapacityService } from '../../src/plugin/capacity-service.mjs';

function fixture() {
 const binding={ entry_id:'entry', state:'started', fence:4, role_class:'development',execution_id:'exec',agent_run_id:'exec',agent_id:'worker',issue_id:'issue',lead_agent_id:'lead',lead_run_id:'lead-run' };
 const observations=[], quarantine=[];
 let native={id:'exec',status:'running'}, assignment='worker';
 const db={namespace:'plugin_test', async query(q,args) {
  if(q.includes('FROM public.heartbeat_runs')) return native && args[0]==='company' && args[1]==='worker' && args[2]==='exec' && args[3]==='issue' ? [native] : [];
  if(q.includes('SELECT e.entry_id,e.state')) return binding.entry_id===args[5] ? [binding] : [];
  if(q.includes('SELECT e.entry_id,d.graph_run_id')) return [{entry_id:'entry',graph_run_id:'run',node_id:'node',attempt:1,unit_id:'unit'}];
  if(q.includes('SELECT kind,fence FROM')) return observations;
  throw new Error(q);
 }, async execute(q,args) { if(q.includes('graph_sched_quarantine')) quarantine.push(args); else if(q.includes('graph_execution_observation') && !observations.some(x=>x.kind===args[10])) observations.push({kind:args[10],fence:args[9]}); else if(!q.includes('graph_execution_observation')) throw new Error(q); return {rowCount:1}; }};
 const ctx={db,issues:{get:async()=>({assigneeAgentId:assignment}),assertCheckoutOwner:async()=>{}}};
 const scope={companyId:'company',run:{id:'run'},actor:{kind:'agent',id:'lead',executionId:'lead-run'}};
 const service=createUnitExecutionVerifier({ctx,engineFor:async()=>({})});
 const verify=service.forRun(scope), request={nodeId:'node',attempt:1,unitId:'unit',entryId:'entry'};
 return {binding,observations,quarantine,ctx,scope,service,verify,request,setNative:v=>native=v,setAssignment:v=>assignment=v};
}
test('host service uses scoped caller and reservation, not caller fence or lead claims',async()=>{
 const f=fixture();
 assert.equal((await f.verify(f.request)).reason,'durable_start_missing');
 await recordExecutionEvent(f.ctx,{companyId:'company',eventType:'agent.run.started',payload:{runId:'exec'}});
 assert.deepEqual(await f.verify({...f.request,fence:999,leadAgentId:'worker'}),{verified:false,phase:'in_flight',startVerified:true,entryId:'entry',executionId:'exec'});
 assert.equal((await f.verify({...f.request,executionId:'foreign'})).reason,'identity_mismatch');
 assert.equal((await f.service.forRun({...f.scope,actor:{kind:'agent',id:'other',executionId:'lead-run'}})(f.request)).reason,'caller_mismatch');
 assert.equal((await f.service.forRun({...f.scope,companyId:'foreign'})(f.request)).reason,'native_run_missing_or_invalid');
 assert.equal((await f.verify({...f.request,entryId:'absent'})).reason,'reservation_missing');
 assert.equal(f.quarantine.length,5);
});
test('finished execution needs idempotent native start and finish plus checkout proof',async()=>{
 const f=fixture(), event={companyId:'company',eventType:'agent.run.started',payload:{runId:'exec'}};
 await recordExecutionEvent(f.ctx,event); await recordExecutionEvent(f.ctx,event);
 f.setNative({id:'exec',status:'succeeded'});
 assert.equal((await f.verify(f.request)).reason,'terminal_transition_proof_missing');
 await recordExecutionEvent(f.ctx,{...event,eventType:'agent.run.finished'});
 f.binding.state='exit_confirmed'; f.binding.fence=5; f.binding.transition_proof={proof:{exit:true},context:{companyId:'company',entryId:'entry',fromState:'started',toState:'exit_confirmed',fence:4}};
 assert.equal((await f.verify(f.request)).verified,true);
 f.setNative({id:'exec',status:'running'});
 assert.equal((await f.verify(f.request)).reason,'terminal_native_run_required');
 assert.deepEqual(f.observations.map(x=>x.kind),['start','finish']);
});
test('checkout and review session isolation fail closed',async()=>{
 const f=fixture(); f.setAssignment('someone');
 assert.equal((await f.verify(f.request)).reason,'checkout_mismatch');
 f.setAssignment('worker'); await recordExecutionEvent(f.ctx,{companyId:'company',eventType:'agent.run.started',payload:{runId:'exec'}}); f.binding.role_class='review';
 assert.equal((await f.verify(f.request)).reason,'review_session_isolation_unproven');
});

test('isolated PostgreSQL checks reservation and persists native observations', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS!=='1'}, async t=>{
 const {createPostgresShadowDatabase}=await import('../helpers/postgres-shadow.mjs');
 const {randomUUID}=await import('node:crypto');
 const {validatePluginRuntimeQuery,graphCoreReadTables}=await import('../helpers/paperclip-sql-validator.mjs');
 const {db:base,sql,namespace,companyId}=await createPostgresShadowDatabase(t,{full:true});
 const worker=randomUUID(), lead=randomUUID(),issue=randomUUID(),execution=randomUUID(), leadRun=randomUUID();
 await sql.unsafe(`CREATE TABLE ${namespace}.heartbeat_runs (id uuid, company_id uuid, agent_id uuid, issue_id uuid, scope_kind text, status text, finished_at timestamptz)`);
 await sql.unsafe(`INSERT INTO ${namespace}.agents VALUES ($1),($2)`,[worker,lead]);
 await sql.unsafe(`INSERT INTO ${namespace}.issues VALUES ($1)`,[issue]);
 await sql.unsafe(`INSERT INTO ${namespace}.heartbeat_runs VALUES ($1,$2,$3,$4,'issue','running',NULL)`,[execution,companyId,worker,issue]);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_dispatch(company_id,graph_run_id,node_id,attempt,phase,agent_id,agent_run_id,state) VALUES ($1,'run','node',1,'work',$2,$3,'sent')`,[companyId,lead,leadRun]);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_unit_dispatch(company_id,graph_run_id,node_id,attempt,unit_id,issue_id,agent_id,agent_run_id,state) VALUES ($1,'run','node',1,'unit',$2,$3,$4,'sent')`,[companyId,issue,worker,execution]);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_capacity_entry(company_id,entry_id,delivery_key,project_id,role_class,pool_id,state,execution_id,reserved_at,fence,request) VALUES ($1,'entry','delivery','project','development','pool','started',$2,now(),4,$3::jsonb)`,[companyId,execution,JSON.stringify({runId:'run',nodeId:'node',attempt:1,unitId:'unit'})]);
 // Keep native rows inside the disposable schema; the original SQL still passes the SDK validator.
 const db={...base,query:async(q,p)=>q.includes('public.heartbeat_runs') ? (await sql.unsafe(q.replace('public.heartbeat_runs',`${namespace}.heartbeat_runs`),p)).map(x=>({...x})) : base.query(q,p)};
 const ctx={db,issues:{get:async()=>({assigneeAgentId:worker}),assertCheckoutOwner:async()=>{}}};
 const verify=createUnitExecutionVerifier({ctx,engineFor:async()=>({})}).forRun({companyId,run:{id:'run'},actor:{kind:'agent',id:lead,executionId:leadRun}});
 const req={nodeId:'node',attempt:1,unitId:'unit',entryId:'entry'};
 assert.equal((await verify(req)).reason,'durable_start_missing');
 await recordExecutionEvent(ctx,{companyId,eventType:'agent.run.started',payload:{runId:execution}});
 await sql.unsafe(`UPDATE ${namespace}.heartbeat_runs SET status='succeeded',finished_at=now() WHERE id=$1`,[execution]);
 await recordExecutionEvent(ctx,{companyId,eventType:'agent.run.finished',payload:{runId:execution}});
 assert.equal((await verify(req)).reason,'terminal_transition_proof_missing');
 const capacity = createCapacityService({ db, verifyExecutionProof: async () => true });
 assert.equal(await capacity.transitionEntry({ companyId, entryId:'entry', fromState:'started', toState:'exit_confirmed', fence:4,
   at:'2026-12-14T00:00:00.000Z', proof:{ fixture:'independently-verified-terminal' } }), true);
 assert.equal((await verify(req)).verified,true, 'the persisted terminal proof links the previous observation fence');
 const original = (await sql.unsafe(`SELECT transition_proof FROM ${namespace}.graph_capacity_entry WHERE company_id=$1`,[companyId]))[0].transition_proof;
 await sql.unsafe(`UPDATE ${namespace}.graph_capacity_entry SET transition_proof=NULL WHERE company_id=$1`,[companyId]);
 assert.equal((await verify(req)).reason,'terminal_transition_proof_missing');
 await sql.unsafe(`UPDATE ${namespace}.graph_capacity_entry SET transition_proof=$2::jsonb WHERE company_id=$1`,[companyId,JSON.stringify(original)]);
 assert.equal((await verify({...req,entryId:'missing'})).reason,'reservation_missing');
 assert.equal(Number((await sql.unsafe(`SELECT count(*) AS n FROM ${namespace}.graph_sched_quarantine`))[0].n),4);
});

test('worker registers native start handler backed by execution observations',async()=>{
 const {default:plugin}=await import('../../src/plugin/worker.mjs');
 const {default:manifest}=await import('../../src/plugin/manifest.mjs');
 const f=fixture(), handlers={};
 await plugin.definition.setup({...f.ctx,manifest,logger:{warn(){}},events:{on:(name,fn)=>{handlers[name]=fn;}},jobs:{register(){}},actions:{register(){}},tools:{register(){}}});
 await handlers['agent.run.started']({companyId:'company',eventType:'agent.run.started',payload:{runId:'exec'}});
 assert.deepEqual(f.observations.map(x=>x.kind),['start']);
});

test('start at sent fence and finish at later legal fence remain valid',async()=>{
 const f=fixture(), event={companyId:'company',eventType:'agent.run.started',payload:{runId:'exec'}};
 f.binding.fence=1; await recordExecutionEvent(f.ctx,event);
 f.binding.fence=3; f.setNative({id:'exec',status:'succeeded'});
 await recordExecutionEvent(f.ctx,{...event,eventType:'agent.run.finished'});
 f.binding.state='exit_confirmed'; f.binding.fence=4; f.binding.transition_proof={proof:{exit:true},context:{companyId:'company',entryId:'entry',fromState:'unknown',toState:'exit_confirmed',fence:3}};
 assert.equal((await f.verify(f.request)).verified,true);
 f.observations[0].fence=4; assert.equal((await f.verify(f.request)).reason,'durable_start_missing');
});

test('a delayed native finish observation may arrive after the verified terminal transition',async()=>{
 const f=fixture(), event={companyId:'company',eventType:'agent.run.started',payload:{runId:'exec'}};
 await recordExecutionEvent(f.ctx,event);
 f.setNative({id:'exec',status:'succeeded'});
 f.binding.state='exit_confirmed'; f.binding.fence=5;
 f.binding.transition_proof={proof:{exit:true},context:{companyId:'company',entryId:'entry',fromState:'started',toState:'exit_confirmed',fence:4}};
 await recordExecutionEvent(f.ctx,{...event,eventType:'agent.run.finished'});
 assert.equal((await f.verify(f.request)).verified,true);
 f.observations.find(item=>item.kind==='finish').fence=6;
 assert.equal((await f.verify(f.request)).reason,'durable_start_or_finish_missing');
});

test('observation failures warn without rejecting start or blocking heartbeat recovery',async()=>{
 const {default:plugin}=await import('../../src/plugin/worker.mjs');
 const {default:manifest}=await import('../../src/plugin/manifest.mjs');
 const f=fixture(), handlers={}, warnings=[];
 let recovered=false;
 f.ctx.db.query=async sql=>{if(sql.includes('SELECT e.entry_id,d.graph_run_id')) {const error=new Error('deadlock'); error.code='40P01'; throw error;} return [];};
 f.ctx.db.execute=async sql=>{if(sql.includes('last_recovery_check=now()')) recovered=true; return {rowCount:1};};
 await plugin.definition.setup({...f.ctx,manifest,agents:{managed:{get:async()=>({agentId:'recovery'})}},logger:{warn:(...args)=>warnings.push(args)},events:{on:(name,fn)=>{handlers[name]=fn;}},jobs:{register(){}},actions:{register(){}},tools:{register(){}}});
 await handlers['agent.run.started']({companyId:'company',eventType:'agent.run.started',payload:{runId:'exec'}});
 assert.equal(warnings.length,1);
 await handlers['agent.run.finished']({companyId:'company',eventType:'agent.run.finished',entityType:'heartbeat_run',actorId:'recovery',payload:{runId:'exec',agentId:'recovery',invocationSource:'timer'}});
 assert.equal(warnings.filter(args=>args[0]==='Execution observation not recorded').length,2);
 assert.equal(warnings[0][1].attempts,3);
 assert.equal(recovered,true);
});

test('worker retries transient observation writes before giving up without inventing evidence',async()=>{
 const {default:plugin}=await import('../../src/plugin/worker.mjs');
 const {default:manifest}=await import('../../src/plugin/manifest.mjs');
 const f=fixture(), handlers={}, warnings=[];
 const query=f.ctx.db.query;
 let attempts=0;
 f.ctx.db.query=async(q,args)=>{
  if(q.includes('SELECT e.entry_id,d.graph_run_id') && ++attempts<3) {const error=new Error('serialization retry');error.code='40001';throw error;}
  return query(q,args);
 };
 await plugin.definition.setup({...f.ctx,manifest,logger:{warn:(...args)=>warnings.push(args)},events:{on:(name,fn)=>{handlers[name]=fn;}},jobs:{register(){}},actions:{register(){}},tools:{register(){}}});
 await handlers['agent.run.started']({companyId:'company',eventType:'agent.run.started',payload:{runId:'exec'}});
 assert.equal(attempts,3);
 assert.deepEqual(f.observations.map(x=>x.kind),['start']);
 assert.equal(warnings.length,0);
 assert.equal((await f.verify(f.request)).startVerified,true);
});

test('checkout observation API transaction errors reach the bounded worker retry',async t=>{
 const {default:plugin}=await import('../../src/plugin/worker.mjs');
 const {default:manifest}=await import('../../src/plugin/manifest.mjs');
 for (const [method,code] of [['get','40001'],['assertCheckoutOwner','40P01']]) for (const exhaust of [false,true]) await t.test(`${method}, exhausted=${exhaust}`,async()=>{
  const f=fixture(),handlers={},warnings=[];
  const original=f.ctx.issues[method];let calls=0;
  f.ctx.issues[method]=async(...args)=>{calls++;if(exhaust || calls<3){const error=new Error('transaction conflict');error.code=code;throw error;}return original(...args);};
  await plugin.definition.setup({...f.ctx,manifest,logger:{warn:(...args)=>warnings.push(args)},events:{on:(name,fn)=>{handlers[name]=fn;}},jobs:{register(){}},actions:{register(){}},tools:{register(){}}});
  await handlers['agent.run.started']({companyId:'company',eventType:'agent.run.started',payload:{runId:'exec'}});
  assert.equal(calls,3);
  assert.equal(f.observations.length,exhaust?0:1);
  assert.equal(warnings.length,exhaust?1:0);
  if(exhaust) assert.equal(warnings[0][1].attempts,3);
 });
});
