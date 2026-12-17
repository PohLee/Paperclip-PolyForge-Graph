import test from 'node:test';
import assert from 'node:assert/strict';
import { efficiencyView } from '../../src/plugin/ui-efficiency.mjs';

test('efficiency UI exposes scoped aggregates and read-only quota advice', () => {
  const scope = { companyId: 'company', projectId: 'project' };
  const source = { scope, metrics: { directMedian: { num: 100, den: 1 }, allocatedMedian: { num: 120, den: 1 }, allocatedMean: { num: 130, den: 1 }, zeroDelivery: { num: 1, den: 2 }, utilization: { num: 1, den: 1 }, ledger: ['secret'] },
    reviewCosts: { duplicateShare: { state: 'no-sample' }, matrix: { failed: 2, missingProof: 1 } },
    quotaAdvice: { applies: true, parallel: { effective: 2, ceiling: 3 }, recommendation: { proposed: 5 }, backlog: ['secret'] } };
  const view = efficiencyView(source, scope);
  assert.deepEqual(view.metrics.allocatedMedian, { num: 120, den: 1 });
  assert.deepEqual(view.metrics.zeroDelivery, { num: 1, den: 2 });
  assert.equal(view.reviewCosts.matrix.failed, 2);
  assert.deepEqual(view.quotaAdvice, { applies: false, effective: 2, ceiling: 3, proposed: 5 });
  assert.ok(!JSON.stringify(view).includes('secret'));
  assert.equal(efficiencyView(source, { ...scope, projectId: 'other' }), null);
  assert.equal(efficiencyView(source, { ...scope, companyId: 'other' }), null);
  assert.equal(efficiencyView(source, { companyId: 'company' }), null);
});
