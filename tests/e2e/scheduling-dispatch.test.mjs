import test from 'node:test';
import assert from 'node:assert/strict';
import { createDispatchAdmission } from '../../src/plugin/dispatch-admission.mjs';

const run = () => ({ id: 'run', deliveryKey: 'delivery', input: { projectId: 'project' },
  graph: { nodes: [{ id: 'node' }] }, scheduling: { activeUnit: { unitId: 'unit' } } });

test('scheduled dispatch requires capacity and forwards a unit-specific request', async () => {
  let received;
  const admission = createDispatchAdmission({ capacityService: { admit: async input => {
    received = input;
    return { admitted: false, refusal: { status: 'deferred_resource', code: 'resource_unavailable', bindingLimit: { scope: 'db' } } };
  } } }, async () => { throw new Error('legacy path used'); });
  const prepared = await admission.prepare('company', run());
  assert.deepEqual(await prepared.admit('node', 1, 'work'), { admitted: false, status: 'deferred_resource', code: 'resource_unavailable', bindingLimit: { scope: 'db' } });
  assert.equal(received.request.unitId, 'unit');
  assert.equal(received.request.requestId, JSON.stringify(['run', 'node', 1, 'work', 'unit']));
  const unavailable = await createDispatchAdmission({}, async () => []).prepare('company', run());
  assert.deepEqual(await unavailable.admit('node', 1, 'work'), { admitted: false, status: 'deferred_policy', code: 'policy_unverifiable' });
});

test('workspace policy takes precedence over scheduled capacity', async () => {
  const value = run(); value.graph.nodes[0].workspace = { writeAccess: 'exclusive' };
  const prepared = await createDispatchAdmission({ capacityService: { admit: () => { throw new Error('capacity called'); } } }, async () => []).prepare('company', value);
  assert.equal((await prepared.admit('node', 1, 'work')).reason, 'workspace_admission_unavailable');
});
