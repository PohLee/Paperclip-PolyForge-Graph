import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { GraphEngine, runValidationDigest } from '../../src/core/index.mjs';
import { createGroomingHost } from '../../src/plugin/grooming-host.mjs';
import { createPackHostAdapterRegistry } from '../../src/plugin/pack-host-support.mjs';
import { packDigest } from '../../src/plugin/pack-snapshot.mjs';
import { PaperclipStore, getPackRuntime, recordPackRuntime } from '../../src/plugin/store.mjs';
import { createPostgresShadowDatabase, postgresShadowAvailable } from '../helpers/postgres-shadow.mjs';
import { groomingRequest, projectId, repository, people } from '../helpers/grooming-harness.mjs';
import { postgresAuditConfig } from '../helpers/grooming-postgres-config.mjs';
import { createAdlcHostApi } from '../../../PolyForge-Stacks/shared/adlc/runtime/host-api.mjs';
import { pack } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';

// A new registry, engine and database client on each boot. Only Paperclip's project
// directory is a fixture. Run state, idempotency keys, runtime bindings and the ledger
// must survive independently of the first worker.
async function boot(db, companyId, config = postgresAuditConfig(companyId)) {
  const store = new PaperclipStore(db, companyId);
  const core = new GraphEngine({ store, availableCapabilities: { 'codebase-grooming': '0.1.0' } });
  if (!Object.keys((await store.read())?.packs ?? {}).length) await core.registerPack(pack);
  const host = { db,
    projects: { get: async (id, company) => company === companyId && id === projectId ? { id } : null },
    config: { get: async () => ({ adlcProjects: { [projectId]: { repository } }, ...config }) },
  };
  const grooming = createGroomingHost({ host, getStore: async () => store, evidenceProviders: async () => [] });
  const registry = createPackHostAdapterRegistry({
    trustedAdapters: [{ packId: pack.id, packVersion: pack.version, packDigest: packDigest(pack),
      adapterId: 'adlc-host-api', adapterVersion: '1', createHostApi: createAdlcHostApi }],
    runtimeStore: {
      get: (company, run) => getPackRuntime(db, company, run),
      record: (company, run, identity) => recordPackRuntime(db, company, run, identity),
    },
    runValidationDigest, adapterBundleDigest: 'sha256:' + 'a'.repeat(64), systemActorId: 'graph-system',
    hostServices: { forRun: scope => grooming.servicesFor(scope) },
  });
  return { store, engine: registry.withEngine(core, companyId, [pack]),
    ledger: () => grooming.servicesFor({ companyId }).groomingLedger.read({ projectId, repository }) };
}

test('retry after a PostgreSQL run-link interruption repairs one Graph run and its adapter binding', {
  skip: !postgresShadowAvailable && 'Set POLYFORGE_RUN_POSTGRES_TESTS=1 for PostgreSQL',
}, async t => {
  const { companyId, db, independentDatabase } = await createPostgresShadowDatabase(t, { full: true });
  const args = {
    packId: pack.id, packVersion: pack.version, graphId: 'codebase-grooming', actor: people.le,
    mode: 'assisted', idempotencyKey: randomUUID(),
    input: { grooming_request: groomingRequest({ auditIntent: 'audit-only' }), projectId,
      paperclipCompanyId: companyId, paperclipIssueId: randomUUID() },
  };
  const inactive = await boot(independentDatabase(), companyId, {});
  await assert.rejects(inactive.engine.startRun(args), /activat/i);
  assert.deepEqual(Object.keys((await inactive.store.read()).runs), []);
  const first = await boot({ ...db, execute(statement, parameters) {
    if (/INSERT INTO .*grooming_ledgers/.test(statement)) throw new Error('Simulated interruption before run-link');
    return db.execute(statement, parameters);
  } }, companyId);
  await assert.rejects(first.engine.startRun(args), /Simulated interruption/);
  const ids = Object.keys((await first.store.read()).runs);
  assert.equal(ids.length, 1);
  assert.equal((await first.ledger()).revision, 0);

  const next = await boot(independentDatabase(), companyId);
  const run = await next.engine.startRun(args);
  assert.equal(run.id, ids[0]);
  assert.equal((await getPackRuntime(db, companyId, run.id)).packDigest, packDigest(pack));
  assert.equal((await next.engine.startRun(args)).id, run.id);
  assert.deepEqual(Object.keys((await next.store.read()).runs), ids);
  const { events } = await next.ledger();
  assert.deepEqual(events.map(e => [e.type, e.record.runId]), [['run-link', run.id]]);
  const restarted = await boot(independentDatabase(), companyId);
  assert.equal((await restarted.engine.getRun(run.id)).id, run.id);
  assert.deepEqual((await restarted.engine.getReadyNodes(run.id)).map(n => n.id), ['entry-route']);
  const rule = run.pack.decisionRules.find(r => r.type === 'grooming-host-route' && r.mode === args.mode);
  const decide = { runId: run.id, nodeId: 'entry-route', actor: people.le, outcome: 'audit',
    idempotencyKey: randomUUID(), reason: 'New audit without a previous report',
    evidence: rule.requiredEvidence.map(kind => ({ kind, summary: 'New audit request' })) };
  const revoked = await boot(independentDatabase(), companyId, {});
  await assert.rejects(revoked.engine.decideNode(decide), /activat/i);
  assert.equal((await revoked.ledger()).revision, 1);
  const decision = await restarted.engine.decideNode(decide);
  assert.ok(decision.decisionId);
  const resumed = await boot(independentDatabase(), companyId);
  assert.deepEqual((await resumed.engine.getReadyNodes(run.id)).map(n => n.id), ['inventory']);
  assert.equal((await resumed.engine.getRun(run.id)).nodeStates['entry-route'].attempts.at(-1).decisionId, decision.decisionId);
  assert.equal((await resumed.ledger()).events.filter(e => e.type === 'run-link').length, 1);
});
