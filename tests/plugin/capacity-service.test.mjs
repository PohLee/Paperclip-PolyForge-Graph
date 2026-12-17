import test from 'node:test';
import assert from 'node:assert/strict';
import { createCapacityService } from '../../src/plugin/capacity-service.mjs';
import { listActiveOccupancy } from '../../src/plugin/scheduling-store.mjs';
import { schedulingKernel } from '../../src/plugin/trusted-pack-adapters.mjs';
import { validatePluginRuntimeExecute, validatePluginRuntimeQuery } from '../helpers/paperclip-sql-validator.mjs';

test('occupancy includes shared pools without counting another company against local scopes', async () => {
  const base = { entry_id: 'entry', company_id: 'other', project_id: 'project', delivery_key: 'delivery',
    wave_id: 'wave', role_class: 'review', pool_id: 'pool', state: 'started', fence: 0,
    resources: JSON.stringify([{ kind: 'databaseJob', mode: 'exclusive' }]), request: '{}' };
  const db = { namespace: 'plugin_test', async query(sql, params) {
    validatePluginRuntimeQuery(sql, this.namespace);
    assert.deepEqual(params, ['company', 'pool']);
    assert.match(sql, /'exit_confirmed'/);
    return [base, { ...base, company_id: 'company', entry_id: 'own', state: 'never_started_proved' },
      { ...base, company_id: 'company', entry_id: 'exited', state: 'exit_confirmed' }];
  } };
  const [other, own, exited] = await listActiveOccupancy(db, 'company', 'pool');
  assert.deepEqual(other.scopes, ['pool:pool']);
  assert.deepEqual(other.resources, []);
  assert.equal(other.state, 'running');
  assert.ok(own.scopes.includes('project:project'));
  assert.ok(own.scopes.includes('role:review:project'));
  assert.equal(own.state, 'never-started-proved');
  assert.equal(schedulingKernel.occupies(own), true);
  assert.equal(schedulingKernel.occupies(exited), true);
});

test('quarantine stores the result and audit reason before returning', async () => {
  let saved;
  const db = { namespace: 'plugin_test', async execute(sql, params) {
    validatePluginRuntimeExecute(sql, this.namespace); saved = params; return { rowCount: 1 };
  } };
  const result = await createCapacityService({ db }).quarantine({ companyId: 'company', reason: 'fenced', result: { value: 1 } });
  assert.equal(saved[1], result.quarantineId);
  assert.equal(saved[2], 'fenced');
  assert.deepEqual(JSON.parse(saved[3]).result, { value: 1 });
  db.execute = async () => { throw new Error('database unavailable'); };
  await assert.rejects(createCapacityService({ db }).quarantine({ companyId: 'company', reason: 'fenced' }), /database unavailable/);
});

test('pool events retry conflicts and preserve the concurrent update', async () => {
  let revision = 0, state = {}, writes = 0;
  const db = { namespace: 'plugin_test', async query(sql) {
    validatePluginRuntimeQuery(sql, this.namespace);
    return [{ revision, config: {}, state: structuredClone(state) }];
  }, async execute(sql, params) {
    validatePluginRuntimeExecute(sql, this.namespace);
    if (!writes++) { revision++; state = { concurrent: true }; return { rowCount: 0 }; }
    assert.equal(params[1], revision);
    state = JSON.parse(params[3]); revision++; return { rowCount: 1 };
  } };
  const service = createCapacityService({ db });
  const event = { poolId: 'pool', eventId: 'event', type: 'pool.exhausted', at: '2026-01-01T00:00:00Z' };
  assert.equal((await service.recordPoolEvent(event)).concurrent, true);
  assert.equal(state.status, 'exhausted');
  await service.recordPoolEvent(event);
  assert.equal(writes, 2);
});

test('capacity transitions are fenced and release requires a terminal proof state', async () => {
  const calls = [];
  const db = { namespace: 'plugin_test', async execute(sql, params) {
    validatePluginRuntimeExecute(sql, this.namespace);
    calls.push({ sql, params }); return { rowCount: 1 };
  } };
  const service = createCapacityService({ db, verifyExecutionProof: async (proof, context) => proof.exit === true && context.entryId === 'entry' });
  const base = { companyId: 'company', entryId: 'entry', fence: 2, at: '2026-01-01T00:00:00Z' };
  await assert.rejects(service.transitionEntry({ ...base, fromState: 'started', toState: 'exit_confirmed' }), /proof/i);
  await assert.rejects(service.releaseSlot({ ...base, fromState: 'unknown' }), /proof/i);
  await assert.rejects(createCapacityService({ db }).transitionEntry({ ...base, fromState: 'started', toState: 'exit_confirmed', proof: { exit: true } }), /verified.*proof/i);
  await assert.rejects(service.transitionEntry({ ...base, fromState: 'started', toState: 'exit_confirmed', proof: { exit: false } }), /verified.*proof/i);
  assert.equal(await service.transitionEntry({ ...base, fromState: 'started', toState: 'exit_confirmed', proof: { exit: true } }), true);
  assert.equal(await service.releaseSlot({ ...base, fromState: 'exit_confirmed' }), true);
  assert.match(calls[1].sql, /NOT EXISTS/);
  assert.match(calls[0].sql, /transition_proof/);
  assert.match(calls[1].sql, /transition_proof IS NOT NULL/);
  assert.equal(calls[1].params[3], 2);
  db.execute = async () => ({ rowCount: 0 });
  assert.equal(await service.releaseSlot({ ...base, fromState: 'exit_confirmed' }), false);
});

test('admission and reconciliation remain closed without a complete legacy snapshot', async () => {
  const db = { namespace: 'plugin_test', async query(sql) {
    validatePluginRuntimeQuery(sql, this.namespace); return [{ entry_id: 'unknown', state: 'unknown' }];
  } };
  const service = createCapacityService({ db });
  assert.equal((await service.admit({})).refusal.code, 'policy_unverifiable');
  const result = await service.reconcile('company', 'delivery');
  assert.equal(result.reason, 'legacy_snapshot_insufficient');
  assert.equal(result.entries[0].state, 'unknown');
});
