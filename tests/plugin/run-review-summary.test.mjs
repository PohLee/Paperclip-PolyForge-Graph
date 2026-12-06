import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewSummary } from '../../src/plugin/run-review-summary.mjs';
import { githubAppConfigErrors } from '../../src/plugin/github-app-config.mjs';

const brief = { problem: 'Export loses rows', nextGraph: 'bug-fast-lane', owner: 'QA',
  acceptanceBoundary: 'All rows exported', evidenceRef: 'issue-1' };
function triage(disposition) {
  const record = { id: 'decision-2', type: 'request-triage', status: 'decided', runId: 'run',
    nodeId: 'triage-disposition', outcome: disposition, reason: 'Reproduced in export' };
  const report = { disposition, brief, reason: 'Already fixed', questions: ['Which release?'] };
  const gate = { status: 'completed', outcome: disposition, attempts: [{ decisionId: record.id, outcome: disposition }] };
  const run = { id: 'run', packId: 'adlc', graph: { id: 'request-triage' },
    nodeStates: { 'assess-request': { output: report }, 'triage-disposition': gate } };
  return { run, gate, record };
}

test('triage displays the recorded outcome and qualifies the owner when work is held or stopped', () => {
  const { run, record } = triage('ready');
  const view = () => runReviewSummary(run, [record]).triageSummary;
  assert.deepEqual(view(), { disposition: 'ready', ...brief, rationale: record.reason });
  run.status = 'stopped';
  assert.equal(view().deliveryStatus, 'stopped');
  run.status = 'running';
  run.nodeStates.g1 = { outcome: 'hold' };
  assert.equal(view().deliveryStatus, 'held');
  for (const [outcome, fields] of [['needs-info', { questions: ['Which release?'] }], ['closed', { reason: 'Already fixed' }]]) {
    const { run, record } = triage(outcome);
    assert.deepEqual(runReviewSummary(run, [record]), { triageSummary: { disposition: outcome, ...fields } });
  }
});

test('triage requires a consistent decision from the current attempt', () => {
  const { run, gate, record } = triage('ready');
  assert.deepEqual(runReviewSummary(run, []), {});
  for (const change of [{ id: 'older' }, { runId: 'other' }, { nodeId: 'g1' }, { type: 'other' },
    { status: 'escalated' }, { outcome: 'closed' }]) {
    assert.deepEqual(runReviewSummary(run, [{ ...record, ...change }]), {});
  }
  assert.deepEqual(runReviewSummary(run, [record], true), {});
  gate.status = 'pending';
  assert.deepEqual(runReviewSummary(run, [record]), {});
});

test('CI evidence follows the current implementation PR and review visibility', () => {
  const pr = { repository: 'team/repo', pullNumber: 1, headSha: 'a'.repeat(40) };
  const review = { ...pr, source: 'github-check', status: 'matched', advisory: true };
  const methods = { implementation_pr: { ...pr }, defectCaseReview: review };
  const integration = { status: 'awaiting_self_review', output: { adlcProductMethods: methods } };
  const run = { packId: 'adlc', graph: { id: 'bug-fast-lane', version: '0.1.1' }, nodeStates: { 'integrate-candidate': integration } };
  assert.deepEqual(runReviewSummary(run, []), { defectCaseReview: review });
  assert.deepEqual(runReviewSummary(run, [], true), {});
  integration.status = 'pending';
  assert.deepEqual(runReviewSummary(run, []), {});
  integration.status = 'completed';
  for (const change of [{ repository: 'another/repo' }, { pullNumber: 2 }, { headSha: 'b'.repeat(40) }]) {
    methods.implementation_pr = { ...pr, ...change };
    assert.deepEqual(runReviewSummary(run, []), {});
  }
});

test('project configuration requires a boolean defect case evidence switch', () => {
  const errors = value => githubAppConfigErrors({ adlcProjects: { project: { defectCaseEvidence: value } } });
  assert.deepEqual(errors(true), []);
  assert.deepEqual(errors('false'), ['github-defect-case-evidence-invalid']);
});
