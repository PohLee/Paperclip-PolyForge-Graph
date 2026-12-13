import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwner, readOwner, claimOwner, appendEvent, listEvents } from '../../src/plugin/continuity-store.mjs';
import { validatePluginRuntimeExecute, validatePluginRuntimeQuery } from '../helpers/paperclip-sql-validator.mjs';

function fixture() {
  let owner = null; const events = [], quarantine = [];
  return { namespace:'plugin_test', events, quarantine,
    async execute(sql, a) {
      validatePluginRuntimeExecute(sql, this.namespace);
      if (sql.startsWith('INSERT INTO plugin_test.graph_delivery_owner')) {
        if (owner) return {rowCount:0}; owner = {writer_instance_id:a[2],epoch:0,revision:0,state:JSON.parse(a[3]),freeze:null}; return {rowCount:1};
      }
      if (sql.startsWith('UPDATE plugin_test.graph_delivery_owner')) {
        if (!owner || owner.epoch !== a[2] || owner.revision !== a[3]) return {rowCount:0};
        Object.assign(owner,{writer_instance_id:a[4],epoch:owner.epoch+1,revision:owner.revision+1,state:JSON.parse(a[5]),freeze:JSON.parse(a[6])}); return {rowCount:1};
      }
      if (sql.startsWith('INSERT INTO plugin_test.graph_cont_event')) {
        if (!owner || owner.epoch !== a[2] || owner.revision !== a[3] || a[4] !== events.length+1 || (events.length && events.at(-1).digest !== a[9]) || events.some(e => e.event_id === a[5])) return {rowCount:0};
        events.push({seq:a[4],event_id:a[5],type:a[6],epoch:a[2],actor:JSON.parse(a[7]),body:JSON.parse(a[8]),prev:a[9],digest:a[10],at:a[11]});
        owner.revision++; owner.state=JSON.parse(a[12]); return {rowCount:1};
      }
      if (sql.startsWith('INSERT INTO plugin_test.graph_cont_quarantine')) { quarantine.push({reason:a[3],record:JSON.parse(a[4])}); return {rowCount:1}; }
      throw new Error(sql);
    },
    async query(sql,a) {
      validatePluginRuntimeQuery(sql, this.namespace);
      if (sql.includes('graph_delivery_owner')) return owner ? [structuredClone(owner)] : [];
      if (sql.startsWith('SELECT digest')) return events.filter(e=>e.event_id===a[2]).map(e=>({digest:e.digest}));
      if (sql.includes('graph_cont_event')) return structuredClone(events);
      throw new Error(sql);
    },
  };
}
const event = {schema:'polyforge.continuity-event/1',seq:1,eventId:'e1',type:'delivery.started',deliveryId:'d',epoch:0,actor:{ref:'a',kind:'agent'},body:{},prev:'genesis',digest:'digest-1',at:'2026-12-13T01:00:00Z'};

test('fenced append, idempotent replay, conflict quarantine and takeover', async () => {
  const db=fixture();
  assert.equal(await createOwner(db,'c','d','instance-1',{}),true);
  assert.equal(await createOwner(db,'c','d','instance-2',{}),false);
  assert.deepEqual(await appendEvent(db,'c','d',{epoch:0,revision:0},event,{count:1}),{status:'appended'});
  assert.deepEqual(await appendEvent(db,'c','d',{epoch:0,revision:0},event,{count:1}),{status:'duplicate'});
  assert.deepEqual(await appendEvent(db,'c','d',{epoch:0,revision:0},{...event,digest:'different'},{count:2}),{status:'event_conflict'});
  assert.equal(db.quarantine[0].reason,'event_conflict');
  assert.equal(db.events.length,1);
  assert.equal(await claimOwner(db,'c','d',{epoch:0,revision:1},'instance-2',{count:1}),true);
  assert.equal(await claimOwner(db,'c','d',{epoch:0,revision:1},'instance-3',{}),false);
  const next={...event,seq:2,eventId:'e2',prev:'digest-1',digest:'digest-2'};
  assert.deepEqual(await appendEvent(db,'c','d',{epoch:0,revision:1},next,{}),{status:'stale_or_invalid_chain'});
  assert.deepEqual(await appendEvent(db,'c','d',{epoch:1,revision:2},{...next,epoch:1,prev:'wrong'},{}),{status:'stale_or_invalid_chain'});
  assert.deepEqual(await appendEvent(db,'c','d',{epoch:1,revision:2},{...next,epoch:1},{count:2}),{status:'appended'});
  assert.deepEqual(await readOwner(db,'c','d'),{writerInstanceId:'instance-2',epoch:1,revision:3,state:{count:2},freeze:null});
  assert.deepEqual((await listEvents(db,'c','d')).map(e=>e.eventId),['e1','e2']);
});

test('invalid identifiers and unsafe fence values fail closed', async () => {
  const db=fixture();
  await assert.rejects(createOwner({...db,namespace:'public'},'c','d','i',{}),/identifier/);
  await assert.rejects(claimOwner(db,'c','d',{epoch:0,revision:Number.MAX_SAFE_INTEGER+1},'i',{}),/fence/);
  await assert.rejects(appendEvent(db,'c','d',{epoch:0,revision:0},{...event,deliveryId:'other'},{}),/fence/);
});

test('trusted import admits only the continuity entry point', async () => {
  const { continuityKernel } = await import('../../src/plugin/trusted-pack-adapters.mjs');
  assert.equal(continuityKernel.CONTINUITY_VERSION, '1.0.0');
  assert.equal(typeof continuityKernel.verifyEvents, 'function');
  const { trustedPackImportPlugin } = await import('../../scripts/trusted-pack-imports.mjs');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../../../PolyForge-Stacks/', import.meta.url));
  const importer = fileURLToPath(new URL('../../src/plugin/trusted-pack-adapters.mjs', import.meta.url));
  const resolvers = [];
  trustedPackImportPlugin(root).setup({onResolve(options, callback) { resolvers.push({options,callback}); }, onLoad() {}});
  const resolve = resolvers[0].callback;
  assert.match(resolve({importer,path:'../../../PolyForge-Stacks/shared/adlc/continuity/index.mjs'}).path.replaceAll('\\','/'), /shared\/adlc\/continuity\/index\.mjs$/);
  for (const path of ['continuity/controls/fault.mjs','continuity/fixtures/sample.mjs','continuity/matrix/fixtures/fake-runner.mjs']) {
    assert.throws(() => resolve({importer,path:`../../../PolyForge-Stacks/shared/adlc/${path}`}), /Unrecognized/);
  }
  assert.throws(() => resolve({importer:root,path:'../../../PolyForge-Stacks/shared/adlc/continuity/index.mjs'}), /Unrecognized/);
});
