import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewIndependenceCheck, executionProvenance } from '../../src/plugin/seat-independence.mjs';

test('independence is fail-closed until the shared kernel can prove it', async () => {
  const loadTeam=async()=>({receipts:[{}],declarations:[{}]});
  assert.equal(await createReviewIndependenceCheck({loadTeam,kernel:{}})({}),false);
  for (const status of ['unproven','violated','proven']) {
    const check=createReviewIndependenceCheck({loadTeam,kernel:{proveTeamIndependence:()=>({status})}});
    assert.equal(await check({}),status==='proven');
  }
});
test('provenance follows observed identity and preserves unknown when dependency absent', () => {
  const selection={requested:{modelRef:'a'}};
  assert.equal(executionProvenance(selection,{}, {}, {}).relation,'unknown');
  const result=executionProvenance(selection,{}, {}, {resolveExecutedIdentity:()=>({ref:'b',state:'verified'})});
  assert.equal(result.relation,'different'); assert.equal(result.attributedTo,'b');
});
