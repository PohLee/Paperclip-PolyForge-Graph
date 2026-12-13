import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createOwner, claimOwner, appendEvent, readOwner } from '../../src/plugin/continuity-store.mjs';
import { createEvent } from '../../../PolyForge-Stacks/shared/adlc/continuity/index.mjs';

test('PostgreSQL enforces persistent writer, epoch, revision and freeze fences', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {default:postgres}=await import('../../../validation-tools/node_modules/postgres/src/index.js');
 const sql=postgres('postgres://postgres:polyforge_test@127.0.0.1:55439/polyforge_test');
 const namespace=`plugin_cont_${randomUUID().replaceAll('-','')}`;
 await sql.unsafe(`CREATE SCHEMA ${namespace}`);
 t.after(async()=>{await sql.unsafe(`DROP SCHEMA ${namespace} CASCADE`);await sql.end();});
 for(const file of ['027_delivery_continuity.sql','035_continuity_owner_epoch.sql']) {
   const text=await readFile(new URL(`../../migrations/${file}`,import.meta.url),'utf8');
   await sql.unsafe(text.replaceAll('plugin_polyforge_graph_ff7d84e8bb',namespace));
 }
 const db={namespace,async query(q,p){return [...await sql.unsafe(q,p)]},async execute(q,p){const jsonIndexes=q.startsWith(`INSERT INTO ${namespace}.graph_cont_event`) ? [7,8,12] : q.startsWith(`INSERT INTO ${namespace}.graph_cont_quarantine`) ? [4] : q.startsWith(`INSERT INTO ${namespace}.graph_delivery_owner`) ? [3] : []; const args=p.map((v,i)=>jsonIndexes.includes(i)?JSON.parse(v):v); const rows=await sql.unsafe(q,args);return {rowCount:rows.count}}};
 const company=randomUUID(), binding={projectId:'p',deliveryId:'d'}, a={epoch:1,revision:0,writerInstanceId:'a'};
 const initial={activeOwner:{instanceId:'a',epoch:1,state:'active'}};
 const make=(events,id,epoch)=>createEvent({binding,events,eventId:id,type:'delivery.started',epoch,actor:{ref:'a'},body:{},at:'2026-12-13T01:00:00.000Z'});
 const first=make([],'one',1);
 assert.equal(await createOwner(db,company,'d','a',initial),true);
 assert.equal((await appendEvent(db,company,'d',a,first,binding)).status,'appended');
 const claims=await Promise.all(['b','c'].map(id=>claimOwner(db,company,'d',{...a,revision:1,authorizeTakeover:()=>true},id)));
 assert.equal(claims.filter(Boolean).length,1);
 const owner=await readOwner(db,company,'d'), next=make([first],'two',2), expected={epoch:2,revision:2,writerInstanceId:owner.writerInstanceId};
 assert.equal((await appendEvent(db,company,'d',{...expected,writerInstanceId:'a'},next,binding)).status,'stale_or_invalid_chain');
 await sql.unsafe(`UPDATE ${namespace}.graph_delivery_owner SET "freeze"='{}'::jsonb WHERE company_id=$1`,[company]);
 assert.equal((await appendEvent(db,company,'d',expected,next,binding)).status,'stale_or_invalid_chain');
 assert.equal(await claimOwner(db,company,'d',{...expected,authorizeTakeover:()=>true},'z'),false);
 await sql.unsafe(`UPDATE ${namespace}.graph_delivery_owner SET "freeze"=NULL,state=jsonb_set(state,'{activeOwner,instanceId}','"intruder"'::jsonb) WHERE company_id=$1`,[company]);
 assert.equal((await appendEvent(db,company,'d',expected,next,binding)).status,'stale_or_invalid_chain');
 assert.equal(await claimOwner(db,company,'d',{...expected,authorizeTakeover:()=>true},'z'),false);
});
test('migration 035 upgrades valid epoch-zero owner and refuses invalid legacy ownership', {skip:process.env.POLYFORGE_RUN_POSTGRES_TESTS !== '1'}, async t=>{
 const {default:postgres}=await import('../../../validation-tools/node_modules/postgres/src/index.js');
 const sql=postgres('postgres://postgres:polyforge_test@127.0.0.1:55439/polyforge_test',{onnotice:()=>{}}), ns=`plugin_migrate_${randomUUID().replaceAll('-','')}`;
 await sql.unsafe(`CREATE SCHEMA ${ns}`); t.after(async()=>{await sql.unsafe(`DROP SCHEMA ${ns} CASCADE`);await sql.end();});
 const migration=await readFile(new URL('../../migrations/035_continuity_owner_epoch.sql',import.meta.url),'utf8');
 await sql.unsafe(`CREATE TABLE ${ns}.graph_delivery_owner(company_id uuid NOT NULL,delivery_id text NOT NULL,writer_instance_id text NOT NULL,epoch bigint NOT NULL,revision bigint NOT NULL,state jsonb NOT NULL,"freeze" jsonb)`);
 const id=randomUUID();
 await sql.unsafe(`INSERT INTO ${ns}.graph_delivery_owner VALUES ($1,'d','a',0,0,$2::jsonb,NULL)`,[id,{activeOwner:{instanceId:'a',epoch:0,state:'active'}}]);
 await sql.unsafe(migration.replaceAll('plugin_polyforge_graph_ff7d84e8bb',ns));
 const rows=await sql.unsafe(`SELECT epoch,state FROM ${ns}.graph_delivery_owner`);assert.equal(Number(rows[0].epoch),1);assert.equal(rows[0].state.activeOwner.epoch,1);
 await sql.unsafe(`ALTER TABLE ${ns}.graph_delivery_owner DROP CONSTRAINT graph_delivery_owner_epoch_check`);
 await sql.unsafe(`UPDATE ${ns}.graph_delivery_owner SET epoch=0,state='{}'::jsonb`);
 await assert.rejects(sql.unsafe(migration.replaceAll('plugin_polyforge_graph_ff7d84e8bb',ns)),/invalid legacy continuity ownership/);
});
