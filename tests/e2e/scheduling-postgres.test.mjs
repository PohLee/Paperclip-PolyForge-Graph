import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresShadowDatabase, postgresShadowAvailable } from '../helpers/postgres-shadow.mjs';
import { insertEntry, readDelivery, writeDelivery } from '../../src/plugin/scheduling-store.mjs';
import { createCapacityService } from '../../src/plugin/capacity-service.mjs';
import { insertOriginal } from '../../src/plugin/finding-store.mjs';

test('scheduling persistence enforces CAS and immutable originals in PostgreSQL', {skip: !postgresShadowAvailable}, async t => {
  const { db, sql, namespace, companyId } = await createPostgresShadowDatabase(t, {full:true});
  assert.equal(await writeDelivery(db,companyId,'d',null,{waves:[]}),true);
  assert.equal(await writeDelivery(db,companyId,'d',0,{waves:['w']}),true);
  assert.equal(await writeDelivery(db,companyId,'d',0,{waves:[]}),false);
  assert.deepEqual((await readDelivery(db,companyId,'d')).doc,{waves:['w']});
  await insertOriginal(db,companyId,'d','f','a',{}, {text:'original'});
  await assert.rejects(sql.unsafe(`UPDATE ${namespace}.graph_finding_original SET original='{}'::jsonb WHERE company_id=$1`,[companyId]), /immutable/);
  await assert.rejects(sql.unsafe(`DELETE FROM ${namespace}.graph_finding_original WHERE company_id=$1`,[companyId]), /immutable/);
});

test('PostgreSQL requires verified persisted terminal proof and immutable delivery evidence', {skip: !postgresShadowAvailable}, async t => {
  const { db, sql, namespace, companyId } = await createPostgresShadowDatabase(t, {full:true});
  await insertEntry(db, companyId, {
    entryId: 'entry', deliveryKey: 'delivery', projectId: 'project', roleClass: 'development',
    poolId: 'pool', resources: [], state: 'started', reservedAt: '2026-01-01T00:00:00Z', request: {},
  });
  const args = { companyId, entryId: 'entry', fromState: 'started', toState: 'exit_confirmed', fence: 0, at: '2026-01-01T00:01:00Z', proof: { execution: 'confirmed' } };
  await assert.rejects(createCapacityService({ db }).transitionEntry(args), /Verified execution proof/);
  const service = createCapacityService({ db, verifyExecutionProof: async (proof, context) => proof.execution === 'confirmed' && context.entryId === 'entry' });
  assert.equal(await service.transitionEntry(args), true);
  assert.equal(await service.transitionEntry(args), false);
  const [row] = await sql.unsafe(`SELECT state,transition_proof FROM ${namespace}.graph_capacity_entry WHERE company_id=$1`, [companyId]);
  assert.equal(row.state, 'exit_confirmed');
  assert.equal(row.transition_proof.context.entryId, 'entry');
  assert.equal(await service.releaseSlot({ ...args, fromState: 'exit_confirmed', fence: 1 }), true);
  assert.equal(await service.releaseSlot({ ...args, fromState: 'exit_confirmed', fence: 1 }), false);
  await sql.unsafe(`INSERT INTO ${namespace}.graph_vote (company_id,delivery_key,seat_id,binding_id,vote) VALUES ($1,'delivery','seat','binding','{}')`, [companyId]);
  await assert.rejects(sql.unsafe(`UPDATE ${namespace}.graph_vote SET vote='{}' WHERE company_id=$1`, [companyId]), /immutable/);
  await assert.rejects(sql.unsafe(`DELETE FROM ${namespace}.graph_vote WHERE company_id=$1`, [companyId]), /immutable/);
});
