import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { PaperclipStore } from '../../src/plugin/store.mjs';
import { implementationJournal } from '../../src/plugin/adlc-implementation.mjs';
import { isRecoveryHeartbeat, recoverCompany, reportMissingRecovery } from '../../src/plugin/company-recovery.mjs';
import { createPostgresShadowDatabase, postgresShadowAvailable } from '../helpers/postgres-shadow.mjs';

test('only a native timer event for the managed company recovery agent starts the sweep', async () => {
  const host = { agents: { managed: { get: async (key, companyId) => {
    assert.equal(key, 'company:graph-recovery'); assert.equal(companyId, 'a'); return { agentId: 'managed' };
  } } } };
  const event = { companyId: 'a', actorId: 'managed', entityType: 'heartbeat_run',
    payload: { invocationSource: 'timer', agentId: 'managed' } };
  assert.equal(await isRecoveryHeartbeat(host, event), true);
  assert.equal(await isRecoveryHeartbeat(host, { ...event, companyId: null }), false);
  assert.equal(await isRecoveryHeartbeat(host, { ...event, actorId: 'other', payload: { ...event.payload, agentId: 'other' } }), false);
  assert.equal(await isRecoveryHeartbeat(host, { ...event, payload: { ...event.payload, invocationSource: 'assignment' } }), false);
});

const postgres = (name, fn) => test(name, { skip: !postgresShadowAvailable && 'PostgreSQL opt-in' }, fn);

postgres('historical state stays intact while a small mutation transfers only changed records', async t => {
  const { db, sql, namespace, companyId, independentDatabase } = await createPostgresShadowDatabase(t, { full: true });
  const writes = [];
  const store = new PaperclipStore({ ...db, execute: (query, args) => {
    if (args[2]) writes.push(Buffer.byteLength(args[2])); return db.execute(query, args);
  } }, companyId);
  const large = 'x'.repeat(11 * 1024 * 1024);
  const state = { revision: 1, packs: {}, runs: { live: { id: 'live', status: 'running' } },
    deliveries: {}, idempotency: { old: { fingerprint: 'retained' } }, decisions: [], audit: [{ detail: large }] };
  await store.write(state, 0);
  const left = await store.read(), other = new PaperclipStore(independentDatabase(), companyId), right = await other.read();
  left.revision++; right.revision++; left.runs.live.count = 1; right.runs.live.count = 2;
  const results = await Promise.allSettled([store.write(left, 1), other.write(right, 1)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.name, 'RevisionConflict');
  assert.ok(writes.at(-1) < 1024);
  const unchanged = await sql.unsafe(`SELECT revision FROM ${namespace}.graph_state
    WHERE company_id=$1 AND section='audit'`, [companyId]);
  assert.equal(Number(unchanged[0].revision), 1);
  const projected = await store.readRunState('live');
  assert.ok(JSON.stringify(projected).length < 1024);
  const restored = await new PaperclipStore(db, companyId).read();
  assert.deepEqual(restored.audit, state.audit);
  assert.deepEqual(restored.idempotency, state.idempotency);
  assert.equal(restored.runs.live.count, projected.runs.live.count);
});

postgres('company heartbeat resumes eligible work fairly after a failure and never claims a foreign run', async t => {
  const { db, companyId, otherCompanyId } = await createPostgresShadowDatabase(t, { full: true });
  const runs = Object.fromEntries(['a','b','c','d','e'].map(id => [id,{id,status:'running'}]));
  await new PaperclipStore(db, companyId).write({ revision: 1, runs: { ...runs, done: {id:'done',status:'completed'} } }, 0);
  await new PaperclipStore(db, otherCompanyId).write({ revision: 1, runs: { foreign: { id:'foreign',status:'running' } } }, 0);
  const seen = [], warnings = [];
  const recover = () => recoverCompany({ db, companyId, dispatchRun: async id => {
    seen.push(id); if (id === 'a') throw new Error('transient');
  }, warn: (...args) => warnings.push(args), reconcileProducts: async () => {}, reconcileShadows: async () => {} });
  await Promise.all([recover(), recover()]);
  await recover();
  assert.deepEqual(seen.sort(), Object.keys(runs));
  assert.equal(warnings.length, 1);
  assert.equal((await new PaperclipStore(db, companyId).read()).revision, 1);
});

postgres('exactly one company can own a physical pull request, including concurrent initial claims', async t => {
  const { db, sql, namespace, companyId, otherCompanyId, independentDatabase } = await createPostgresShadowDatabase(t, { full: true });
  const receipt = { runId:'private', mergeCommitSha:'private-sha' };
  const owners = [companyId, otherCompanyId];
  const instances = owners.map(id => implementationJournal(independentDatabase(), id, '123', 4));
  assert.deepEqual(await Promise.all(instances.map(j => j.get())), [null,null]);
  const claims = await Promise.allSettled(instances.map(j => j.set(null, receipt)));
  const winner = claims.findIndex(result => result.status === 'fulfilled');
  assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(await instances[winner].get(), receipt);
  await assert.rejects(instances[1-winner].get(), /pr-owned-by-another-company/);
  await assert.rejects(instances[1-winner].delete(), /Concurrent merge receipt/);
  await implementationJournal(db, owners[1-winner], '123', 5).set(null, {runId:'other'});
  await sql.unsafe(`INSERT INTO ${namespace}.adlc_implementation_receipts (repository_id,pull_number,receipt)
    VALUES ('123',6,'{}')`);
  await assert.rejects(implementationJournal(db, companyId, '123', 6).get(), /unattributed-legacy-receipt/);
});


postgres('upgrade preserves legacy history and only attributes receipts with one matching company run', async t => {
  const { db, sql, namespace, companyId, otherCompanyId } = await createPostgresShadowDatabase(t);
  async function migrate(name) {
    const source = await readFile(new URL('../../migrations/' + name, import.meta.url), 'utf8');
    await sql.unsafe(source.replaceAll('plugin_polyforge_graph_ff7d84e8bb', namespace)
      .replaceAll('REFERENCES public.', `REFERENCES ${namespace}.`));
  }
  await sql.unsafe(`CREATE TABLE ${namespace}.agents (id uuid PRIMARY KEY); CREATE TABLE ${namespace}.issues (id uuid PRIMARY KEY)`);
  await migrate('001_graph_state.sql');
  await migrate('022_adlc_implementation_receipts.sql');
  const makeRun = (company, id) => ({ id, input: { paperclipCompanyId: company } });
  const history = Array.from({length: 75}, (_, n) => ({ n }));
  const source = { revision: 9, runs: { mine: makeRun(companyId, 'mine'), both: makeRun(companyId, 'both') },
    packs: {}, deliveries: {}, idempotency: { saved: { result: 'exact' } }, audit: history, decisions: [],
    control: { companyId, audit: history, outbox: [{id:'message'}] } };
  await sql.unsafe(`INSERT INTO ${namespace}.graph_state (company_id,revision,document) VALUES ($1,9,$2::jsonb),($3,1,$4::jsonb)`,
    [companyId, JSON.stringify(source), otherCompanyId, JSON.stringify({revision:1, runs:{ both:makeRun(otherCompanyId,'both') }})]);
  await sql.unsafe(`INSERT INTO ${namespace}.adlc_implementation_receipts VALUES
    (1,1,'{"runId":"mine"}'),(1,2,'{"runId":"both"}'),(1,3,'{"runId":"missing"}')`);
  await migrate('023_graph_state_parts.sql');
  await migrate('024_implementation_receipt_owner.sql');
  assert.deepEqual(await new PaperclipStore(db, companyId).read(), source);
  assert.deepEqual(await implementationJournal(db, companyId, '1', 1).get(), {runId:'mine'});
  for (const pull of [2,3]) await assert.rejects(implementationJournal(db, companyId, '1', pull).get(), /unattributed/);
});


postgres('old companies without a recovery heartbeat get actionable throttled warnings', async t => {
  const { db, sql, namespace, companyId, otherCompanyId } = await createPostgresShadowDatabase(t, {full:true});
  for (const id of [companyId, otherCompanyId]) await new PaperclipStore(db,id).write({revision:1,control:{companyId:id,enabledPacks:[{packId:'adlc'}]}},0);
  const warnings = [];
  const observer = () => reportMissingRecovery(db, (message,{companyId}) => {
    assert.match(message,/Provision the enabled Pack/); warnings.push(companyId);
  });
  const tick = () => recoverCompany({db, companyId, dispatchRun:async()=>{}, reconcileShadows:async()=>{},
    reconcileProducts:async()=>{}, warn:assert.fail});
  await tick();
  await Promise.all([observer(),observer()]);
  assert.deepEqual(warnings,[otherCompanyId]);
  await sql.unsafe(`UPDATE ${namespace}.graph_state SET last_recovery_check=now()-interval '6 minutes'
    WHERE company_id=$1 AND section=''`,[companyId]);
  await observer();
  assert.deepEqual(warnings,[otherCompanyId,companyId]);
  await tick();
  await observer();
  assert.equal(warnings.length,2);
});


postgres('a backlog of older human approvals leaves room for newly runnable work on the first heartbeat', async t => {
  const { db, companyId } = await createPostgresShadowDatabase(t, {full:true});
  const runs = Object.fromEntries(Array.from({length:200}, (_, i) => {
    const id = 'approval-' + i;
    return [id, {id,status:'paused',pendingHuman:{kind:'decision'}}];
  }));
  runs.work = {id:'work',status:'running'};
  await new PaperclipStore(db,companyId).write({revision:1,runs},0);
  const seen = [];
  await recoverCompany({db,companyId,dispatchRun:async id=>seen.push(id),reconcileShadows:async()=>{},
    reconcileProducts:async()=>{},warn:assert.fail});
  assert.equal(seen.length,4);
  assert.equal(seen[0],'work');
});
