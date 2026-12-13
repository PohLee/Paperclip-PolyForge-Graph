import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewIndependenceCheck, executionProvenance } from '../../src/plugin/seat-independence.mjs';

test('independence is fail-closed until the shared kernel can prove it', async () => {
  const loadTeam=async()=>({receipts:[{seat:'a',agentId:'a',executionId:'e',sessionId:'s',isolationEvidence:'proof',executed:{source:'harness-receipt'}}],declarations:[{}],capabilities:{executedModelReceipt:true},authorAgentId:'author',executionReceiptsVerified:true,currentExecution:{agentId:'a',executionId:'e'}});
  const context={verifiedExecution:{agentId:'a',executionId:'e'}};
  assert.equal(await createReviewIndependenceCheck({loadTeam,kernel:{}})({}),false);
  for (const status of ['unproven','violated','proven']) {
    const check=createReviewIndependenceCheck({loadTeam,kernel:{proveTeamIndependence:()=>({status})}});
    assert.equal(await check(context),status==='proven');
  }
});
test('provenance follows observed identity and preserves unknown when dependency absent', () => {
  const selection={requested:{modelRef:'a'}};
  assert.equal(executionProvenance(selection,{}, {}, {}).relation,'unknown');
  const result=executionProvenance(selection,{}, {}, {resolveExecutedIdentity:()=>({ref:'b',state:'verified'})});
  assert.equal(result.relation,'different'); assert.equal(result.attributedTo,'b');
});
