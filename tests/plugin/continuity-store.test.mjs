import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwner, readOwner, claimOwner, appendEvent, listEvents } from '../../src/plugin/continuity-store.mjs';
import { validatePluginRuntimeExecute, validatePluginRuntimeQuery } from '../helpers/paperclip-sql-validator.mjs';

import { createEvent, eventDigest } from '../../../PolyForge-Stacks/shared/adlc/continuity/index.mjs';
const binding={projectId:'p',deliveryId:'d'};
const state={activeOwner:{instanceId:'instance-1',epoch:1,state:'active'}};
const makeEvent=(events, id, epoch=1)=>createEvent({binding,events,eventId:id,type:'delivery.started',epoch,actor:{ref:'a',kind:'agent'},body:{},at:'2026-12-13T01:00:00.000Z'});
function fixture() {
  let owner=null; const events=[], quarantine=[];
  return {namespace:'plugin_test',events,quarantine,
    async execute(sql,a) {
      if (sql.startsWith('INSERT INTO plugin_test.graph_delivery_owner')) { if(owner)return {rowCount:0}; owner={writer_instance_id:a[2],epoch:1,revision:0,state:JSON.parse(a[3]),freeze:null}; return {rowCount:1}; }
      if (sql.startsWith('UPDATE plugin_test.graph_delivery_owner')) { if(!owner||owner.epoch!==a[2]||owner.revision!==a[3]||owner.writer_instance_id!==a[5]||owner.freeze!==null||owner.state.activeOwner?.instanceId!==owner.writer_instance_id||owner.state.activeOwner?.epoch!==owner.epoch||owner.state.activeOwner?.state!=='active')return {rowCount:0}; owner.writer_instance_id=a[4]; owner.epoch++; owner.revision++; owner.state.activeOwner={instanceId:a[4],epoch:owner.epoch,state:'active'}; return {rowCount:1}; }
      if (sql.startsWith('INSERT INTO plugin_test.graph_cont_event')) { if(!owner||owner.epoch!==a[2]||owner.revision!==a[3]||owner.writer_instance_id!==a[13]||owner.freeze!==null||owner.state.activeOwner?.instanceId!==owner.writer_instance_id||owner.state.activeOwner?.epoch!==owner.epoch||owner.state.activeOwner?.state!=='active'||a[4]!==events.length+1||(events.length&&events.at(-1).digest!==a[9]))return {rowCount:0}; events.push({seq:a[4],event_id:a[5],type:a[6],epoch:a[2],actor:JSON.parse(a[7]),body:JSON.parse(a[8]),prev:a[9],digest:a[10],at:a[11]}); owner.revision++;owner.state=JSON.parse(a[12]);return {rowCount:1}; }
      if(sql.startsWith('INSERT INTO plugin_test.graph_cont_quarantine')){if(owner.epoch!==a[5]||owner.revision!==a[6]||owner.writer_instance_id!==a[7])return {rowCount:0}; quarantine.push({reason:a[3]});return {rowCount:1};} throw new Error(sql);
    },
    async query(sql,a){ if(sql.includes('graph_delivery_owner'))return owner?[structuredClone(owner)]:[]; if(sql.startsWith('SELECT digest'))return events.filter(e=>e.event_id===a[2]).map(e=>({digest:e.digest})); if(sql.includes('graph_cont_event'))return structuredClone(events);throw new Error(sql); }
  };
}
test('fenced append, replay, conflict and takeover',async()=>{
 const db=fixture(), first=makeEvent([],'e1'), expected={epoch:1,revision:0,writerInstanceId:'instance-1'};
 assert.equal(await createOwner(db,'c','d','instance-1',state),true);
 assert.equal(await createOwner(db,'c','d','instance-1',state),false);
 assert.equal((await appendEvent(db,'c','d',expected,first,binding)).status,'appended');
 assert.equal((await appendEvent(db,'c','d',expected,first,binding)).status,'duplicate');
 const conflict=makeEvent([],'e1',1); conflict.body={changed:true};
 assert.equal((await appendEvent(db,'c','d',expected,conflict,binding)).status,'stale_or_invalid_chain');
 assert.equal(db.quarantine.length,0);
 assert.equal((await appendEvent(db,'c','d',{...expected,revision:1},conflict,binding)).status,'event_conflict');
 assert.equal(await claimOwner(db,'c','d',{...expected,revision:1,authorizeTakeover:()=>true},'instance-2'),true);
 assert.equal(await claimOwner(db,'c','d',{...expected,revision:1,authorizeTakeover:()=>true},'instance-3'),false);
 const next=makeEvent([first],'e2',2);
 assert.equal((await appendEvent(db,'c','d',{epoch:2,revision:2,writerInstanceId:'instance-1'},next,binding)).status,'stale_or_invalid_chain');
 assert.equal((await appendEvent(db,'c','d',{epoch:2,revision:2,writerInstanceId:'instance-2'},next,binding)).status,'appended');
 assert.equal((await readOwner(db,'c','d')).revision,3);
 assert.deepEqual((await listEvents(db,'c','d')).map(e=>e.eventId),['e1','e2']);
});
const event=makeEvent([],'invalid');
test('invalid identifiers and unsafe fence values fail closed', async () => {
  const db=fixture();
  await assert.rejects(createOwner({...db,namespace:'public'},'c','d','instance-1',state),/identifier/);
  await assert.rejects(claimOwner(db,'c','d',{epoch:0,revision:Number.MAX_SAFE_INTEGER+1},'i',{}),/fence/);
  await assert.rejects(appendEvent(db,'c','d',{epoch:0,revision:0},{...event,deliveryId:'other'},{}),/fence/);
});

test('generic Graph append cannot forge ownership or handoff controls', async () => {
  const db=fixture(), expected={epoch:1,revision:0,writerInstanceId:'instance-1'};
  await createOwner(db,'c','d','instance-1',state);
  for (const type of ['handoff.frozen','handoff.voided','handoff.accepted','owner.freeze','owner.thaw','owner.acquire']) {
    const event=createEvent({binding,events:[],eventId:type,type,epoch:1,actor:{ref:'a'},body:{handoffId:'h'},at:'2026-12-13T01:00:00Z'});
    await assert.rejects(appendEvent(db,'c','d',expected,event,binding),/dedicated operation/);
  }
  assert.equal(db.events.length,0);
  assert.equal((await readOwner(db,'c','d')).revision,0);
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


test('noncanonical rehashed timestamps are rejected before database writes', async()=>{
 const db=fixture(), expected={epoch:1,revision:0,writerInstanceId:'instance-1'};
 await createOwner(db,'c','d','instance-1',state);
 for (const at of ['2026-12-13T01:00:00Z','2026-02-30T01:00:00.000Z','invalid',null]) {
  const event={...makeEvent([],'bad'),at}; event.digest=eventDigest(event);
  assert.equal((await appendEvent(db,'c','d',expected,event,binding)).status,'stale_or_invalid_chain');
 }
 assert.equal(db.events.length,0); assert.equal(db.quarantine.length,0); assert.equal((await readOwner(db,'c','d')).revision,0);
 assert.equal((await appendEvent(db,'c','d',expected,makeEvent([],'good'),binding)).status,'appended');
});


test('Graph append replays decision authority using only injected policy', async()=>{
 const db=fixture(), expected={epoch:1,revision:0,writerInstanceId:'instance-1'};
 await createOwner(db,'c','d','instance-1',state);
 const row={schemaVersion:1,seq:1,eventId:'row1',decisionId:'D',atUtc:'2026-12-13T01:00:00Z',projectId:'p',deliveryId:'d',actorRef:'a',role:'agent',action:'scope',status:'proposed'};
 const proposal=createEvent({binding,events:[],eventId:'proposal',type:'decision.recorded',epoch:1,actor:{ref:'a'},body:{row},at:'2026-12-13T01:00:00Z'});
 const approval=createEvent({binding,events:[proposal],eventId:'approval',type:'decision.approved',epoch:1,actor:{ref:'a'},body:{row:{...row,seq:2,eventId:'row2',status:'approved',authorityRef:'approval:A'}},at:'2026-12-13T01:00:01Z'});
 assert.equal((await appendEvent(db,'c','d',expected,proposal,binding)).status,'appended');
 const next={...expected,revision:1};
 assert.equal((await appendEvent(db,'c','d',next,approval,binding)).status,'stale_or_invalid_chain');
 assert.equal(db.events.length,1);
 assert.equal((await appendEvent(db,'c','d',next,approval,binding,{authorityStore:{verify:ref=>ref==='approval:A'}})).status,'appended');
});
