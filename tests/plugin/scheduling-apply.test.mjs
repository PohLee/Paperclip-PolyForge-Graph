import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSchedulingApplyReady, assertSchedulingLineageReady, executeImplementationRequests } from '../../src/plugin/adlc-implementation.mjs';

test('scheduled candidates cannot fall through legacy merge without host-derived obligations',()=>{
 assert.doesNotThrow(()=>assertSchedulingApplyReady({}));
 assert.doesNotThrow(()=>assertSchedulingApplyReady({graph:{id:'implementation',version:'0.1.14'}}));
 assert.throws(()=>assertSchedulingApplyReady({graph:{id:'implementation-continue',version:'0.1.0'}}),/obligation verification is unavailable/);
 assert.throws(()=>assertSchedulingApplyReady({graph:{id:'implementation-continue',version:'0.1.0'}},true),/obligation verification is unavailable/);
 for (const graph of [{id:'implementation',version:'0.2.0'},{id:'future',version:'1',compatibility:{requiredCapabilities:{'delivery-scheduling':'^1.0.0'}}}])
   assert.throws(()=>assertSchedulingApplyReady({graph,scheduling:false}),/obligation verification is unavailable/);
 assert.throws(()=>assertSchedulingApplyReady({scheduling:{baselineReport:{status:'accept'},receipts:[{status:'pass'}]}}),/obligation verification is unavailable/);
});

test('persisted run and ancestor bindings gate scheduled continuation',async()=>{
 const rows=new Map();
 const db={namespace:'plugin_test',query:async(sql,[company,id])=>rows.get(`${sql.includes('graph_capacity_entry')?'capacity':'unit'}:${company}:${id}`)??[]};
 const run={id:'child',graph:{id:'implementation',version:'0.1.14'},parentRunId:'parent'};
 const parent={id:'parent',graph:{id:'implementation',version:'0.1.14'}};
 await assertSchedulingLineageReady(db,'company',run,{parent});
 for (const binding of ['capacity:company:child','unit:company:child','capacity:company:parent','unit:company:parent']) {
  rows.set(binding,[{}]); await assert.rejects(assertSchedulingLineageReady(db,'company',run,{parent}),/obligation verification is unavailable/); rows.delete(binding);
 }
 await assert.rejects(assertSchedulingLineageReady(db,'company',run,{}),/obligation verification is unavailable/);
});

test('legacy implementation reaches existing queue handling while durable scheduled binding is deferred',async()=>{
 for (const scheduled of [false,true]) {
  const row={company_id:'company',run_id:'run',node_id:'node',attempt_index:1,kind:'implementation_merge_request',fingerprint:'fingerprint'};
  const run={id:'run',graph:{id:'implementation',version:'0.1.14'},input:{projectId:'project'}};
  const writes=[], warnings=[]; let configReads=0;
  const db={namespace:'plugin_test',async query(sql) {
   if(sql.startsWith('SELECT * FROM plugin_test.adlc_merge_requests')) return [row];
   if(sql.startsWith('SELECT 1 FROM plugin_test.adlc_merge_requests')) return [{}];
   if(sql.includes('WITH candidates AS MATERIALIZED')) return [{revision:1,section:'',entry:'',document:{revision:1,runs:{run},decisions:[]}}];
   if(sql.includes('graph_capacity_entry')) return scheduled?[{}]:[];
   if(sql.includes('graph_unit_dispatch')) return [];
   if(sql.includes('adlc_branch_syncs')) return [];
   throw new Error(sql);
  }, async execute(sql,args){writes.push(args);return {rowCount:1};}};
  const host={db,config:{get:async()=>{configReads++;return {adlcProjects:{project:{implementationMergeEnabled:false}}};}},logger:{warn:(...x)=>warnings.push(x)}};
  await executeImplementationRequests({host,engineFor:async()=>({engine:{}})});
  assert.equal(configReads,scheduled?0:1);
  assert.equal(writes[0][6],scheduled?'verification-failed':null);
  assert.equal(warnings.length,scheduled?1:0);
 }
});
