import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyUnitExecution } from '../../src/plugin/scheduling-verify.mjs';

const row = { state: 'started', fence: 4, role_class: 'development', execution_id: 'execution', agent_run_id: 'execution', agent_id: 'worker' };
function setup(rows = [row]) {
  const rejected = [];
  return { rejected, args: { db: { namespace: 'plugin_test', query: async () => rows }, companyId: 'company', runId: 'run', nodeId: 'node', attempt: 1, unitId: 'unit', entryId: 'entry', executionId: 'execution', agentId: 'worker', leadAgentId: 'lead', fence: 4, role: 'development', result: { value: 1 }, quarantine: async event => rejected.push(event) } };
}
test('reservation identity alone does not verify execution completion', async () => {
  const { args, rejected } = setup();
  assert.equal((await verifyUnitExecution(args)).reason, 'durable_execution_proof_unavailable');
  assert.equal(rejected.length, 1);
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
  assert.equal((await verifyUnitExecution({ ...args, checkReviewIndependence: async () => true })).reason, 'durable_execution_proof_unavailable');
  await assert.rejects(verifyUnitExecution({ ...args, agentId: 'lead', quarantine: async () => { throw new Error('unavailable'); } }), /unavailable/);
});

test('host API uses injected trusted execution service and fails closed without it', async () => {
  const { createAdlcHostApi } = await import('../../../PolyForge-Stacks/shared/adlc/runtime/host-api.mjs');
  const { createReviewIndependenceCheck } = await import('../../src/plugin/seat-independence.mjs');
  const receipts = ['a','b','c'].map((seat,i) => ({seat,agentId:i ? seat : 'worker',executionId:i ? seat : 'execution',sessionId:seat,isolationEvidence:'host',executed:{state:'verified',source:'harness-receipt',ref:seat,provider:seat,family:seat,version:'1'}}));
  const loadTeam = async () => ({receipts,declarations:[{name:'a',minSeats:3}],capabilities:{executedModelReceipt:true},authorAgentId:'lead',executionReceiptsVerified:true,currentExecution:{agentId:'worker',executionId:'execution'}});
  const { args } = setup([{...row,role_class:'review'}]);
  const checkReviewIndependence = createReviewIndependenceCheck({loadTeam});
  const hostOptions = { engine: {}, runValidationDigest: () => 'digest' };
  const api = createAdlcHostApi({...hostOptions,services:{verifyUnitExecution: request => verifyUnitExecution({...args,...request,checkReviewIndependence})}});
  assert.equal((await api.verifyUnitExecution({})).reason,'durable_execution_proof_unavailable');
  const noSource = createAdlcHostApi({...hostOptions,services:{verifyUnitExecution: request => verifyUnitExecution({...args,...request})}});
  assert.equal((await noSource.verifyUnitExecution({})).reason,'review_not_independent');
  await assert.rejects(createAdlcHostApi(hostOptions).verifyUnitExecution({}), /Trusted verifyUnitExecution service is required/);
});
