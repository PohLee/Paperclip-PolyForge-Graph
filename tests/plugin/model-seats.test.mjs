import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pack } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import * as seatRules from '../../../PolyForge-Stacks/shared/adlc/product-method-contracts.mjs';
import { planModelSeats, seatUnavailable } from '../../src/plugin/model-seats.mjs';
import { createSeatDispatch } from '../../src/plugin/seat-dispatch.mjs';
import { reconcileSeatRuntime } from '../../src/plugin/seat-runtime.mjs';
import { projectReviewRun } from '../../src/plugin/review-context.mjs';

const agents = [
  { id: 'claude', adapterType: 'claude_local', adapterConfig: { model: 'default-claude' } },
  { id: 'codex', adapterType: 'codex_local', adapterConfig: { model: 'default-codex' } },
  { id: 'open', adapterType: 'opencode_local', adapterConfig: { model: 'default-open' } },
];

for (const version of ['0.1.14', '0.1.15', '0.1.16']) test('implementation council isolates authors on ' + version, async () => {
  const roles = ['cto-caio','qa-engineer','security-engineer'];
  const members = ['council-a','council-b','council-c'].map((id,i) => ({id,type:'task',role:roles[i],
    seat:{name:id,distinctVendor:true,minSeats:3,onUnavailable:'wait',waitDeadlineMs:900000}}));
  const project = { modelVendors:{'default-open':'google'}, seatGroups:{implementation:[{'council-a':true}]} };
  const resolve = createSeatDispatch({manifest:{id:'plugin'},agents:{list:listing(agents)},config:{get:async()=>({adlcProjects:{project}})}},seatRules);
  const run = {id:'pilot',packId:'adlc',graph:{id:'implementation',version,nodes:members},nodeStates:{},input:{projectId:'project'}};
  const args = {run,companyId:'company',attempt:1,config:{roleBindings:Object.fromEntries(roles.map((role,i)=>[role,agents[i].id]))},
    engine:{listDecisions:async()=>[],recordDecision:async()=>({at:new Date().toISOString()})}};
  const selected = await Promise.all(members.map(node=>resolve({...args,node})));
  assert.equal(new Set(selected.map(r=>r.selection.vendor)).size,3);
  run.nodeStates['integrate-candidate']={attempts:[{actor:{id:agents[0].id}}]};
  assert.equal((await resolve({...args,node:members[0]})).status,'waiting_seats');
});
const rules = {
  resolveSeatOrder(layers) {
    return Object.assign({}, layers.paperclipAgent, layers.companyProfile, layers.projectProfile,
      layers.projectNodeSeat, layers.runOverride);
  },
  checkSeatConstraints(assignments, declaration) {
    assert.ok(assignments.length >= declaration.minSeats);
    if (declaration.distinctVendor) assert.equal(new Set(assignments.map(seat => seat.vendor)).size, assignments.length);
  },
};
const declaration = name => ({ name, minSeats: 2, distinctVendor: true });
const seats = [
  { name: 'a', declaration: declaration('a'), boundAgentId: 'claude', layers: {
    companyProfile: { model: 'company', reasoning: 'high' }, projectProfile: { model: 'project' },
    projectNodeSeat: { model: 'node' }, runOverride: { model: 'run' },
  } },
  { name: 'b', declaration: declaration('b'), boundAgentId: 'codex', roleAgentIds: ['codex', 'open'], layers: {
    projectProfile: { harness: 'codex_local', fallback: [
      { harness: 'claude_local', model: 'claude-model' },
      { harness: 'opencode_local', model: 'open-model' },
    ] },
  } },
];
const input = { seats, agents, rules, project: { modelVendors: { 'open-model': 'provider-open' } } };

// The SDK reads `input.companyId`; a bare company string reaches the Host as undefined.
const listing = agents => async input => {
  assert.equal(typeof input?.companyId, 'string', 'agents.list needs { companyId }');
  assert.equal(input.limit, undefined, 'seat planning must see every company agent');
  return agents;
};

test('seat overrides use the highest layer and preserve Agent defaults when no override was requested', () => {
  const [a, b] = planModelSeats(input);
  assert.deepEqual(a.adapterConfig, { model: 'run', effort: 'high' });
  assert.equal(b.agentId, 'codex');
  assert.equal(b.requested.model, 'default-codex');
  assert.deepEqual(b.adapterConfig, {});
  assert.deepEqual(b.actual, { harness: 'unverified', model: 'unverified' });
});

test('fallback requires infrastructure failure and rechecks vendors with existing seats pinned', () => {
  const [a, b] = planModelSeats(input);
  const pinned = { a, b };
  assert.equal(planModelSeats({ ...input, pinned, failureBySeat: { b: { code: 'tests_failed' } } }), null);
  assert.equal(planModelSeats({ ...input, pinned, failureBySeat: { b: { code: 'ETIMEDOUT' } } }), null);
  const [, fallback] = planModelSeats({ ...input, pinned, failureBySeat: { b: { status: 429 } } });
  assert.equal(fallback.agentId, 'open');
  assert.equal(fallback.fallbackReason, 'http_429');
  assert.equal(fallback.fallbackIndex, 1);
  for (const code of ['provider_quota', 'adapter_engine_unavailable']) {
    const [, nativeFallback] = planModelSeats({ ...input, pinned, failureBySeat: { b: { code } } });
    assert.equal(nativeFallback.agentId, 'open');
    assert.equal(nativeFallback.fallbackReason, code);
  }
  assert.equal(planModelSeats({ ...input, pinned, seats: [seats[0], { ...seats[1], roleAgentIds: ['codex'] }],
    failureBySeat: { b: { status: 429 } } }), null);
  assert.equal(seatUnavailable({ onUnavailable: 'wait', waitDeadlineMs: 100 }, 1, 100), 'waiting_seats');
  assert.equal(seatUnavailable({ onUnavailable: 'wait', waitDeadlineMs: 100 }, 1, 101), 'escalate');
  assert.equal(seatUnavailable({ onUnavailable: 'wait', waitDeadlineMs: 100 }, 1, 150, 50), 'waiting_seats');
  assert.equal(seatUnavailable({ onUnavailable: 'wait', waitDeadlineMs: 100 }, 1, 151, 50), 'escalate');
  assert.equal(seatUnavailable({ onUnavailable: 'block' }, 1, 101), 'blocked');
});

test('a timeout without confirmed retry safety records runtime provenance and leaves the attempt in place', async () => {
  const records = [];
  const selection = planModelSeats(input)[0];
  await reconcileSeatRuntime({
    event: { companyId: 'company', entityId: 'agent-run', eventType: 'agent.run.failed',
      payload: { adapterType: 'claude_local', error: { code: 'ETIMEDOUT' } } },
    host: { manifest: { id: 'plugin' }, issues: { get: async () => ({ status: 'done' }) } },
    engine: { recordDecision: async input => { records.push(input); return input; } },
    runs: { run: { id: 'run', status: 'running', input: {}, nodeStates: { node: { status: 'pending', attempts: [] } } } },
    decisions: [{ type: 'model-seat-dispatch', runId: 'run', nodeId: 'node', evidence: [{ attempt: 1, selection }] }],
    getDispatch: async () => ({ agent_run_id: 'agent-run', issue_id: 'issue' }),
    dispatch: { retryNode: () => assert.fail('Unexpected retry') },
  });
  assert.deepEqual(records[0].evidence[0].actual, { harness: 'claude_local', model: 'unverified' });
  assert.equal(records[0].evidence[0].fallback, false);
});

test('native failures retry a read-only seat only for reported infrastructure errors', async () => {
  const selection = planModelSeats(input)[0];
  for (const [status, errorCode, expected] of [
    ['failed', 'provider_quota', 'provider_quota'],
    ['timed_out', null, 'timeout'],
    ['failed', 'acpx_turn_failed', null],
  ]) {
    let decision, retries = 0;
    await reconcileSeatRuntime({
      event: { companyId: 'company', entityId: 'agent-run', eventType: 'agent.run.failed',
        payload: { status, errorCode, error: 'provider_quota' } },
      host: { manifest: { id: 'plugin' }, config: { get: async () => ({
        adlcProjects: { project: { sideEffectFreeNodes: { review: ['inspect'] } } },
      }) }, issues: { get: async () => ({ status: 'todo', assigneeAgentId: 'claude' }) } },
      engine: { recordDecision: async input => { decision = input; return input; } },
      runs: { run: { id: 'run', status: 'running', graph: { id: 'review' }, input: { projectId: 'project' },
        nodeStates: { inspect: { status: 'pending', attempts: [] } } } },
      decisions: [{ type: 'model-seat-dispatch', runId: 'run', nodeId: 'inspect', evidence: [{ attempt: 1, selection }] }],
      getDispatch: async () => ({ agent_run_id: 'agent-run', issue_id: 'issue', agent_id: 'claude' }),
      dispatch: { retryNode: async () => { retries++; return { nextAttempt: null }; } },
    });
    assert.equal(decision.evidence[0].failure, expected);
    assert.equal(retries, expected ? 1 : 0);
  }
});

test('declared seats require configuration and a resumed seat wait uses new keys', async () => {
  const node = { id: 'goldfish', role: 'internal-product-analyst', seat: { name: 'goldfish', onUnavailable: 'wait' } };
  const config = { adlcProjects: { project: {} } };
  const resolve = createSeatDispatch({ manifest: { id: 'plugin' }, config: { get: async () => config },
    agents: { list: listing([]) } }, rules);
  const keys = [];
  const engine = { listDecisions: async () => [],
    recordDecision: async ({ idempotencyKey }) => { keys.push(idempotencyKey); return { at: '2000-01-01T00:00:00Z' }; },
    pauseRun: async ({ idempotencyKey }) => keys.push(idempotencyKey) };
  const run = { id: 'run', packId: 'adlc', graph: { id: 'requirements-baseline', nodes: [node] }, input: { projectId: 'project' } };
  const args = { companyId: 'company', engine, run, node, config: {}, attempt: 1 };
  assert.equal((await resolve(args)).status, 'blocked');
  config.adlcProjects.project.seatGroups = { 'requirements-baseline': [{ goldfish: { ...node.seat, onUnavailable: 'block' } }] };
  const group = config.adlcProjects.project.seatGroups['requirements-baseline'][0];
  group['draft-requirements'] = { name: 'pm-author' };
  assert.match((await resolve(args)).reason, /draft-requirements has no Graph seat declaration/);
  delete group['draft-requirements'];
  assert.equal((await resolve(args)).status, 'waiting_human');
  run.resumeCount = 1;
  assert.equal((await resolve(args)).status, 'waiting_human');
  assert.equal(new Set(keys).size, 4);
});

test('a project seat name cannot substitute for a declaration on a pinned Graph node', async () => {
  const graph = pack.graphs.find(graph => graph.id === 'technical-design' && graph.version === '0.1.1');
  const node = graph.nodes.find(node => node.id === 'comprehension-review');
  const run = { packId: 'adlc', graph, input: { projectId: 'project' } };
  const project = { seatGroups: { [graph.id]: [{
    [node.id]: { name: 'wrong-reviewer' }, 'review-prd': { name: 'spec-author' },
  }] } };
  const resolve = createSeatDispatch({ config: { get: async () => ({ adlcProjects: { project } }) } }, rules);
  assert.deepEqual(await resolve({ run, node, config: {}, attempt: 1 }), {
    status: 'blocked', reason: 'Model seat group member review-prd has no Graph seat declaration',
  });
});

test('technical design resolves the reviewer exclusion against the pinned author seat', async () => {
  const graph = pack.graphs.find(graph => graph.id === 'technical-design' && graph.version === '0.1.1');
  const node = graph.nodes.find(node => node.id === 'comprehension-review');
  const run = { id: 'run', packId: 'adlc', graph, input: { projectId: 'project' } };
  const project = {};
  const resolve = createSeatDispatch({
    config: { get: async () => ({ adlcProjects: { project } }) },
    manifest: { id: 'plugin' }, agents: { list: listing(agents) },
  }, seatRules);
  const engine = { listDecisions: async () => [], recordDecision: async () => ({ at: '2000-01-01T00:00:00Z' }) };
  const config = { roleBindings: { 'principal-engineer': 'claude', 'lead-engineer': 'claude' } };
  const args = { companyId: 'company', engine, run, node, config, attempt: 1 };
  assert.match((await resolve(args)).reason, /no project configuration/);
  project.seatGroups = { [graph.id]: [{
    [node.id]: { name: 'wrong-reviewer' }, 'draft-technical-design': { name: 'wrong-author' },
  }] };
  assert.equal((await resolve(args)).status, 'blocked');
  config.roleBindings['lead-engineer'] = 'codex';
  assert.equal((await resolve(args)).selection.name, 'implementation-goldfish');
});

test('an ordinary task inherits Paperclip unless a project selects a node model', async () => {
  const node = { id: 'attribute-b', type: 'task', role: 'principal-engineer' };
  const project = {};
  const resolve = createSeatDispatch({ manifest: { id: 'plugin' }, agents: { list: listing(agents) },
    config: { get: async () => ({ adlcProjects: { project } }) } }, seatRules);
  const args = { run: { id: 'run', packId: 'adlc', graph: { id: 'retro-correct', nodes: [node] }, input: { projectId: 'project' } },
    node, companyId: 'company', engine: { listDecisions: async () => [] }, config: { roleBindings: { 'principal-engineer': 'codex' } }, attempt: 1 };
  assert.equal(await resolve(args), null);
  project.seats = { 'attribute-b': { model: 'review-model', reasoning: 'high' } };
  assert.deepEqual((await resolve(args)).selection.adapterConfig, { model: 'review-model', modelReasoningEffort: 'high' });
});

test('the product council plans all three declared vendors together even with a partial project group', async () => {
  const graph = pack.graphs.find(item => item.id === 'requirements-baseline' && item.version === '0.1.4');
  const members = graph.nodes.filter(node => node.produces?.includes('product_council_opinion'));
  const project = { modelVendors: { 'default-open': 'google' },
    seatGroups: { [graph.id]: [{ [members[0].id]: true }] } };
  const resolve = createSeatDispatch({ manifest: { id: 'plugin' }, agents: { list: listing(agents) },
    config: { get: async () => ({ adlcProjects: { project } }) } }, seatRules);
  const args = { companyId: 'company', run: { id: 'run', packId: 'adlc', graph, input: { projectId: 'project' } },
    engine: { listDecisions: async () => [], recordDecision: async () => ({ at: new Date().toISOString() }) },
    config: { roleBindings: Object.fromEntries(members.map((node, index) => [node.role, agents[index].id])) }, attempt: 1 };
  const vendors = [];
  for (const node of members) vendors.push((await resolve({ ...args, node })).selection.vendor);
  assert.deepEqual(vendors, ['anthropic', 'openai', 'google']);
  project.modelVendors['default-open'] = 'openai';
  assert.equal((await resolve({ ...args, node: members[0] })).status, 'waiting_seats');
  project.modelIdentities = {
    'default-codex': { family: 'astra', version: '6' },
    'default-open': { family: 'astra', version: '6.2' },
  };
  const fallback = (await resolve({ ...args, node: members[0] })).selection;
  assert.equal(fallback.diversity, 'family-or-version');
  assert.equal(fallback.vendorCount, 2);
  project.modelIdentities['default-open'].version = '6';
  assert.equal((await resolve({ ...args, node: members[0] })).status, 'waiting_seats');
});

test('arena uses three vendors, P2 blind judges, then P3/P4/P5 and P6 human escalation', async () => {
  const graph = pack.graphs.find(g => g.id === 'requirements-baseline' && g.version === '0.1.4');
  const ids = ['a','b','c','d','e'];
  const pool = ids.map(id => ({ id, adapterType: 'opencode_local', adapterConfig: { model: id } }));
  const project = { arenaAgentIds: ids, modelVendors: { a: 'X', b: 'Y', c: 'X', d: 'Y', e: 'Z' },
    modelIdentities: Object.fromEntries(ids.map(id => [id, { family: id }])) };
  const resolve = createSeatDispatch({ config: { get: async () => ({ adlcProjects: { project } }) },
    agents: { list: listing(pool) }, manifest: { id: 'plugin' } }, seatRules);
  const decisions = [];
  let paused = false;
  const engine = { listDecisions: async () => decisions, pauseRun: async () => { paused = true; },
    recordDecision: async () => ({ at: new Date().toISOString() }) };
  const run = { id: 'arena', input: { projectId: 'project' }, packId: 'adlc', graph };
  const seat = id => resolve({ run, engine, companyId: 'company', config: {}, attempt: 1,
    node: graph.nodes.find(n => n.id === id) });
  const first = (await seat('judge')).selection;
  assert.equal(first.vendor, 'Z');
  assert.equal(first.reviewTier, 'P1');
  pool.pop();
  for (const nodeId of ['candidate-a', 'candidate-b', 'judge', 'judge-peer']) {
    const { selection } = await seat(nodeId);
    assert.equal(selection.reviewTier, 'P2');
    decisions.push({ type: 'model-seat-dispatch', actor: { kind: 'system' }, nodeId, evidence: [{ selection, attempt: 1 }] });
  }
  assert.deepEqual(decisions.map(d => d.evidence[0].selection.vendor), ['X','Y','X','Y']);
  decisions.length = 0;
  pool.pop();
  assert.equal((await seat('judge')).selection.reviewTier, 'P3');
  project.seats = { 'candidate-b': { model: 'b' }, 'candidate-a': { model: 'a' }, judge: { model: 'c' } };
  assert.equal((await seat('judge')).selection.reviewTier, 'P4');
  project.modelVendors.b = 'X';
  assert.equal((await seat('judge')).selection.reviewTier, 'P5');
  project.strictReviewVendors = true;
  assert.equal((await seat('judge')).status, 'waiting_human');
  assert.ok(paused);
  assert.equal((await seat('judge')).reviewTier, 'P6');
  project.strictReviewVendors = false;
  project.modelIdentities.c = project.modelIdentities.a;
  assert.equal((await seat('judge')).status, 'waiting_human');
});

test('projected judge packets expose only the rubric and anonymous content in opposite orders', () => {
  const graph = pack.graphs.find(g => g.id === 'requirements-baseline' && g.version === '0.1.4');
  const completed = output => ({ attempts: [{ actor: { executionId: 'hidden-session' }, output, evidence: ['hidden'] }] });
  const run = { graph, id: 'arena', packId: 'adlc', input: { reviewModels: ['hidden'] }, nodeStates: {
    'classify-scope': completed({ adlcProductMethods: { product_scope: { rubric: ['a','b','c'] } } }),
    'candidate-a': completed({ draft_a: { text: 'text one', vendor: 'hidden' } }),
    'candidate-b': completed({ draft_b: { text: 'text two', model: 'hidden' } }),
    judge: completed({ arena_report: { feedback: 'hidden' } }),
  } };
  const first = projectReviewRun(run, 'judge'), peer = projectReviewRun(run, 'judge-peer');
  assert.doesNotMatch(JSON.stringify([first,peer]), /hidden/);
  assert.equal(first.input.left, peer.input.right);
  assert.equal(first.input.right, peer.input.left);
  assert.deepEqual(new Set([first.input.left, first.input.right]), new Set(['text one','text two']));
});

test('review planning searches all eligible assignments before relaxing vendor diversity', () => {
  const agents = ['a','b','c','d','e'].map(id => ({ id, adapterType: 'opencode_local', adapterConfig: { model: id } }));
  const seats = [['a'],['b','d'],['c','e']].map(ids => ({
    name: ids[0], boundAgentId: ids[0], roleAgentIds: ids,
    declaration: { name: ids[0], minSeats: 3, distinctVendor: true, onUnavailable: 'block' },
    layers: { projectProfile: { harness: 'opencode_local' } },
  }));
  const project = { modelVendors: { a: 'one', b: 'one', c: 'one', d: 'two', e: 'three' }, modelIdentities: {
    a: { family: 'Astra', version: '6.2' }, b: { family: 'Astra', version: '6' }, c: { family: 'Sol', version: '6.2' },
  } };
  const plan = () => planModelSeats({ seats, agents, project, rules: seatRules });
  assert.deepEqual(plan().map(s => s.agentId), ['a','d','e']);
  for (const seat of seats) seat.layers = {};
  assert.deepEqual(plan().map(s => s.agentId), ['a','d','e']);
  agents[4].status = 'paused';
  assert.deepEqual(plan().map(s => s.agentId), ['a','d','c']);
  agents[3].status = 'paused';
  assert.ok(plan().every(s => s.diversity === 'family-or-version'));
  project.modelIdentities.b = { family: 'astra', version: '6.2' };
  assert.equal(plan(), null);
  delete project.modelIdentities.b;
  assert.equal(plan(), null);
});
