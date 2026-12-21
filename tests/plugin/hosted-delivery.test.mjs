import { createDispatch } from '../../src/plugin/dispatch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryAgents, executionTimes, coordinateTickets, deliveryMetrics, assertRepair, nativeTickets, repairContext, hosted } from '../../src/plugin/hosted-delivery.mjs';
import { recoverCompany } from '../../src/plugin/company-recovery.mjs';
import { implementationCheckSummary, assertImplementationChecks } from '../../src/host/implementation-merge.mjs';

const sha = 'a'.repeat(40), green = 'b'.repeat(40);
const payload = values => ({output:{adlcProductMethods:values}});
const ticket = (id,...blockedBy) => ({id,blockedBy,assignee:'dev-'+id,likelyFiles:['src/'+id]});
function fixture() {
  const tickets = [ticket('a'),ticket('b'),ticket('c','a'),ticket('d','c')];
  const plan = {id:'plan',version:'1',baseCommit:sha,tickets};
  const approved = {...payload({technical_tickets:plan}),supervisorReview:{outcome:'accept'}};
  const run = {packId:'adlc',graph:{id:'implementation',version:'0.1.16',
    nodes:[{id:'build-tickets',produces:['completion_ledger']}]},id:'r',input:{projectId:'p'},
    nodeStates:{'plan-tickets':{...approved,status:'completed',attempts:[approved]},
      'build-tickets':{status:'pending',attempts:[]},'implementation-gate':{attempts:[]}}};
  const done = tickets.map(t=>({ticketId:t.id,greenCommit:green,redCommit:sha,worktree:t.id,
    selfReviewRef:'check',functional:{outcome:'pass',evidenceRef:'proof'},executionId:'old'}));
  return {run,plan,tickets,done};
}
const pass = {status:'done',head:green};
test('one pending human card never stalls recovery of a runnable Epic',async()=>{
  const seen = [];
  let release;
  const wait = new Promise(resolve=>{release=resolve;});
  const db = {namespace:'plugin_test',execute:async()=>({rowCount:1}),
    query:async(_,args)=>args.length===2?[{entry:args[1]}]:[]};
  await recoverCompany({db,companyId:'c',dispatchRun:async id=>{
    seen.push(id);
    if(id==='running') await wait;
    else release();
  },reconcileShadows:async()=>{},warn:assert.fail});
  assert.deepEqual(seen,['running','paused']);
});

test('streaming DAG isolates failures and respects overlapping files and prerequisites',async()=>{
  const {run,tickets} = fixture();
  const started = [];
  let release;
  const waiting = new Promise(resolve=>{release=resolve;});
  const result = await coordinateTickets(run,[],async (t,phase,_,heads)=>{
    started.push(t.id);
    if(t.id==='b') await waiting;
    if(t.id==='c') { release(); assert.deepEqual(heads,[green]); return {status:'failed'}; }
    return pass;
  });
  assert.deepEqual(started,['a','b','c']);
  assert.equal(result[3].status,'blocked');
  tickets[1].likelyFiles=['./src//A'];
  const held = await coordinateTickets(run,[],async()=>({status:'running'}));
  assert.equal(held[1].status,'waiting');
  tickets[0].blockedPrerequisites=['schema'];
  const partial = await coordinateTickets(run,[],async()=>pass);
  assert.deepEqual(partial.map(t=>t.status),['blocked','done','blocked','blocked']);
});

test('scoped rework retains unrelated evidence only with an identical plan and new verification',async()=>{
  const {run,done,tickets} = fixture();
  const history=run.nodeStates['build-tickets'].attempts;
  history.push({...payload({completion_ledger:{done}}),supervisorReview:{outcome:'rework',decisionId:'fix'}});
  const decisions=[{id:'fix',runId:'r',reason:'fix a',evidence:[{kind:'rework_scope',ticketIds:['a'],ref:'review'}]}];
  const result = await coordinateTickets(run,decisions,async()=>pass);
  assert.deepEqual(result.filter(r=>r.reused).map(r=>r.ticketId),['b']);
  const fallback = await coordinateTickets(run,decisions,async (_,phase)=>phase==='verify'?{status:'failed'}:pass);
  assert.ok(fallback.every(r=>!r.reused));
  assert.ok((await coordinateTickets(run,[],async()=>pass)).every(r=>!r.reused));
  history.push({...history[0]});
  assert.equal(repairContext(run,'build-tickets',decisions).rounds,2);
  assert.throws(()=>assertRepair(run,'build-tickets',{}),/repairDecision/);
  assertRepair(run,'build-tickets',{completion_ledger:{repairDecision:{rootCause:'bug',choice:'patch',evidenceRef:'ref'}}});
  tickets[1].likelyFiles=['src/a'];
  assert.ok((await coordinateTickets(run,decisions,async()=>pass)).every(r=>!r.reused));
  run.graph.version='0.1.15';
  assert.equal(hosted(run),false);
  assertRepair(run,'build-tickets',{});
});

test('native replay creates one issue per eligible ticket and binds completion to developer heartbeat',async()=>{
  const {run,done,tickets}=fixture();
  const issues=[], comments=[], effects=new Map();
  const host={manifest:{id:'graph'},agents:{get:async id=>({id})},
    issues:{list:async q=>issues.filter(i=>i.originId===q.originId),
      create:async req=>{const issue={...req,id:String(issues.length)};issues.push(issue);return issue;},
      listComments:async()=>comments},db:{query:async()=>[{id:'execution',status:'succeeded'}]}};
  const args={host,companyId:'co',run,decisions:[],lead:'lead',parentId:'parent',agents:tickets.map(t=>t.assignee),
    persistence:{beginEffect:async(_,id,request)=>{effects.set(id,{request});return {owner:true};},
      getEffect:async(_,id)=>effects.get(id),confirmEffect:async(_,id,outcome,result)=>Object.assign(effects.get(id),{outcome,result})},eligible:async()=>true};
  await nativeTickets(args);
  await nativeTickets(args);
  assert.equal(issues.length,2);
  assert.ok(issues.every(i=>i.parentId==='parent' && i.projectId==='p'));
  issues[0].status='done';
  comments.push({authorAgentId:'wrong',createdByRunId:'execution',issueId:'0',companyId:'co',body:JSON.stringify({polyforgeTicket:{...done[0],executionId:'execution'}})});
  assert.equal((await nativeTickets(args))[0].status,'failed');
  comments[0].authorAgentId='dev-a';
  assert.equal((await nativeTickets({...args,readOnly:true}))[0].status,'done');
  assert.equal(issues.length,2);
  await nativeTickets(args);
  assert.equal(issues.length,3);
  assert.match(issues[2].title,/^\[c\]/);
  assert.ok(issues[2].description.includes(green));
});

test('required checks gate merge while optional status is visible',async()=>{
  const checks=[{name:'build',status:'completed',conclusion:'success'},{name:'benchmark',status:'in_progress'}];
  const github={getCheckStatus:async()=>checks};
  assert.equal(implementationCheckSummary(checks,{requiredChecks:['build']}).advisory.length,1);
  await assertImplementationChecks(github,{requiredChecks:['build']},'o/r',green);
  await assert.rejects(assertImplementationChecks(github,{},'o/r',green),/missing or unsuccessful/);
  await assert.rejects(assertImplementationChecks(github,{requiredChecks:['missing']},'o/r',green),/missing or unsuccessful/);
});

test('metrics count gate rework through reintegration and stop at completion',()=>{
  const time=i=>new Date(i*1000).toISOString();
  const {run}=fixture();
  Object.assign(run,{startedAt:time(0),updatedAt:time(10),status:'completed'});
  run.nodeStates['implementation-gate'].attempts.push({at:time(2),decisionId:'d',outcome:'rework'});
  run.nodeStates['integrate-candidate']={attempts:[{at:time(7),supervisorReview:{decisionId:'r'}}]};
  assert.deepEqual(deliveryMetrics(run,[{id:'r',at:time(9)}]),{workMs:1000,reviewMs:2000,decisionMs:2000,reworkMs:5000,idleMs:0});
});

test('the default developer pool excludes privileged seats, paused agents and other companies',async()=>{
  const {run}=fixture();
  const project={};
  const host={config:{get:async()=>({adlcProjects:{p:project}})},agents:{list:async()=>[
    {companyId:'co',role:'engineer',status:'idle',id:'allowed'},
    {companyId:'co',role:'engineer',status:'active',id:'lead'},
    {companyId:'co',role:'engineer',status:'paused',id:'paused'},
    {companyId:'other',role:'engineer',status:'idle',id:'foreign'}
  ]}};
  const agents=()=>deliveryAgents(host,'co',run,{roleBindings:{'adlc:lead-engineer':'lead'}});
  assert.deepEqual(await agents(),['allowed']);
  project.deliveryAgentIds=['explicit'];
  assert.deepEqual(await agents(),['explicit']);
  project.deliveryAgentIds=[];
  assert.deepEqual(await agents(),[]);
});

test('native timing sums concurrent agent time but counts occupied wall time once',()=>{
  const stamp = i=>new Date(i*1000).toISOString();
  const rows=[[0,1,4],[1,2,5],[6,7,9]].map(([a,b,c])=>({created_at:stamp(a),started_at:stamp(b),finished_at:stamp(c)}));
  assert.deepEqual(executionTimes(rows,0,10000),{queueMs:3000,executionMs:8000,busyMs:6000,withoutExecutionMs:4000});
  assert.equal(executionTimes([],0,10000),null);
});

test('gate repair invalidates a whole shared file group and its dependents in either order',async()=>{
  for (const failed of ['a','b']) {
    const {run,plan,done,tickets}=fixture();
    tickets.push(ticket('scope'));
    tickets[1].likelyFiles=['src/A'];
    run.nodeStates['plan-tickets'].attempts.unshift({...payload({technical_tickets:structuredClone(plan)}),supervisorReview:{outcome:'accept'}});
    run.nodeStates['build-tickets'].attempts.push({...payload({completion_ledger:{done}}),supervisorReview:{outcome:'accept'}});
    run.nodeStates['implementation-gate'].attempts.push({outcome:'rework',decisionId:'gate'});
    const decisions=[{id:'gate',runId:'r',evidence:[{kind:'rework_scope',ticketIds:['scope'],ref:'r'}]}];
    const verified=await coordinateTickets(run,decisions,async()=>pass);
    assert.equal(verified.filter(t=>t.reused).length,4);
    const results=await coordinateTickets(run,decisions,async(t,phase)=>
      t.id===failed && phase==='verify'?{status:'failed'}:pass);
    assert.ok(results.every(t=>t.status==='done'&&!t.reused));
    plan.version='2';
    assert.ok((await coordinateTickets(run,decisions,async()=>pass)).every(t=>!t.reused));
  }
});

test('Graph dispatch creates children under the current lead only and respects human takeover',async()=>{
  const {run,tickets}=fixture();
  Object.assign(run,{status:'running',input:{paperclipCompanyId:'co',paperclipIssueId:'root',projectId:'p'}});
  Object.assign(run.graph.nodes[0],{type:'task',role:'lead-engineer'});
  const engine={getRun:async()=>run,listDecisions:async()=>[],getWorkItems:async()=>[
    {nodeId:'build-tickets',phase:'work',role:'lead-engineer',kind:'agent'}]};
  const parent={id:'parent',companyId:'co',projectId:'p',assigneeAgentId:'lead',status:'in_progress'};
  const children=[];
  const host={manifest:{id:'graph'},issues:{get:async()=>parent,list:async()=>[],create:async r=>{
    children.push(r);return {...r,id:'child-'+children.length};
  }},agents:{get:async id=>({id,companyId:'co'})},
    config:{get:async()=>({adlcProjects:{p:{deliveryAgentIds:tickets.map(t=>t.assignee)}}})}};
  const store={get:async()=>({state:'woken',agent_id:'lead',issue_id:'parent',agent_run_id:'exec'}),
    beginEffect:async()=>({owner:true}),confirmEffect:async()=>{}};
  const dispatch=createDispatch(host,()=>{},()=>{},store);
  const advance=()=>dispatch.dispatchReady('co',engine,'r',{roleBindings:{'lead-engineer':'lead'}});
  const actions=await advance();
  assert.equal(actions[0].tickets.filter(t=>t.status==='running').length,2);
  assert.ok(children.every(c=>c.parentId==='parent'));
  parent.assigneeUserId='human';
  await advance();
  assert.equal(children.length,2);
});

test('a delayed historical probe never holds unrelated fresh development',async()=>{
  const {run,done}=fixture();
  run.nodeStates['build-tickets'].attempts.push({...payload({completion_ledger:{done}}),
    supervisorReview:{outcome:'rework',decisionId:'fix'}});
  const decisions=[{id:'fix',runId:'r',evidence:[{kind:'rework_scope',ticketIds:['a'],ref:'r'}]}];
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  const result=await coordinateTickets(run,decisions,async(t,phase)=>{
    if (phase==='verify') await wait;
    if (t.id==='d') release();
    return pass;
  });
  assert.deepEqual(result.filter(r=>r.reused).map(r=>r.ticketId),['b']);
});
