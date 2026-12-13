import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyUnitExecution } from '../../src/plugin/scheduling-verify.mjs';

const row = { state: 'started', fence: 4, role_class: 'development', execution_id: 'execution', agent_run_id: 'execution', agent_id: 'worker' };
function setup(rows = [row]) {
  const rejected = [];
  return { rejected, args: { db: { namespace: 'plugin_test', query: async () => rows }, companyId: 'company', runId: 'run', nodeId: 'node', attempt: 1, unitId: 'unit', entryId: 'entry', executionId: 'execution', agentId: 'worker', leadAgentId: 'lead', fence: 4, role: 'development', result: { value: 1 }, quarantine: async event => rejected.push(event) } };
}
test('accepts a started reservation bound to the observed unit execution', async () => {
  const { args, rejected } = setup();
  assert.deepEqual(await verifyUnitExecution(args), { verified: true, entryId: 'entry', executionId: 'execution' });
  assert.equal(rejected.length, 0);
});
test('quarantines missing, mismatched, lead, and fenced executions', async () => {
  for (const [rows, overrides, reason] of [[[], {}, 'reservation_missing'], [[{ ...row, agent_run_id: 'other' }], {}, 'identity_mismatch'], [[row], { agentId: 'lead' }, 'lead_execution'], [[{ ...row, fence: 5 }], {}, 'fenced'], [[{ ...row, state: 'reserved' }], {}, 'reservation_not_started']]) {
    const { args, rejected } = setup(rows);
    const decision = await verifyUnitExecution({ ...args, ...overrides });
    assert.equal(decision.code, 'unmanaged_execution');
    assert.equal(decision.reason, reason);
    assert.equal(rejected.length, 1);
    assert.deepEqual(rejected[0].result, { value: 1 });
  }
});
test('review requires a trusted independence check and quarantine must succeed', async () => {
  const { args } = setup([{ ...row, role_class: 'review' }]);
  assert.equal((await verifyUnitExecution({ ...args, role: 'development' })).reason, 'review_not_independent');
  assert.equal((await verifyUnitExecution({ ...args, checkReviewIndependence: async () => true })).verified, true);
  await assert.rejects(verifyUnitExecution({ ...args, agentId: 'lead', quarantine: async () => { throw new Error('unavailable'); } }), /unavailable/);
});
