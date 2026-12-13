import test from 'node:test';
import assert from 'node:assert/strict';
import { occupancyForKernel } from '../../src/plugin/scheduling-store.mjs';
import { schedulingKernel } from '../../src/plugin/trusted-pack-adapters.mjs';

test('a foreign SQL row holds shared pool capacity without consuming the current company limit', () => {
  const now = '2026-12-14T00:00:00.000Z';
  const row = { company_id: 'foreign', entry_id: 'foreign-entry', state: 'started', pool_id: 'pool',
    project_id: 'foreign-project', delivery_key: 'foreign-delivery', role_class: 'development', fence: 0,
    resources: [], commitment: { pool: 'pool', basis: 'provider', amount: 10, unit: 'tokens', outstanding: true },
    request: { companyId: 'local', holds: ['company', 'project:p'], commitment: { outstanding: false, amount: 0 } } };
  const entry = occupancyForKernel(row, 'local');
  assert.equal(entry.companyId, 'foreign');
  assert.deepEqual(entry.scopes, ['pool:pool']);
  const snapshot = { now, companyId: 'local', organizationLimit: 1, writerLease: true, legacyDispatchers: 'drained', ledger: [entry],
    policy: { costEstimate: { 'other-ready': 10 } }, requests: [{ requestId:'r', ticketId:'t', projectId:'p', deliveryKey:'d', pool:'pool', role:'development' }],
    eligibility: { r: { trusted:true, requestId:'r', dependenciesSatisfied:true, baselineReport:{status:'accept'}, seatResolvable:true } },
    pools: [{ poolId:'pool', maxAgents:2, observations:[{source:'provider',unit:'tokens',value:100,total:100,observedAt:now,ttlMs:60000}] }] };
  assert.equal(schedulingKernel.planDispatch(snapshot).dispatched.length, 1, JSON.stringify(schedulingKernel.planDispatch(snapshot)));
  snapshot.pools[0].maxAgents = 1;
  assert.equal(schedulingKernel.planDispatch(snapshot).waits[0].cause, 'pool_cap');
  snapshot.pools[0].maxAgents = 2;
  snapshot.ledger[0].commitment.amount = 80;
  assert.equal(schedulingKernel.planDispatch(snapshot).waits[0].cause, 'finish_reserve');
});
