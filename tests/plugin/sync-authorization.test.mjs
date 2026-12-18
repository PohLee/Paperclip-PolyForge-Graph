import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { offerHostedSync, hostedGrant, hostedSyncAuthorization } from '../../src/plugin/sync-authorization.mjs';
import { schedulingKernel } from '../../src/plugin/trusted-pack-adapters.mjs';
import { verifyScheduledCandidate } from '../../src/plugin/scheduled-candidate.mjs';
import { canonical } from '../../src/core/canonical.mjs';
import { syncGraphDecision } from '../../src/plugin/native-decisions.mjs';
import { startSuccessorRun } from '../../src/plugin/branch-sync.mjs';
import { checkHostedDelegation } from '../../src/plugin/sync-authorization.mjs';

const project = { repository:'org/app', githubRepositoryId:10, ownerId:'owner', automationMode:'assisted',
  syncApprovalEnabled:true, implementationMergeEnabled:true, implementationBranchSyncEnabled:true };
const base = 'a'.repeat(40), head = 'b'.repeat(40), next = 'c'.repeat(40), updated = 'd'.repeat(40);
const step = { previousHead:head, previousBase:base, head:updated, base:next, unaffected:true, clean:true, complete:true };
const output = adlcProductMethods => ({status:'completed',attempts:[{output:{adlcProductMethods}}]});
function run(id,baseSha,headSha,mode) {
  const pins = [{contractId:'orders',commit:base}];
  return { id, mode, packId:'adlc', packVersion:'1', graph:{id:'verification',version:'0.1.12'},
    input:{ paperclipCompanyId:'company', paperclipIssueId:'issue', projectId:'project', verification_scope:{cases:['orders']},
      contract_pins:pins, pr_head:{repository:project.repository,pullNumber:1,headSha}}, contract_pins:pins,
    nodeStates:{ modernize:output({modernize_report:{baseSha,headSha,baseBranch:'main',mergeBaseSha:baseSha,outcome:'MODERNIZE'}}),
      'verify-head':output({verification_manifest:{ id:'qa',version:'1',checkoutSha:headSha }}),
      'prepare-g5':output({merge_context:{modelRisk:'low',riskLevel:'low',risk:{riskLevel:'low',authorAgentId:'author',neverAutoMerge:[],evidenceComplete:true}}}),
      g5:{status:'completed',attempts:[{decisionId:'approval'}]} } };
}

test('only the explicit owner selection covers a clean successor under the current project policy', () => {
  const source=run('s',base,head,'manual'), current=run('t',next,updated,'assisted');
  const escalation={id:'request',runId:'s',nodeId:'g5',at:new Date(100).toISOString(),evidence:[]};
  const grant=offerHostedSync(source,project,escalation,101);
  assert.ok(grant);
  const decision={id:'approval',supersedes:escalation.id,runId:'s',nodeId:'g5',status:'decided',outcome:'accept',
    actor:{kind:'human',id:'owner',roles:['human-owner']}, evidence:[{kind:'paperclip_decision',interactionId:'card'}]};
  const decisions=[escalation,decision];
  assert.equal(hostedGrant(source,decisions,project,200),null);
  decision.evidence.push({kind:'clean_sync_grant',interactionId:'card',grant});
  const options={source,project,decisions,run:current,chain:[step],now:201};
  assert.equal(hostedSyncAuthorization(options).grantId,grant.id);
  for(const patch of [{now:grant.expiresAt},{project:{...project,syncApprovalEnabled:false}},
    {project:{...project,revokedSyncGrants:[grant.id]}},
    {chain:[{...step,clean:false}]},{decisions:[...decisions,{supersedes:'approval'}]},
    {project:{...project,requiredChecks:['new-check']}}]) assert.throws(()=>hostedSyncAuthorization({...options,...patch}));
  current.nodeStates['verification-exception']={attempts:[{}]};
  assert.throws(()=>hostedSyncAuthorization(options));
});

test('lowering the ceiling after a grant starts manual verification without the old grant', async () => {
  const source = run('s', base, head, 'manual');
  source.startedBy = { kind: 'human', id: 'owner', roles: ['human-owner'] };
  const escalation = { id: 'request', runId: 's', nodeId: 'g5', at: new Date().toISOString(), evidence: [] };
  const grant = offerHostedSync(source, project, escalation);
  const decisions = [escalation, { id: 'approval', supersedes: escalation.id, runId: 's', nodeId: 'g5',
    status: 'decided', outcome: 'accept', actor: source.startedBy, evidence: [
      { kind: 'paperclip_decision', interactionId: 'card' }, { kind: 'clean_sync_grant', interactionId: 'card', grant }
    ] }];
  assert.ok(hostedGrant(source, decisions, project));
  const requests = [];
  const engine = { listDecisions: async () => decisions, startRun: async request => {
    requests.push(request);
    return { id: 'manual-successor' };
  } };
  await startSuccessorRun({ engine, host: {}, run: source, project: { ...project, automationMode: 'manual' },
    headSha: updated, syncId: 'sync', kind: 'verification' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].mode, 'manual');
  assert.equal(requests[0].input.branch_sync.grant, undefined);
});

test('one native owner choice covers ten verified successor admissions and revocation stops the last one', async () => {
  const source = run('s',base,head,'manual');
  source.startedBy = {kind:'agent',id:'initiator',roles:['principal-engineer']};
  source.graph.nodes = [{id:'g5',type:'decision',decisionType:'implementation-merge-approval',outcomes:['accept','hold']}];
  source.graph.edges = [];
  source.pack = {decisionRules:[]};
  const escalation = {id:'request',runId:'s',nodeId:'g5',at:new Date().toISOString(),evidence:[]};
  const decisions = [escalation], runs = {s:source}, cards = [], rows = new Map();
  const db = {namespace:'plugin_test',query:async (_,args)=>[rows.get(args.at(-1))].filter(Boolean)};
  const host = { db, config:{get:async()=>({adlcProjects:{project}})}, issues:{
    listInteractions:async()=>cards,
    askUserQuestions:async(_,data)=>{const card={...data,id:'native',status:'pending'};cards.push(card);return card;}
  }};
  const engine = {
    listDecisions:async()=>decisions, getRun:async id=>runs[id],
    resolveHumanGate:async data=>decisions.push({...data,id:'approval',supersedes:'request',status:'decided'}),
    startRun:async ({mode,input,actor})=>{
      const row = rows.get(input.pr_head.headSha);
      const next = run('run-'+row.generation,row.result_base_sha,row.result_head_sha,mode);
      Object.assign(next,{ input,startedBy:actor });
      runs[next.id]=next;
      return next;
    }
  };
  const args = {host,companyId:'company',config:{},engine,control:{getSetup:async()=>({})},
    run:{...source,status:'paused',pendingHuman:{kind:'decision',nodeId:'g5',escalationDecisionId:'request'}},
    trustedActor:async()=>({actor:{kind:'human',id:'owner',roles:['human-owner']}})};
  const result = await syncGraphDecision(args);
  assert.equal(cards.length,1,JSON.stringify(result));
  assert.ok(cards[0].payload.questionSet.questions[0].options.some(o=>o.id==='accept-clean-sync'));
  cards[0].resolvedByUserId='owner';
  cards[0].result={answers:[{questionId:'choice',optionIds:['accept-clean-sync']},{questionId:'reason',text:'Documentation only'}]};
  const answer = await syncGraphDecision(args);
  assert.ok(hostedGrant(source,decisions,project),JSON.stringify(answer));
  let current=source, previousHead=head, previousBase=base;
  const executions=new Set();
  for(let i=1;i<=10;i++){
    const syncId='sync-'+i, headSha=String(100+i).padStart(40,'0'), newBase=String(200+i).padStart(40,'0');
    const treeSha='f'.repeat(40);
    const row={sync_id:syncId,generation:i,source_run_id:current.id,authorized_head_sha:previousHead,
      result_head_sha:headSha,base_sha:previousBase,result_base_sha:newBase,request_ref:{},
      mapping:{kind:'pure-branch-sync',repository:project.repository,fromHeadSha:previousHead,toHeadSha:headSha,
        oldBaseSha:previousBase,newBaseSha:newBase,parents:[previousHead,newBase],treeSha,expectedTreeSha:treeSha,
        documentationOnly:true,syncOnlyEligible:true}};
    rows.set(headSha,row);
    row.successor_run_id=await startSuccessorRun({engine,host,run:current,project,headSha,syncId,kind:'verification'});
    current=runs[row.successor_run_id];
    assert.equal(current.mode,'assisted');
    const result=await checkHostedDelegation({db,run:current,project,state:{runs,decisions}});
    executions.add(result.execution);
    previousBase=newBase;previousHead=headSha;
  }
  assert.equal(executions.size,10);
  assert.equal(cards.length,1);
  await assert.rejects(checkHostedDelegation({db,run:current,project:{...project,
    revokedSyncGrants:[current.input.branch_sync.grant.id]},state:{runs,decisions}}));
});

test('scheduled delivery requires current authenticated receipts for all obligations and reviewers', () => {
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const current=run('verify',base,head,'assisted');
  const plan={id:'plan',version:'1',tickets:[{id:'A',review:{scope:'candidate',seats:3}}],
    candidateReview:{independent:true,blind:true,seats:3,exactSha:true},regressionCheck:['test'],receipts:['promotion']};
  const parent={id:'build',input:current.input,nodeStates:{'plan-tickets':output({scheduling_plan:plan}),
    'schedule-gate':{status:'completed',outcome:'approve',attempts:[{decisionId:'plan-approved'}]}}};
  const {planDigest,obligations}=schedulingKernel.plannedCandidateObligations(plan);
  const candidate={candidateId:'candidate',sha:head,planDigest,members:['A']};
  const seats=['one','two','three'].map(seat=>({seat,executionId:'exec-'+seat}));
  const receipts=obligations.flatMap(o=>(o.kind==='candidate-review'?seats:[{}]).map(seat=>({
    ...o,...candidate,...seat,blind:true,status:'pass',obligationId:o.id})));
  const snapshot={schema:'polyforge.scheduled-candidate/1',companyId:'company',projectId:'project',runId:'verify',
    repository:project.repository,pullNumber:1,scheduleDecisionId:'plan-approved',issuedAt:1,expiresAt:1000,
    legacyExcluded:true,current:true,candidate,receipts,independence:{...candidate,status:'proven',seats}};
  const evidence={kind:'scheduled_candidate_receipts',snapshot};
  const seal=()=>{evidence.signature=sign(null,Buffer.from(canonical(snapshot)),privateKey).toString('base64')};
  seal();
  const decisions=[{id:'approval',runId:'verify',nodeId:'g5',status:'decided',outcome:'accept',evidence:[evidence]},
    {id:'plan-approved',runId:'build',nodeId:'schedule-gate',status:'decided',outcome:'approve',
      evidence:[{kind:'scheduling_plan',subjectRefs:[{artifactId:'plan',version:'1'}]}]}];
  const args={companyId:'company',run:current,lineage:[current,parent],decisions,now:10,
    project:{scheduleEvidencePublicKey:publicKey.export({type:'spki',format:'pem'})}};
  assert.equal(verifyScheduledCandidate(args).status,'accept');
  assert.throws(()=>verifyScheduledCandidate({...args,now:1000}));
  receipts.pop();
  assert.throws(()=>verifyScheduledCandidate(args));
  seal();
  assert.throws(()=>verifyScheduledCandidate(args));
});
