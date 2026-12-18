import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBranchSyncStore } from '../../src/plugin/branch-sync-store.mjs';
import { storeContract, enqueueInput } from '../helpers/branch-sync-store-contract.mjs';
import { createMemoryBranchSyncStore } from '../helpers/memory-branch-sync-store.mjs';
import { createPostgresShadowDatabase, postgresShadowAvailable } from '../helpers/postgres-shadow.mjs';

const memory = async () => {
  const store = createMemoryBranchSyncStore({ strict: true });
  return { store, db: {}, companyId: randomUUID(), otherCompanyId: randomUUID(),
    expireClaim: async syncId => store.expireClaim(syncId), makeDue: async syncId => store.makeDue(syncId),
    addRequest: async (ref, companyId, state, reason) => store.addRequest(ref, companyId, state, reason),
    requestState: async (ref, companyId) => store.requestState(ref, companyId),
    forceTerminal: async (syncId, state, reason) => store.forceTerminal(syncId, state, reason) };
};
storeContract((name, run) => test('memory store: ' + name, run), memory);

const postgres = async t => {
  const database = await createPostgresShadowDatabase(t, { full: true });
  const store = createBranchSyncStore(database.db);
  const { sql, namespace } = database;
  return { store, ...database,
    expireClaim: syncId => sql.unsafe(`UPDATE ${namespace}.adlc_branch_syncs SET claim_expires_at=now()-interval '1 second' WHERE sync_id=$1`, [syncId]),
    makeDue: syncId => sql.unsafe(`UPDATE ${namespace}.adlc_branch_syncs SET next_attempt_at=NULL WHERE sync_id=$1`, [syncId]),
    addRequest: (ref, companyId, state = null, reason = null) => sql.unsafe(`INSERT INTO ${namespace}.adlc_merge_requests
      (company_id,run_id,node_id,attempt_index,kind,fingerprint,request_json,disposition,observed_revision,execution_state,execution_reason)
      VALUES ($1,$2,$3,$4,$5,$6,'{}'::jsonb,'admitted',1,$7,$8)`, [companyId, ref.runId, ref.nodeId, ref.attemptIndex, ref.kind, ref.fingerprint, state, reason]),
    requestState: async (ref, companyId) => {
      const [row] = await sql.unsafe(`SELECT execution_state, execution_reason FROM ${namespace}.adlc_merge_requests
        WHERE company_id=$1 AND run_id=$2 AND node_id=$3 AND attempt_index=$4 AND kind=$5 AND fingerprint=$6`,
      [companyId, ref.runId, ref.nodeId, ref.attemptIndex, ref.kind, ref.fingerprint]);
      return row ? { state: row.execution_state, reason: row.execution_reason } : null;
    },
    // A terminal job whose request release never ran, as after a crash between the two writes.
    forceTerminal: (syncId, state, reason) => sql.unsafe(`UPDATE ${namespace}.adlc_branch_syncs SET state=$2, reason=$3, claim_owner=NULL,
      claim_expires_at=NULL, completed_at=now() WHERE sync_id=$1`, [syncId, state, reason]) };
};
storeContract((name, run) => test('PostgreSQL store: ' + name, { skip: !postgresShadowAvailable }, run), postgres);

test('PostgreSQL enforces one active refresh per PR across independent connections', { skip: !postgresShadowAvailable }, async t => {
  const { independentDatabase, companyId } = await postgres(t);
  const stores = Array.from({ length: 4 }, () => createBranchSyncStore(independentDatabase()));
  const results = await Promise.all(stores.map(store => store.enqueue(enqueueInput({ companyId }))));
  assert.equal(results.filter(result => result.created).length, 1);
  assert.equal(new Set(results.map(result => result.job.syncId)).size, 1);
  const claims = await Promise.all(stores.map((store, index) => store.claim({ owner: 'worker-' + index })));
  assert.equal(claims.filter(Boolean).length, 1);
});

test('PostgreSQL holds, supersedes and releases the merge request row for a refresh', { skip: !postgresShadowAvailable }, async t => {
  const { store, sql, namespace, companyId } = await postgres(t);
  const ref = { runId: 'run-1', nodeId: 'request-merge', attemptIndex: 1, kind: 'implementation_merge_request', fingerprint: 'f' };
  await sql.unsafe(`INSERT INTO ${namespace}.adlc_merge_requests (company_id,run_id,node_id,attempt_index,kind,fingerprint,request_json,disposition,observed_revision)
    VALUES ($1,$2,$3,$4,$5,$6,'{}'::jsonb,'admitted',1)`, [companyId, ref.runId, ref.nodeId, ref.attemptIndex, ref.kind, ref.fingerprint]);
  const state = async () => (await sql.unsafe(`SELECT execution_state, execution_reason FROM ${namespace}.adlc_merge_requests`))[0];
  await store.setRequestState(ref, companyId, 'sync-pending', 'branch-sync-1');
  assert.deepEqual({ ...await state() }, { execution_state: 'sync-pending', execution_reason: 'branch-sync-1' });
  await store.setRequestState(ref, companyId, 'superseded', 'branch-sync-1');
  assert.equal((await state()).execution_state, 'superseded');
  await store.setRequestState(ref, companyId, null, null);
  assert.equal((await state()).execution_state, null);
  await sql.unsafe(`UPDATE ${namespace}.adlc_merge_requests SET execution_state='recorded'`);
  await store.setRequestState(ref, companyId, 'superseded', 'late');
  assert.equal((await state()).execution_state, 'recorded');
  await assert.rejects(sql.unsafe(`UPDATE ${namespace}.adlc_merge_requests SET execution_state='bogus'`));
});
