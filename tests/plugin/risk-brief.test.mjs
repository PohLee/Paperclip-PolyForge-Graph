import assert from 'node:assert/strict';
import test from 'node:test';
import { riskSummary } from '../../src/core/risk-brief.mjs';

const item = {
  id: 'T1', risk: 'Contact details may appear in events', impact: 'Unintended disclosure',
  affected: 'Customers whose contacts are edited', safeguards: 'Event field allowlist',
  evidence: 'Privacy test report #42', residualRisk: 'Historical events were not checked',
  approveEffect: 'Omit the separate regression check', declineEffect: 'Revise the test plan',
  recommendation: 'Keep the check', rationale: 'Historical coverage is missing',
  approver: 'Lead engineer', whyAsked: 'The plan assigns this review to you', started: false,
};

test('a classification alone cannot stand in for an impact assessment', () => {
  for (const field of Object.keys(item)) assert.throws(() => riskSummary({ ...item, [field]: undefined }), /brief/);
  assert.throws(() => riskSummary({ ...item, impact: 'TBD' }), /impact/);
  assert.match(riskSummary(item, 'zh-CN'), /Unintended disclosure/);
});

test('late approvals must account for work already done and follow-up verification', () => {
  const late = { ...item, started: true };
  assert.throws(() => riskSummary(late), /workDone, missedApprovalImpact, retest/);
  assert.match(riskSummary({ ...late, workDone: 'Code merged', missedApprovalImpact: 'Missing review',
    retest: 'Replay historical data' }), /Replay historical data/);
});

import { GraphEngine } from '../../src/core/index.mjs';
import { syncGraphDecision } from '../../src/plugin/native-decisions.mjs';
import { confirmationRisk, escalationRisk } from '../../src/core/risk-brief.mjs';

test('old runs ignore new requirements and document confirmations require an impact on new runs', () => {
  const node = { id: 'g5' };
  assert.equal(confirmationRisk({}, node, {}), '');
  assert.equal(escalationRisk({}, node, []), undefined);
  const run = { riskBriefVersion: 1 };
  assert.throws(() => confirmationRisk(run, node, {}), /riskBrief/);
  assert.match(confirmationRisk(run, node, { body: JSON.stringify({ riskBrief: item }) }), /Unintended disclosure/);
  assert.throws(() => escalationRisk(run, node, [{ kind: 'risk_brief', summary: '{}' }]), /started/);
});

test('an incomplete escalation stays actionable and a corrected request shows impact on the owner card', async () => {
  const engine = new GraphEngine();
  const actor = { id: 'owner', kind: 'human', roles: ['owner', 'human-owner'] };
  const nodeId = 'authorize-tech-debt';
  await engine.registerPack({ id: 'adlc', version: '1', graphs: [{ id: 'flow', version: '1', start: nodeId,
    nodes: [{ id: nodeId, type: 'decision', role: 'owner', outcomes: ['accept', 'hold'] }, { id: 'done', type: 'end' }],
    edges: [{ from: nodeId, to: 'done', when: ['accept', 'hold'] }] }],
    decisionRules: [{ type: nodeId, mode: 'manual', allowedKinds: ['human'], allowedRoles: ['owner'] }] });
  const { id: runId } = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'flow',
    actor, input: { paperclipIssueId: 'issue', locale: 'zh' } });
  const args = { runId, nodeId, actor, reason: 'Review the exception' };
  await assert.rejects(engine.escalateNode(args), /risk_brief/);
  assert.equal((await engine.getRun(runId)).status, 'running');
  await engine.escalateNode({ ...args, evidence: [{ kind: 'risk_brief', summary: JSON.stringify(item) }] });
  let description;
  await syncGraphDecision({ run: await engine.getRun(runId), engine, companyId: 'test', config: {},
    host: { issues: { listInteractions: async () => [], askUserQuestions: async (_, spec) => {
      description = spec.payload.questionSet.description;
      return { ...spec, id: 'card', status: 'pending' };
    } } }, control: { getSetup: async () => ({ organization: { board: { id: 'owner' } } }) } });
  assert.match(description, /可能后果：Unintended disclosure/);
  assert.match(description, /Revise the test plan/);
});

import { normalTicketIds, checkBatch } from '../../src/core/risk-brief.mjs';
test('match the entire normal-risk scope, including identities and total', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ ...item, id: 'T' + (i + 1) }));
  const tickets = items.map(({ id }) => ({ id, riskLevel: 'normal' }));
  const ids = normalTicketIds({ tickets: [...tickets, { id: 'H', riskLevel: 'high' }] });
  assert.throws(() => checkBatch({ count: 17, items: items.slice(0, 17) }, ids), /Expected 20.*T18, T19, T20/);
  assert.throws(() => checkBatch({ count: 20, items: [...items.slice(1), items[1]] }, ids), /Missing: T1/);
  assert.throws(() => checkBatch({ count: 17, items }, ids), /declared count/);
  assert.throws(() => normalTicketIds({ tickets: [...tickets, tickets[0]] }), /unique/);
  const result = checkBatch({ count: 20, items, choices: { T1: 'decline' } }, ids);
  assert.equal(result.items[0].choice, 'decline');
  assert.equal(result.items[1].choice, 'pending');
  assert.throws(() => checkBatch({ count: 20, items, choices: { H: 'accept' } }, ids), /planned IDs/);
  assert.equal(result.approved, false);
  assert.equal(result.items.length, 20);
});
