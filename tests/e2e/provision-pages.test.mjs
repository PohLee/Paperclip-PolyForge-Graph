import test from 'node:test';
import assert from 'node:assert/strict';
import { provisionPack, alignCompanyOrganization } from '../../src/plugin/alignment.mjs';
test('provisioning follows bounded pages and combines results before alignment', async () => {
 const seen=[];
 const result=await provisionPack(async(op, fields)=>{seen.push(fields.cursor); return {packId:'p',version:'1.0.0',nextCursor:fields.cursor===0?1:null,agents:[{agentId:String(fields.cursor)}],skills:[],roleBindings:{a:'a'}};},{id:'p',version:'1.0.0'});
 assert.deepEqual(seen,[0,1]); assert.equal(result.agents.length,2);
});
test('failed provisioning exposes partial progress and a new invocation resumes safely from reconciliation', async () => {
 const resources=new Set(); let fail=true;
 const command=async(op,{cursor})=>{if(cursor===1&&fail)throw Error('host unavailable');resources.add(cursor);return {packId:'p',version:'1.0.0',nextCursor:cursor===0?1:null,agents:[],skills:[]};};
 await assert.rejects(provisionPack(command,{id:'p',version:'1.0.0'}),/host unavailable/);
 assert.deepEqual([...resources],[0]); fail=false;
 await provisionPack(command,{id:'p',version:'1.0.0'});assert.deepEqual([...resources],[0,1]);
});

for (const bad of [undefined, null, {}, { nextCursor: undefined }, { nextCursor: '1' }, { nextCursor: 0 }, { nextCursor: 1.5 }, { nextCursor: -1 }]) {
  for (const afterFirst of [false, true]) {
    test(`malformed provisioning response ${JSON.stringify(bad)} afterFirst=${afterFirst} blocks alignment`, async () => {
      const operations = [];
      await assert.rejects(alignCompanyOrganization({ companyId: 'company', pack: { id: 'p', version: '1.0.0' },
        command: async (op, fields) => {
          operations.push(op);
          if (afterFirst && fields.cursor === 0) return { packId: 'p', version: '1.0.0', agents: [], skills: [], nextCursor: 1 };
          return bad && { packId: 'p', version: '1.0.0', agents: [], skills: [], ...bad };
        } }), /Invalid provisioning progress/);
      assert.deepEqual(operations, Array(afterFirst ? 2 : 1).fill('provision-pack'));
    });
  }
}
