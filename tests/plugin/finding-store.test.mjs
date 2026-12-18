import test from 'node:test';
import assert from 'node:assert/strict';
import { insertOriginal, insertDisposition, insertVote, projectSeatFindings } from '../../src/plugin/finding-store.mjs';
import { validatePluginRuntimeExecute, validatePluginRuntimeQuery } from '../helpers/paperclip-sql-validator.mjs';

test('seat projection selects only its originals and never restricted dispositions', async () => {
  const calls = [];
  const db = { namespace: 'plugin_test', async execute(sql, args) { validatePluginRuntimeExecute(sql, this.namespace); calls.push({sql,args}); return {rowCount:1}; }, async query(sql,args) { validatePluginRuntimeQuery(sql, this.namespace); calls.push({sql,args}); return [{ finding_id:'f', binding:'{}', original:'{"text":"own"}' }]; } };
  await insertOriginal(db,'c','d','f','seat-a',{}, {text:'own'});
  await insertVote(db,'c','d','seat-a','b',{verdict:'rework'});
  await insertDisposition(db,'c','d','f',1,{decision:'defer'},'pe');
  const rows = await projectSeatFindings(db,'c','d','seat-a');
  assert.equal(rows[0].original.text, 'own');
  assert.match(calls[2].sql, /graph_finding_restricted/);
  assert.doesNotMatch(calls[2].sql, /graph_vote/);
  assert.doesNotMatch(calls[3].sql, /restricted|graph_vote/);
  assert.deepEqual(calls[3].args, ['c','d','seat-a']);
});
