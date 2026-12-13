import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresShadowDatabase, postgresShadowAvailable } from '../helpers/postgres-shadow.mjs';
import { readDelivery, writeDelivery } from '../../src/plugin/scheduling-store.mjs';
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
