import test from 'node:test';
import assert from 'node:assert/strict';
import { scoped, appendPolicyRevision, compareAndSetPolicyHead, saveReport, readReport, appendReportAccess } from '../../src/plugin/efficiency-store.mjs';
import { validatePluginRuntimeExecute, validatePluginRuntimeQuery } from '../helpers/paperclip-sql-validator.mjs';

const db = { namespace:'plugin_test', calls:[], async execute(sql,args) { validatePluginRuntimeExecute(sql,this.namespace); this.calls.push({sql,args}); return {rowCount:1}; }, async query(sql,args) { validatePluginRuntimeQuery(sql,this.namespace); this.calls.push({sql,args}); return []; } };
test('store scopes policy, reports and access records and parameterizes inputs', async () => {
  const doc={scope:{companyId:'c',projectId:'p'}};
  assert.equal(await appendPolicyRevision(db,'c','p',{revision:1,doc,digest:'d',actor:{id:'a'},authorityRef:'r'}),true);
  assert.equal(await compareAndSetPolicyHead(db,'c','p',null,{revision:1,digest:'d'}),true);
  assert.equal(await compareAndSetPolicyHead(db,'c','p',{revision:1,digest:'d'},{revision:2,digest:'e'}),true);
  assert.equal(await saveReport(db,'c','p',{revision:1,audience:'owner',basis:{},policyRevision:1,reportDigest:'d',attachmentRef:'a'}),true);
  assert.equal(await readReport(db,'c','p',1,'owner'),null);
  assert.equal(await appendReportAccess(db,'c','p',{reportRevision:1,viewer:'v',ref:'a'}),true);
  for (const call of db.calls) assert.deepEqual(call.args.slice(0,2),['c','p']);
  assert.match(db.calls[2].sql,/revision=\$3 AND digest=\$4/);
});
test('invalid scope and cross-project policy fail before writing', async () => {
  assert.throws(()=>scoped({...db,namespace:'public'},'c','p'),/scope/);
  await assert.rejects(appendPolicyRevision(db,'c','p',{revision:1,doc:{scope:{companyId:'c',projectId:'other'}},digest:'d',actor:{},authorityRef:'r'}),/scope/);
  await assert.rejects(compareAndSetPolicyHead(db,'c','p',null,{revision:2,digest:'d'}),/head/);
});
