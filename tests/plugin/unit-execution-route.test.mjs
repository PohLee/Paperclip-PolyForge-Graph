import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import plugin from '../../src/plugin/worker.mjs';
import manifest from '../../src/plugin/manifest.mjs';
import { readFile, readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { validatePluginRuntimeExecute } from '../helpers/paperclip-sql-validator.mjs';
import { validatePluginRuntimeQuery, graphCoreReadTables } from '../helpers/paperclip-sql-validator.mjs';
import { createPackHostAdapterRegistry } from '../../src/plugin/pack-host-support.mjs';
import { trustedPackAdapters, adapterBundleDigest } from '../../src/plugin/trusted-pack-adapters.mjs';
import { runValidationDigest } from '../../src/core/index.mjs';
import { recordPackRuntime } from '../../src/plugin/store.mjs';
import { createCapacityService } from '../../src/plugin/capacity-service.mjs';
import { pack } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';

test('authenticated worker command verifies only the bound Lead build and native unit', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS!=='1'}, async t=>{
 const {default:postgres}=await import(pathToFileURL(process.env.POLYFORGE_TEST_POSTGRES_MODULE));
 const sql=postgres(process.env.POLYFORGE_TEST_DATABASE_URL,{onnotice:()=>{}});
 sql.options.serializers['114']=v=>v; sql.options.serializers['3802']=v=>v;
 const namespace=`plugin_route_test_${randomUUID().replaceAll('-','')}`,companyId=randomUUID(),otherCompanyId=randomUUID();
 await sql.unsafe(`CREATE SCHEMA ${namespace}`);
 t.after(async()=>{await sql.unsafe(`DROP SCHEMA ${namespace} CASCADE`);await sql.end();});
 await sql.unsafe(`CREATE TABLE ${namespace}.companies(id uuid PRIMARY KEY); CREATE TABLE ${namespace}.agents(id uuid PRIMARY KEY); CREATE TABLE ${namespace}.issues(id uuid PRIMARY KEY)`);
 await sql.unsafe(`INSERT INTO ${namespace}.companies VALUES ($1),($2)`,[companyId,otherCompanyId]);
 const migrations=new URL('../../migrations/',import.meta.url);
 for(const name of (await readdir(migrations)).filter(n=>n.endsWith('.sql')).sort()) {
  const source=await readFile(new URL(name,migrations),'utf8');
  await sql.unsafe(source.replaceAll('plugin_polyforge_graph_ff7d84e8bb',namespace).replaceAll(/REFERENCES public\.(companies|issues|agents)\(id\)/g,`REFERENCES ${namespace}.$1(id)`));
 }
 const base={namespace,query:async(q,p=[])=>{validatePluginRuntimeQuery(q,namespace,graphCoreReadTables);return JSON.parse(JSON.stringify([...await sql.unsafe(q,p)]));},execute:async(q,p=[])=>{validatePluginRuntimeExecute(q,namespace);const r=await sql.unsafe(q,p);return {rowCount:r.count};}};
 const lead=randomUUID(), worker=randomUUID(), other=randomUUID(), issue=randomUUID(), rootIssue=randomUUID(), unitIssue=randomUUID(), leadRun=randomUUID(), execution=randomUUID();
 const graph=pack.graphs.find(g=>g.id==='implementation' && g.version==='0.1.14'), runId='run';
 const run={id:runId,status:'running',packId:pack.id,packVersion:pack.version,pack,graph,deliveryKey:'delivery',input:{paperclipCompanyId:companyId,paperclipIssueId:rootIssue,projectId:'project'},nodeStates:Object.fromEntries(graph.nodes.map(node=>[node.id,{status:'pending',attempts:[]}]))};
 await sql.unsafe(`INSERT INTO ${namespace}.agents VALUES ($1),($2),($3)`,[lead,worker,other]);
 await sql.unsafe(`INSERT INTO ${namespace}.issues VALUES ($1),($2),($3)`,[issue,rootIssue,unitIssue]);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_state(company_id,section,entry,revision,document) VALUES ($1,'','',1,$2::jsonb),($1,'runs',$3,1,$4::jsonb)`,[companyId,JSON.stringify({revision:1}),runId,JSON.stringify(run)]);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_config(company_id,role_bindings,user_roles) VALUES ($1,$2::jsonb,'{}')`,[companyId,JSON.stringify({'adlc:lead-engineer':lead})]);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_dispatch(company_id,graph_run_id,node_id,attempt,phase,issue_id,agent_id,agent_run_id,state) VALUES ($1,$2,'build-tickets',1,'work',$3,$4,$5,'woken')`,[companyId,runId,issue,lead,leadRun]);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_unit_dispatch(company_id,graph_run_id,node_id,attempt,unit_id,issue_id,agent_id,agent_run_id,state) VALUES ($1,$2,'build-tickets',1,'unit',$3,$4,$5,'sent')`,[companyId,runId,unitIssue,worker,execution]);
 await sql.unsafe(`INSERT INTO ${namespace}.graph_capacity_entry(company_id,entry_id,delivery_key,project_id,role_class,pool_id,state,execution_id,reserved_at,fence,request) VALUES ($1,'entry','delivery','project','development','pool','started',$2,now(),4,$3::jsonb)`,[companyId,execution,JSON.stringify({runId,nodeId:'build-tickets',attempt:1,unitId:'unit'})]);
 await sql.unsafe(`CREATE TABLE ${namespace}.heartbeat_runs (id uuid, company_id uuid, agent_id uuid, issue_id uuid, scope_kind text, status text, finished_at timestamptz, context_snapshot jsonb DEFAULT '{}'::jsonb)`);
 await sql.unsafe(`INSERT INTO ${namespace}.heartbeat_runs VALUES ($1,$2,$3,$4,'issue','running',NULL),($5,$2,$6,$7,'issue','running',NULL)`,[execution,companyId,worker,unitIssue,leadRun,lead,issue]);
 const db={...base,query:async(q,p)=>{if(!q.includes('public.heartbeat_runs')) return base.query(q,p); validatePluginRuntimeQuery(q,namespace,graphCoreReadTables); return (await sql.unsafe(q.replace('public.heartbeat_runs',`${namespace}.heartbeat_runs`),p)).map(x=>({...x}));}};
 const adapters=createPackHostAdapterRegistry({trustedAdapters:trustedPackAdapters,adapterBundleDigest,runValidationDigest,runtimeStore:{get:async()=>null,record:async()=>{}},systemActorId:manifest.id});
 await recordPackRuntime(db,companyId,runId,adapters.resolve(pack).identity);
 const issues={get:async(id,co)=>co===companyId && [issue,rootIssue,unitIssue].includes(id) ? {id,assigneeAgentId:id===unitIssue?worker:lead}:null,
  assertCheckoutOwner:async({issueId,actorAgentId,actorRunId})=>{if(issueId===issue && actorAgentId===lead && actorRunId===leadRun) return {assigneeAgentId:lead,checkoutRunId:leadRun}; if(issueId===unitIssue && actorAgentId===worker && actorRunId===execution) return; throw new Error('checkout mismatch');}};
 const handlers={};
 await plugin.definition.setup({manifest,db,issues,logger:{warn(){}},config:{get:async()=>({})},events:{on:(name,fn)=>{handlers[name]=fn;}},jobs:{register(){}},actions:{register(){}},tools:{register(){}}});
 const body={operation:'verify-unit-execution',runId,nodeId:'build-tickets',attempt:1,unitId:'unit',entryId:'entry'};
 const invoke=(changes={})=>plugin.definition.onApiRequest({routeKey:'graph-command',companyId:changes.companyId??companyId,params:{issueId:changes.issueId??issue},actor:changes.actor??{actorType:'agent',agentId:lead,runId:leadRun},body:{...body,...changes.body}});
 assert.equal((await invoke()).body.result?.reason,'durable_start_missing');
 await handlers['agent.run.started']({companyId,eventType:'agent.run.started',payload:{runId:execution}});
 const inFlight=await invoke();
 assert.deepEqual(inFlight.body.result,{verified:false,phase:'in_flight',startVerified:true,entryId:'entry',executionId:execution});
 await sql.unsafe(`UPDATE ${namespace}.heartbeat_runs SET status='succeeded',finished_at=now() WHERE id=$1`,[execution]);
 await handlers['agent.run.finished']({companyId,eventType:'agent.run.finished',payload:{runId:execution}});
 assert.equal((await invoke()).body.result?.reason,'terminal_transition_proof_missing');
 const capacity=createCapacityService({db,verifyExecutionProof:async()=>true});
 assert.equal(await capacity.transitionEntry({companyId,entryId:'entry',fromState:'started',toState:'exit_confirmed',fence:4,at:new Date().toISOString(),proof:{fixture:'trusted-terminal-observer'}}),true);
 const scheduling=await invoke({body:{operation:'schedule-status'}});
 assert.equal(scheduling.body.result?.authorized,true,JSON.stringify(scheduling));
 assert.equal(scheduling.body.result?.projectId,'project');
 assert.equal(scheduling.body.result?.reason,'legacy_exclusion_unverified');
 await sql.unsafe(`INSERT INTO ${namespace}.graph_delivery_owner(company_id,delivery_id,writer_instance_id,epoch,revision,state,"freeze") VALUES ($1,'delivery','instance',1,0,$2::jsonb,$3::jsonb)`,[companyId,JSON.stringify({activeOwner:{instanceId:'instance',epoch:1,state:'frozen'}}),JSON.stringify({handoffId:'h'})]);
 const frozen=await invoke({body:{operation:'schedule-status'}});
 assert.equal(frozen.body.result?.frozen,true,JSON.stringify(frozen));
 assert.equal(frozen.body.result?.admissionAvailable,false);
 const blocked=await invoke({body:{operation:'schedule-admit',requestId:'forged',eligibility:{trusted:true}}});
 assert.equal(blocked.body.refusal?.code,'legacy_exclusion_unverified',JSON.stringify(blocked));
 const wrong=await invoke({actor:{actorType:'agent',agentId:other,runId:leadRun},body:{operation:'schedule-status'}});
 assert.ok(wrong.body.error);
 const success=await invoke({body:{leadAgentId:worker,fence:900,actor:{id:worker},companyId:otherCompanyId}});
 assert.deepEqual(success.body.result,{verified:true,phase:'completed',entryId:'entry',executionId:execution},JSON.stringify(success));
 for(const changes of [{companyId:otherCompanyId},{issueId:rootIssue},{actor:{actorType:'agent',agentId:other,runId:leadRun}},{body:{attempt:2}}]) {
   const result=await invoke(changes); assert.ok(result.body.error,JSON.stringify(result));
 }
 for(const bodyChange of [{unitId:'other'},{entryId:'missing'}]) {
   const result=await invoke({body:bodyChange}); assert.equal(result.body.result?.verified,false,JSON.stringify(result));
 }
 await sql.unsafe(`UPDATE ${namespace}.graph_capacity_entry SET role_class='review' WHERE company_id=$1`,[companyId]);
 assert.equal((await invoke()).body.result?.reason,'review_session_isolation_unproven');
});
