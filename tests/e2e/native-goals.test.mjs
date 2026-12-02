import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompanyApi } from '../../src/plugin/company-api.mjs';
import { CompanyControlPlane, MemoryStore } from '../../src/core/index.mjs';

test('native goals retain Core IDs, correct levels and cancel omitted revisions', async () => {
  const records = new Map();
  const host = { db: {}, manifest: { id: 'test.graph' },
    goals: { list: async () => [...records.values()], get: async (id) => records.get(id) ?? null,
      create: async (input) => { const record = { ...input, id: `native-${records.size + 1}` };
        records.set(record.id, record); return record; },
      update: async (id, patch) => { const record = { ...records.get(id), ...patch };
        records.set(id, record); return record; } } };
  const store = new MemoryStore();
  const control = new CompanyControlPlane({ store, companyId: 'company-a' });
  const api = createCompanyApi({ host, catalog: () => [], engineFor: async () => ({ store, control }),
    getConfig: async () => ({ roleBindings: {}, userRoles: {} }),
    trustedActor: async () => ({ actor: { id: 'owner', kind: 'human', roles: ['human-owner'] }, isAdministrator: true }),
    capabilitiesFor: async () => ({}), getEvidenceProviders: async () => [] });
  const call = (goals, key) => api.command({ companyId: 'company-a', hostActor: { userId: 'owner' }, body: {
    operation: 'set-goals', scope: 'company', subjectId: 'company-a', goals,
    reason: 'Board commitment', idempotencyKey: key } });
  const longTerm = [{ id: 'goal-old', title: 'Sustain product quality', kind: 'long-term' }];
  const first = await call(longTerm, 'goals-1');
  for (const invalid of [undefined, {}, [{ id: 'task', title: 'Fix one ticket', kind: 'task' }]]) {
    await assert.rejects(call(invalid, 'invalid'), /goals must be an array|Issue or Graph node/);
  }
  assert.equal((await store.read()).control.goalHistory.length, 1);
  assert.equal(records.size, 1);
  const second = await call([{ id: 'goal-new', title: 'Increase activation', kind: 'quarterly-okr', quarter: '2027-Q1',
    keyResults: [{ id: 'rate', target: 70, unit: 'percent', source: 'analytics', window: 'weekly' }] }], 'goals-2');
  const old = [...records.values()].find((item) => item.description.includes('PolyForge goal: goal-old'));
  const next = [...records.values()].find((item) => item.description.includes('PolyForge goal: goal-new'));
  assert.equal(old.level, 'company');
  assert.equal(old.status, 'cancelled');
  assert.ok(old.description.includes('superseded by revision: '+second.revision.id));
  assert.equal(next.level, 'company');
  assert.equal(next.status, 'active');
  assert.match(next.description, /quarterly-okr \(2027-Q1\)/);
  const replay = await call(longTerm, 'goals-1');
  assert.equal(replay.revision.id, first.revision.id);
  assert.equal(replay.projectedRevisionId, second.revision.id);
  assert.equal(records.get(old.id).status, 'cancelled');
  assert.equal(records.get(next.id).status, 'active');
});
