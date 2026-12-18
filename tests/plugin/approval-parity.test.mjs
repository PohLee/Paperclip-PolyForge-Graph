import assert from 'node:assert/strict';
import test from 'node:test';
import { pack as product } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import { pack as creative } from '../../../PolyForge-Stacks/shared/adlc-creative-team/index.mjs';
import * as portableBrief from '../../../PolyForge-Stacks/runtime/approval-brief.mjs';
import * as portableRisk from '../../../PolyForge-Stacks/runtime/risk-brief.mjs';
import * as portableWording from '../../../PolyForge-Stacks/runtime/owner-language.mjs';
import * as graphBrief from '../../src/core/approval-brief.mjs';
import * as graphRisk from '../../src/core/risk-brief.mjs';
import * as graphWording from '../../src/plugin/owner-language.mjs';

const item = (id) => ({ id, risk: 'Contact details may appear in events', impact: 'Unintended disclosure',
  affected: 'Customers whose contacts are edited', safeguards: 'Event field allowlist', evidence: 'Privacy test report #42',
  residualRisk: 'Historical events were not checked', approveEffect: 'Omit the separate regression check',
  declineEffect: 'Revise the test plan', recommendation: 'Keep the check', rationale: 'Historical coverage is missing',
  approver: 'Lead engineer', whyAsked: 'The plan assigns this review to you', started: false });

test('both hosts select the same tickets for the middle risk tier, whatever the plan calls it', () => {
  const plan = { tickets: [{ id: 'A', risk: 'medium' }, { id: 'B', riskLevel: 'normal' }, { id: 'C', risk: 'low' },
    { id: 'D', riskLevel: 'high' }, { id: 'E', riskLevel: 'medium' }] };
  assert.deepEqual(graphRisk.normalTicketIds(plan), ['A', 'B', 'E']);
  assert.deepEqual(portableRisk.normalTicketIds(plan), graphRisk.normalTicketIds(plan));
  assert.deepEqual(graphRisk.middleRiskTiers, portableRisk.middleRiskTiers);
  for (const host of [graphRisk, portableRisk]) {
    assert.throws(() => host.normalTicketIds({ tickets: [{ id: 'A', risk: 'moderate' }] }), /risk classification/);
    assert.throws(() => host.normalTicketIds({ tickets: [{ id: 'A', risk: 'normal' }, { id: 'A', risk: 'medium' }] }), /unique/);
  }
});

test('a batch reply cannot cover a medium ticket that it leaves out, in either host', () => {
  const plan = { tickets: [{ id: 'A', risk: 'medium' }, { id: 'B', riskLevel: 'normal' }] };
  for (const host of [graphRisk, portableRisk]) {
    const ids = host.normalTicketIds(plan);
    assert.throws(() => host.checkBatch({ count: 1, items: [item('B')] }, ids), /Missing: A/);
    assert.equal(host.checkBatch({ count: 2, items: [item('A'), item('B')], choices: { A: 'accept' } }, ids).approved, false);
  }
  assert.deepEqual(graphRisk.checkBatch({ count: 2, items: [item('A'), item('B')] }, ['A', 'B'], 'en'),
    portableRisk.checkBatch({ count: 2, items: [item('A'), item('B')] }, ['A', 'B'], 'en'));
});

test('the portable and Graph wording catalogs give the same words in both languages', () => {
  for (const locale of ['en', 'zh-CN']) {
    const portable = portableWording.ownerCopy(locale), graph = graphWording.ownerCopy(locale);
    for (const id of graphWording.messages.keys()) {
      assert.equal(portable.title(id), graph.title(id), `${locale} title ${id}`);
      assert.equal(portable.effect(id), graph.effect(id), `${locale} effect ${id}`);
    }
    for (const id of graphWording.labels.keys()) {
      assert.deepEqual(portable.option({ id }, 'g5'), graph.option({ id }, 'g5'), `${locale} label ${id}`);
    }
    assert.deepEqual(portable.option({ id: 'skip' }, 'spike-route'), graph.option({ id: 'skip' }, 'spike-route'));
    assert.equal(portable.effect('unknown-step', [{ id: 'accept', label: 'Accept' }, { id: 'hold', label: 'Hold' }]),
      graph.effect('unknown-step', [{ id: 'accept', label: 'Accept' }, { id: 'hold', label: 'Hold' }]));
    assert.equal(portable.effect('unknown-step'), graph.effect('unknown-step'));
  }
  assert.deepEqual([...portableWording.decisions.keys()], [...graphWording.decisions.keys()]);
});

test('every shipped decision and outcome has wording in both hosts and both languages', () => {
  for (const pack of [product, creative]) for (const graph of pack.graphs) for (const node of graph.nodes) {
    if (node.type !== 'decision') continue;
    for (const locale of ['en', 'zh']) for (const host of [portableWording, graphWording]) {
      const copy = host.ownerCopy(locale);
      assert.ok(copy.title(node.id)?.trim(), `${locale} ${graph.id}@${graph.version}/${node.id}`);
      for (const outcome of node.outcomes) assert.ok(copy.option({ id: outcome }, node.id).label?.trim(), `${locale} ${node.id}/${outcome}`);
    }
  }
});

test('identical verified facts yield the same explanation in both hosts', () => {
  const input = (module) => ({ locale: 'en', copy: module === portableBrief ? portableWording.ownerCopy('en') : graphWording.ownerCopy('en'),
    node: { id: 'g5', role: 'cto-caio' }, outcome: 'accept', options: ['accept', 'hold'], mode: 'manual',
    rules: [{ requiresHuman: true, allowedKinds: ['human'], allowedRoles: ['human-owner'] }],
    nextByOutcome: { accept: 'request-merge', hold: 'verification-held' }, details: { proposalCode: 'c0de'.repeat(5) },
    graph: { id: 'verification', version: '0.1.12' } });
  for (const locale of ['en', 'zh']) {
    const render = (module) => module.renderApprovalBrief(module.buildDecisionBrief({ ...input(module), locale,
      copy: (module === portableBrief ? portableWording : graphWording).ownerCopy(locale) }));
    assert.deepEqual(render(portableBrief), render(graphBrief));
  }
});
