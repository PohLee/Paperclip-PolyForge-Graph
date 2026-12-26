import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { captureRepair, paths, reusable } from './trusted-pack-adapters.mjs';
import { nodeAttemptNumber } from '../core/node-attempt.mjs';
import { getEffect } from './effect-ledger.mjs';
import { table } from './store.mjs';

export async function deliveryAgents(host,companyId,run,config) {
  const project = (await host.config.get(companyId))?.adlcProjects?.[run.input.projectId];
  if (project?.deliveryAgentIds !== undefined) {
    if (!Array.isArray(project.deliveryAgentIds) || !project.deliveryAgentIds.every(text)) throw Error('Invalid deliveryAgentIds');
    return [...new Set(project.deliveryAgentIds)];
  }
  // A plan must still be signed off before an assignment can be sent. Never
  // infer developer authority from an unrelated or privileged Graph role.
  const reserved = new Set(Object.values(config.roleBindings ?? {}));
  const agents = await host.agents.list({companyId});
  return agents.filter(a => a.role === 'engineer' && !reserved.has(a.id) && !a.deletedAt &&
    ['active','running','idle'].includes(a.status) && a.companyId === companyId).map(a => a.id);

}

export const hosted = run => run?.packId === 'adlc' && run.graph?.id === 'implementation' && ['0.1.16', '0.1.17'].includes(run.graph.version);
const attempts = (run,id) => run.nodeStates[id]?.attempts ?? [];
const methods = item => item?.output?.adlcProductMethods;
const build = 'build-tickets', gate = 'implementation-gate';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = s => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const text = x => typeof x === 'string' && x.trim().length > 0;

export function repairContext(run,nodeId,decisions) {
  const history = attempts(run,nodeId);
  const rejected = history.slice(history.findLastIndex(a => a.supervisorReview?.outcome === 'accept')+1)
    .filter(a => a.supervisorReview?.outcome === 'rework');
  const returns = attempts(run,gate).filter(a => a.outcome === 'rework');
  const id = rejected.at(-1)?.supervisorReview.decisionId ?? returns.at(-1)?.decisionId;
  const decision = decisions.find(d => d.id === id && d.runId === run.id);
  const gateTarget = run.graph.nodes.find(node => node.id === gate)?.reworkTarget;
  const rounds = Math.max(rejected.length, nodeId === gateTarget ? returns.length : 0);
  return { rounds, reason: decision?.reason, scope: decision?.evidence?.find(e => e.kind === 'rework_scope'),
    ...(id && { instruction: 'Check the delta, prior blockers and impacted regressions. Report new blockers. Keep all final head checks.' }),
    ...(rounds >= 2 && { required: 'Include repairDecision with rootCause, choice and evidenceRef in the primary payload.' }) };
}

export function assertRepair(run,nodeId,payloads) {
  if (!hosted(run) || !repairContext(run,nodeId,[]).required) return;
  const key = run.graph.nodes.find(n => n.id === nodeId)?.produces?.[0];
  if (!['rootCause','choice','evidenceRef'].every(k => text(payloads?.[key]?.repairDecision?.[k])))
    throw Error('Repeated returns require repairDecision with rootCause, choice and evidenceRef');
}

export function ticketPlan(run,decisions) {
  const plan = methods(run.nodeStates['plan-tickets'])?.technical_tickets;
  if (run.nodeStates['plan-tickets']?.status !== 'completed' || !plan?.tickets?.length)
    throw Error('Approved ticket plan required');
  const previous = attempts(run,build).at(-1);
  const ledger = methods(previous)?.completion_ledger;
  const priorPlan = attempts(run,'plan-tickets').filter(a => methods(a)?.technical_tickets && a.supervisorReview?.outcome === 'accept');
  const gateTarget = run.graph.nodes.find(node => node.id === gate)?.reworkTarget;
  const planUnchanged = previous?.supervisorReview?.outcome === 'rework' || gateTarget === build;
  const prior = methods(priorPlan.at(planUnchanged ? -1 : -2))?.technical_tickets;
  const { scope } = repairContext(run,build,decisions);
  const repair = captureRepair({artifacts:{technical_tickets:{value:prior},completion_ledger:{value:ledger}}},build,1,scope);
  const remaining = new Set(plan.tickets.map(t => t.id)), ordered = [];
  if (remaining.size !== plan.tickets.length) throw Error('Duplicate ticket ID');
  while (remaining.size) {
    const count = remaining.size;
    for (const t of plan.tickets) if (remaining.has(t.id) && t.blockedBy.every(id => ordered.some(p => p.id === id))) {
      ordered.push(t);
      remaining.delete(t.id);
    }
    if (count === remaining.size) throw Error('Unknown or cyclic dependency');
  }
  return { plan, ordered, repair };
}

function overlap(a,b) {
  const x = paths(a), y = paths(b);
  return !x.length || !y.length || x.some(f => y.some(g => f === g || f.startsWith(g+'/') || g.startsWith(f+'/')));
}

// A verification child is read-only. Its new execution attests the historical
// evidence without representing an old heartbeat as a current assignment.
export async function coordinateTickets(run,decisions,issue) {
  const {plan,ordered,repair} = ticketPlan(run,decisions);
  const blocked = new Set(), results = new Map();
  for (const t of ordered) if (t.blockedPrerequisites?.length || t.blockedBy.some(id => blocked.has(id))) {
    blocked.add(t.id);
    results.set(t.id,{status:'blocked'});
  }
  const candidates = repair.scope ? reusable({deliveryRepair:{...repair,scope:{...repair.scope,
    ticketIds:[...repair.scope.ticketIds,...blocked]}}},plan) : new Map();
  // A later writer can invalidate an earlier writer. Check their old evidence
  // together, without holding unrelated work behind a slow verification.
  const sources = new Map(ordered.map(t => [t.id,new Set(t.blockedBy)]));
  for (const [i,t] of ordered.entries()) for (const p of ordered.slice(0,i)) {
    if (!overlap(t,p)) continue;
    sources.get(t.id).add(p.id);
    sources.get(p.id).add(t.id);
  }
  const probes = new Map();
  function verify(t) {
    if (!probes.has(t.id)) probes.set(t.id,issue(t,'verify',candidates.get(t.id)));
    return probes.get(t.id);
  }
  async function execute(t,deps) {
    const develop = () => issue(t,'develop',null,deps.map(r=>r.head));
    if (!candidates.has(t.id) || deps.some(d=>!d.reused)) return develop();
    const required = new Set([t.id]);
    for (const id of required) {
      if (!candidates.has(id)) return develop();
      for (const source of sources.get(id)) required.add(source);
    }
    const group = ordered.filter(p=>required.has(p.id));
    const checks = await Promise.all(group.map(verify));
    if (checks.some((r,i)=>r.status==='failed' ||
        (r.status==='done' && r.head !== candidates.get(group[i].id).greenCommit))) return develop();
    const own = await verify(t);
    if (!checks.every(r=>r.status==='done')) return {status:'verifying',issueId:own.issueId,
      reason:checks.find(r=>r.reason)?.reason};
    return {...own,reused:true};
  }
  const work = new Map();
  for (const [i,t] of ordered.entries()) {
    if (blocked.has(t.id)) continue;
    const earlier = ordered.slice(0,i).filter(p => t.blockedBy.includes(p.id) || overlap(t,p) || p.assignee === t.assignee);
    work.set(t.id,(async () => {
      await Promise.all(earlier.map(p => work.get(p.id)));
      const deps = t.blockedBy.map(id => results.get(id));
      let result;
      if (deps.some(r => ['failed','blocked'].includes(r.status))) result = {status:'blocked'};
      else if (deps.some(r => r.status !== 'done') ||
          earlier.some(p => !['done','failed','blocked'].includes(results.get(p.id).status))) result = {status:'waiting'};
      else result = await execute(t,deps);
      results.set(t.id,result);
    })());
  }
  await Promise.all(work.values());
  return ordered.map(t => ({ticketId:t.id,...results.get(t.id)}));
}

export function deliveryGuide(run,nodeId) {
  if (!hosted(run)) return '';
  const notes = {
    'plan-tickets':'Assign only independent IDs in hostedDelivery.agents on the scoped Graph API. Record exact likelyFiles, baseCommit and only real dependencies.',
    'build-tickets':'Read hostedDelivery.tickets on the scoped Graph API. Graph dispatches ticket children automatically. Do not create duplicates. Collect child results and current execution IDs for the ledger. Report failed or blocked work explicitly. For scoped supervisor rework cite rework_scope with ticketIds and ref.',
    'implementation-gate':'On scoped rework include evidence {kind:"rework_scope",ticketIds:[...],ref:"impact report"}. Omit when uncertain.',
    'integrate-candidate':'Start CI on the integrated head and hand it to independent review without waiting for advisory checks. Required checks still gate merge.'
  };
  return [notes[nodeId],repairContext(run,nodeId,[]).required].filter(Boolean).join(' ');
}

export function deliveryMetrics(run,decisions,now=Date.now()) {
  const start = Date.parse(run.startedAt);
  const events = [];
  for (const [nodeId,state] of Object.entries(run.nodeStates)) for (const a of state.attempts ?? []) {
    events.push({at:a.at,nodeId,review:!!a.supervisorReview || !!a.selfReviews?.length,decision:!!a.decisionId,outcome:a.outcome});
    const review = a.supervisorReview && decisions.find(d=>d.id===a.supervisorReview.decisionId);
    if (review) events.push({at:review.at ?? review.createdAt,nodeId,reviewed:true,outcome:review.outcome});
  }
  const totals = {workMs:0,reviewMs:0,decisionMs:0,reworkMs:0,idleMs:0};
  let previous = start;
  const reviews = new Set(), repairs = new Set();
  const end = ['running','paused'].includes(run.status) ? now : Date.parse(run.updatedAt);
  for (const e of [...events.filter(e=>Number.isFinite(Date.parse(e.at))).sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)),{end:true}]) {
    const at = e.end ? end : Date.parse(e.at);
    const bucket = reviews.size ? 'reviewMs' : e.decision || (e.end && run.pendingHuman) ? 'decisionMs' :
      repairs.size ? 'reworkMs' : e.end && run.status === 'paused' ? 'idleMs' : 'workMs';
    if (Number.isFinite(at-previous)) totals[bucket] += Math.max(0,at-previous);
    previous = at;
    if (e.reviewed) reviews.delete(e.nodeId);
    else { repairs.delete(e.nodeId); if (e.review) reviews.add(e.nodeId); }
    if (e.outcome === 'rework') repairs.add(e.nodeId === gate ? 'integrate-candidate' : e.nodeId);
  }
  return totals;
}

const origin = host => 'plugin:' + host.manifest.id + ':delivery';
// Distinct native executions include ticket children, not just the lead's Graph
// dispatch. Busy wall time is the union of intervals, never their sum.
export function executionTimes(rows,start,end) {
  const ranges = [];
  let queueMs = 0, executionMs = 0;
  for (const row of rows) {
    const created = Date.parse(row.created_at);
    const began = Date.parse(row.started_at);
    const finished = row.finished_at ? Date.parse(row.finished_at) : end;
    if (!Number.isFinite(created) || !Number.isFinite(began) || !Number.isFinite(finished)) continue;
    queueMs += Math.max(0,began-created);
    executionMs += Math.max(0,finished-began);
    ranges.push([Math.max(start,began),Math.min(end,finished)]);
  }
  if (!ranges.length || !Number.isFinite(start) || !Number.isFinite(end)) return null;
  let busyMs = 0, cursor = start;
  for (const [from,to] of ranges.sort((a,b)=>a[0]-b[0])) {
    busyMs += Math.max(0,to-Math.max(cursor,from));
    cursor = Math.max(cursor,to);
  }
  return {queueMs,executionMs,busyMs,withoutExecutionMs:Math.max(0,end-start-busyMs)};
}

export async function nativeTimes(host,companyId,run) {
  try {
    const rows = await host.db.query(`SELECT DISTINCT h.id,h.created_at,h.started_at,h.finished_at
      FROM ${table(host.db.namespace,'graph_dispatch')} d JOIN public.issues i
      ON i.company_id=d.company_id AND (i.id=d.issue_id OR (i.parent_id=d.issue_id AND i.origin_kind=$3))
      JOIN public.heartbeat_runs h ON h.issue_id=i.id AND h.company_id=i.company_id AND h.scope_kind='issue'
      WHERE d.company_id=$1 AND d.graph_run_id=$2`,[companyId,run.id,origin(host)]);
    return executionTimes(rows,Date.parse(run.startedAt),
      ['running','paused'].includes(run.status) ? Date.now() : Date.parse(run.updatedAt));
  } catch { return null; }
}

export async function childRun(host,event) {
  const id = event.payload?.runId ?? event.entityId;
  if (!id) return;
  const rows = await host.db.query(`SELECT d.graph_run_id FROM public.heartbeat_runs h JOIN public.issues i
    ON i.company_id=h.company_id AND COALESCE(to_jsonb(h)->>'issue_id',to_jsonb(h)->>'native_issue_id',h.context_snapshot->>'issueId')=i.id::text
    JOIN ${table(host.db.namespace,'graph_dispatch')} d ON d.issue_id=i.parent_id AND d.company_id=i.company_id
    WHERE h.company_id=$1 AND h.id=$2 AND i.origin_kind=$3 AND d.node_id='build-tickets' AND d.phase='work'`,
    [event.companyId,id,origin(host)]);
  return rows[0]?.graph_run_id;
}

async function resultFor(host,issue,request,prior) {
  const {companyId,assigneeAgentId} = request;
  if (!issue?.id || issue.assigneeUserId || ['parentId','projectId','companyId','assigneeAgentId','originKind','originId','title']
    .some(k => issue[k] !== request[k])) throw Error('Ticket child ownership or scope changed');
  const base = {issueId:issue.id};
  if (['cancelled','canceled','blocked'].includes(issue.status)) return {...base,status:'failed'};
  if (issue.status !== 'done') return {...base,status:'running'};
  const comments = await host.issues.listComments(issue.id,companyId);
  const rows = await host.db.query(`SELECT h.id,h.status,h.started_at,h.finished_at FROM public.heartbeat_runs h
    WHERE h.company_id=$1 AND h.agent_id=$2 AND
    COALESCE(to_jsonb(h)->>'issue_id',to_jsonb(h)->>'native_issue_id',h.context_snapshot->>'issueId')=$3
    ORDER BY h.created_at DESC LIMIT 1`,[companyId,assigneeAgentId,issue.id]);
  const execution = rows[0];
  if (!execution || ['queued','running'].includes(execution.status)) return {...base,status:'running'};
  const receipts = comments.filter(c=>c.authorAgentId === assigneeAgentId &&
    c.createdByRunId === execution.id && c.issueId === issue.id && c.companyId === companyId && !c.deletedAt).flatMap(c=>{
    try { const r=JSON.parse(c.body).polyforgeTicket; return r?.executionId === execution.id ? [r] : []; }
    catch { return []; }
  });
  const row = receipts[0];
  if (execution.status !== 'succeeded' || receipts.length !== 1 || !sha(row.greenCommit) ||
      row.functional?.outcome !== 'pass' || !text(row.functional.evidenceRef) || !text(row.selfReviewRef) ||
      !sha(row.redCommit) || row.redCommit === row.greenCommit || !text(row.worktree) ||
      (prior && !isDeepStrictEqual({...prior,executionId:execution.id},row)))
    return {...base,status:'failed'};
  const elapsed = (from,to) => Number.isFinite(Date.parse(to)-Date.parse(from)) ?
    Math.max(0,Date.parse(to)-Date.parse(from)) : null;
  return {...base,status:'done',head:row.greenCommit,row,
    queueMs:elapsed(issue.createdAt,execution.started_at), executionMs:elapsed(execution.started_at,execution.finished_at)};
}

export async function nativeTickets({host,companyId,run,decisions,parentId,lead,agents,persistence,eligible,readOnly=false}) {
  const attempt = nodeAttemptNumber(run.nodeStates[build]);
  const plan = methods(run.nodeStates['plan-tickets']).technical_tickets;
  const planHash = hash(plan);
  const results = await coordinateTickets(run,decisions,async (t,phase,prior,heads=[])=>{
    try {
      if (!agents.includes(t.assignee) || t.assignee === lead) throw Error('Unbound or non-independent developer');
      const originId = hash([companyId,run.id,attempt,parentId,planHash,t.id,phase]);
      const operationId = 'delivery:'+originId;
      const lookup = {companyId,originId,originKind:origin(host)};
      const request = {...lookup,projectId:run.input.projectId,parentId,inheritExecutionWorkspaceFromIssueId:parentId,assigneeAgentId:t.assignee,status:'todo',priority:'medium',
        title:'['+t.id+'] '+phase+' ticket',
        description:[
          prior ? 'Read only. Verify the exact prior commits, base, environment, file scope and tests. If valid repeat the prior row with your new executionId. On doubt report invalid.' :
            'Use your own isolated git worktree at the base plus dependency commits. Commit red test first. Implement and check the approved acceptance once. Publish the green commit on a unique accessible ticket branch. Self-review the diff using those results. Never merge.',
          'Before marking done post one JSON comment {"polyforgeTicket":{...}} containing the ledger row with ticketId, executionId (your heartbeat ID), worktree, redCommit, greenCommit, selfReviewRef and functional {outcome:"pass",evidenceRef}. On failure post the same envelope with executionId and outcome "failed".',
          JSON.stringify({ticket:t,baseCommit:plan.baseCommit,heads,prior,contractPins:run.contract_pins})
        ].join('\n')};
      const found = await host.issues.list({...lookup,limit:2});
      if (found.length > 1) throw Error('Duplicate ticket children');
      let child = found[0];
      if (child) {
        const effect = await (persistence?.getEffect ?? ((company,key)=>getEffect(host.db,company,key)))(companyId,operationId);
        if (!effect || effect.outcome === 'confirmed_failure' || !isDeepStrictEqual(
            typeof effect.request === 'string' ? JSON.parse(effect.request) : effect.request,request) ||
            (effect.outcome === 'confirmed_success' && effect.result?.issueId !== child.id))
          throw Error('Ticket does not match its durable dispatch intent');
        if (!readOnly && effect.outcome === 'unknown') await persistence.reconcileEffect(companyId,operationId,{issueId:child.id});
      }
      if (!child && !readOnly) {
        const agent = await host.agents.get(t.assignee,companyId);
        if (!agent || agent.id !== t.assignee || (agent.companyId && agent.companyId !== companyId) ||
            ['paused','terminated','pending_approval','error'].includes(agent.status) || !(await eligible())) throw Error('Ticket no longer eligible');
        const claim = await persistence.beginEffect(companyId,operationId,request);
        if (claim.owner) {
          child = await host.issues.create(request);
          await persistence.confirmEffect(companyId,operationId,'confirmed_success',{issueId:child.id});
        } else if (claim.result?.issueId) child = await host.issues.get(claim.result.issueId,companyId);
      }
      if (!child) return {status:readOnly?'ready':'unknown'};
      const result = await resultFor(host,child,request,prior);
      if (result.row && result.row.ticketId !== t.id) return {status:'failed'};
      return result;
    } catch (error) { return {status:'held',reason:error.message}; }
  });
  if (!readOnly && results.every(r=>['done','failed','blocked'].includes(r.status)) && await eligible()) {
    const key = 'delivery-ready:'+hash([companyId,run.id,parentId,attempt]);
    const body = 'Ticket processing finished. Read hostedDelivery.tickets on the scoped Graph API, review the results and submit the completion ledger. Report blocked or failed work explicitly.';
    const claim = await persistence.beginEffect(companyId,key,{parentId,body});
    if (claim.owner) {
      const comment = await host.issues.createComment(parentId,body,companyId);
      await persistence.confirmEffect(companyId,key,'confirmed_success',{commentId:comment.id});
    }
  }
  return results;
}
