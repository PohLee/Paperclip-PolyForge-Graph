import test from 'node:test';
import assert from 'node:assert/strict';
import { changedFields, configurationProfile } from '../../scripts/agent-profile.mjs';

const agent = { id: 'recovery', status: 'idle', adapterType: 'process', adapterConfig: { timeoutSec: 60 },
  reportsTo: null, budgetMonthlyCents: 100, spentMonthlyCents: 0, lastHeartbeatAt: null,
  updatedAt: '2026-01-01T00:00:00.000Z', orgChainHealth: { status: 'unknown' } };
const compare = (next, ignore) => changedFields(configurationProfile(agent), configurationProfile({ ...agent, ...next }), ignore);

test('a heartbeat during alignment is not a configuration change', () => {
  assert.deepEqual(compare({ status: 'running', spentMonthlyCents: 3, lastHeartbeatAt: '2026-01-01T00:01:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z', orgChainHealth: { status: 'healthy' } }), []);
});

test('configuration and lifecycle changes are reported by field name', () => {
  assert.deepEqual(compare({ status: 'paused', adapterConfig: { timeoutSec: 90 }, budgetMonthlyCents: 200,
    reportsTo: 'ceo' }), ['adapterConfig', 'budgetMonthlyCents', 'reportsTo', 'status']);
  assert.deepEqual(compare({ reportsTo: 'ceo' }, ['reportsTo']), []);
});

test('host lifecycle diagnostics may change while an unmanaged paused agent is verified', () => {
  assert.deepEqual(compare({ lifecycleError: 'Execution configuration check failed' }), []);
  assert.deepEqual(compare({ lifecycleState: 'terminated' }), ['lifecycleState']);
});
