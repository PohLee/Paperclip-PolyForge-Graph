import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GraphEngine } from '../../src/core/index.mjs';
import { decisionKernel } from '../../src/plugin/trusted-pack-adapters.mjs';
import { createDecisionShadow, decisionContractPin, graphLegacyFor, replayGraphPacks } from '../../src/plugin/decision-shadow.mjs';
import { pack as adlc } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import { pack as creative } from '../../../PolyForge-Stacks/shared/adlc-creative-team/index.mjs';

const { decide, checkInvariants, tallyVotes, negotiateContract, legacyGraphRoute, legacyPortableRoute, buildReplaySubjects,
  runShadow, compareHosts, canonicalJson } = decisionKernel;

const vectorFile = new URL('../../../PolyForge-Stacks/shared/adlc/decision/vectors/decision-vectors.v1.json', import.meta.url);
const vectorBytes = readFileSync(vectorFile);
const vectors = JSON.parse(vectorBytes.toString('utf8'));

const merge = (base, patch) => {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [key, value] of Object.entries(patch)) out[key] = merge(out[key], value);
  return out;
};
const expand = vector => {
  const patch = structuredClone(vector.patch ?? {});
  if (Array.isArray(patch.delegations)) {
    patch.delegations = patch.delegations.map(({ $from, ...override }) => ({ ...structuredClone(vectors.delegationTemplates[$from]), ...override }));
  }
  return merge(structuredClone(vectors.base), patch);
};

const human = { id: 'user-1', kind: 'human', roles: ['human-owner'], executionId: 'ui-1' };

test('Graph is pinned to the exact vector file that Portable ships', () => {
  assert.equal(`sha256:${createHash('sha256').update(vectorBytes).digest('hex')}`, decisionContractPin.vectorDigest,
    'Update decisionContractPin in src/plugin/decision-shadow.mjs together with the Stacks vectors and contract-pin.json');
  assert.equal(decisionContractPin.contractVersion, vectors.contractVersion);
});

test('the Graph build of the shared contract passes every shared vector', () => {
  for (const vector of vectors.vectors) {
    const input = expand(vector);
    const out = decide(input);
    assert.equal(out.outcome, vector.expect.outcome, `${vector.id}: ${JSON.stringify(out)}`);
    if (vector.expect.decider) assert.equal(out.decider, vector.expect.decider, vector.id);
    for (const reason of vector.expect.reasonsInclude ?? []) assert.ok(out.reasons.includes(reason), `${vector.id}: ${out.reasons}`);
    assert.deepEqual(checkInvariants(input, out), [], vector.id);
  }
  for (const vector of vectors.tallyVectors) assert.equal(tallyVotes(vector.policy, vector.votes).state, vector.expect.state, vector.id);
  for (const vector of vectors.negotiationVectors) assert.equal(negotiateContract(vector.producer, vector.consumer).route, vector.expect.route, vector.id);
});

async function engineWith(type, rule, role, decisionShadow, mode = 'manual') {
  const engine = new GraphEngine({ decisionShadow });
  const graph = { id: 'sample', version: '1', start: 'gate', nodes: [
    { id: 'gate', type: 'decision', decisionType: type, ...(role && { role }), outcomes: ['accept', 'hold'] }, { id: 'end', type: 'end' }],
  edges: [{ from: 'gate', to: 'end', when: 'accept' }] };
  await engine.registerPack({ id: 'shape', version: '1', graphs: [graph], decisionRules: [{ type, mode: 'manual', requiredEvidence: [], ...rule }] });
  const run = await engine.startRun({ packId: 'shape', packVersion: '1', graphId: 'sample', actor: human, mode, idempotencyKey: `k-${type}-${mode}` });
  return { engine, run };
}

test('frozen Graph legacy router equals the real engine for every rule shape and a missing rule', async () => {
  const shapes = [
    ['human-only', { requiresHuman: true, allowedKinds: ['human'], allowedRoles: ['human-owner'] }, 'cpo'],
    ['agent-role-allowed', { allowedKinds: ['agent', 'human'], allowedRoles: ['cpo'] }, 'cpo'],
    ['agent-role-not-allowed', { allowedKinds: ['agent', 'human'], allowedRoles: ['cto-caio'] }, 'cpo'],
    ['agent-only', { allowedKinds: ['agent'], allowedRoles: ['cpo'] }, 'cpo'],
    ['agent-only-role-not-allowed', { allowedKinds: ['agent'], allowedRoles: ['cto-caio'] }, 'cpo'],
    ['human-kind-only', { allowedKinds: ['human'] }, 'cpo']
  ];
  for (const [name, rule, role] of shapes) {
    const { engine, run } = await engineWith(name, rule, role);
    const item = (await engine.getWorkItems(run.id)).find(entry => entry.nodeId === 'gate');
    const expected = legacyGraphRoute({ node: { role }, rule: { type: name, mode: 'manual', ...rule } });
    assert.equal(item.kind, expected.route, `${name}: ${JSON.stringify(item)}`);
  }
});

test('the shadow observer cannot change what the engine returns, even when it throws', async () => {
  const rule = { allowedKinds: ['agent', 'human'], allowedRoles: ['cpo'] };
  const plain = await engineWith('approve', rule, 'cpo', undefined);
  const baseline = await plain.engine.getWorkItems(plain.run.id);
  const shadow = createDecisionShadow();
  const watched = await engineWith('approve', rule, 'cpo', shadow);
  assert.deepEqual(await watched.engine.getWorkItems(watched.run.id), baseline);
  assert.equal(shadow.records().length, 1);
  const [record] = shadow.records();
  assert.equal(record.host, 'graph');
  assert.deepEqual(record.assumptions, ['evidence-complete', 'risk-low', 'no-delegation', 'work-item-is-run-id']);
  assert.equal(record.legacy.decider, 'agent');
  const failing = await engineWith('approve', rule, 'cpo', { observe() { throw new Error('observer failure'); } });
  assert.deepEqual(await failing.engine.getWorkItems(failing.run.id), baseline);
  const sinkFails = createDecisionShadow({ sink() { throw new Error('sink failure'); } });
  const withBadSink = await engineWith('approve', rule, 'cpo', sinkFails);
  assert.deepEqual(await withBadSink.engine.getWorkItems(withBadSink.run.id), baseline);
});

test('repeated polling records one shadow entry per distinct difference', async () => {
  const shadow = createDecisionShadow();
  const { engine, run } = await engineWith('approve', { requiresHuman: true, allowedKinds: ['human'], allowedRoles: ['human-owner'] }, 'cpo', shadow);
  for (let index = 0; index < 5; index++) await engine.getWorkItems(run.id);
  assert.equal(shadow.records().length, 1);
  assert.equal(shadow.records()[0].legacy.human, true);
});

test('a decision with no rule in the run mode is reported as blocked and the shadow keeps the mode lock', async () => {
  const shadow = createDecisionShadow();
  const { engine, run } = await engineWith('approve', { allowedKinds: ['agent'], allowedRoles: ['cpo'] }, 'cpo', shadow, 'assisted');
  const item = (await engine.getWorkItems(run.id)).find(entry => entry.nodeId === 'gate');
  assert.equal(item.kind, 'blocked');
  assert.equal(shadow.records()[0].difference.kind, 'equivalent');
  assert.equal(shadow.records()[0].next.outcome, 'deny');
});

test('Graph shadow replay over every shipped pack meets the P0-3 exit criteria', () => {
  const { records, summary } = replayGraphPacks([adlc, creative]);
  assert.ok(summary.total > 1000);
  assert.deepEqual(records.filter(record => record.difference.kind === 'unknown').slice(0, 3), []);
  assert.deepEqual(records.filter(record => record.difference.kind === 'defect').slice(0, 3), []);
  assert.ok(summary.exitCriteria.unknownIsZero && summary.exitCriteria.defectIsZero);
  for (const record of records.filter(entry => entry.difference.kind === 'expected-removal')) {
    assert.ok(record.difference.controlId && vectors.vectors.some(vector => vector.id === record.difference.vectorId), record.id);
  }
});

test('Portable and Graph reach the same conclusion for equal inputs on every shipped node', () => {
  const rulesFor = (pack, type, mode) => pack.decisionRules.filter(rule => rule.type === type && rule.mode === mode);
  const portable = runShadow(buildReplaySubjects({ packs: [adlc, creative], host: 'portable',
    legacyFor: ({ node, mode, approvalMode, pack }) => legacyPortableRoute({ approvalMode, node: { role: node.role, rules: rulesFor(pack, node.decisionType, mode) } }) })).records
    .filter(record => record.approvalMode === 'signed');
  const graph = replayGraphPacks([adlc, creative]).records;
  assert.equal(portable.length, graph.length);
  assert.deepEqual(compareHosts(portable, graph), []);
  const unexplained = portable.filter((record, index) => canonicalJson(record.legacy) !== canonicalJson(graph[index].legacy) &&
    (record.legacy.human !== graph[index].legacy.human));
  assert.deepEqual(unexplained, [], 'legacy permission differences between hosts must be zero or documented');
});

test('graphLegacyFor mirrors the engine rule lookup for a real shipped node', () => {
  const node = { role: 'cpo', decisionType: 'requirements-acceptance' };
  assert.equal(graphLegacyFor({ node, mode: 'assisted', pack: adlc }).route, 'human');
  assert.equal(graphLegacyFor({ node: { role: 'cpo', decisionType: 'backlog-routing' }, mode: 'assisted', pack: adlc }).route, 'agent');
  assert.equal(graphLegacyFor({ node: { role: 'cpo', decisionType: 'no-such-type' }, mode: 'assisted', pack: adlc }).route, 'blocked');
});
