import test from 'node:test';
import assert from 'node:assert/strict';
import { explainRouting } from '../../src/plugin/routing-explain.mjs';
import { schedulingKernel } from '../../src/plugin/trusted-pack-adapters.mjs';

test('routing adapter preserves separate diversity and startup fields and digests the shared explanation', () => {
  const kernel={explainSeats:({startup})=>({seats:[{diversityEligible:true,startup}]})};
  const a=explainRouting({startup:{state:'ready'}},kernel);
  const b=explainRouting({startup:{state:'waiting',cause:'cooldown'}},kernel);
  assert.equal(a.seats[0].diversityEligible,b.seats[0].diversityEligible);
  assert.equal(b.explanationDigest,schedulingKernel.sha256({seats:b.seats}));
  assert.equal(explainRouting({},{}),null);
});
