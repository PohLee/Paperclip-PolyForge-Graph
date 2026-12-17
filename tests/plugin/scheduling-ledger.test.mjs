import test from 'node:test';
import assert from 'node:assert/strict';
import { createSchedulingLedger } from '../../src/plugin/scheduling-ledger.mjs';
import { validatePluginRuntimeExecute, validatePluginRuntimeQuery } from '../helpers/paperclip-sql-validator.mjs';

test('delivery updates use revision CAS and preserve the kernel document', async () => {
  let row = null;
  const db = { namespace: 'plugin_test', async query(sql) { validatePluginRuntimeQuery(sql, this.namespace); return row ? [structuredClone(row)] : []; }, async execute(sql, args) { validatePluginRuntimeExecute(sql, this.namespace); if (sql.startsWith('INSERT')) { if (row) return { rowCount: 0 }; row = { revision: 0, doc: JSON.parse(args[2]) }; return { rowCount: 1 }; } if (row?.revision !== args[2]) return { rowCount: 0 }; row = { revision: row.revision + 1, doc: JSON.parse(args[3]) }; return { rowCount: 1 }; } };
  const ledger = createSchedulingLedger(db);
  assert.equal(await ledger.write('c','d',null,{ waves: [], candidates: [], checkpoints: [] }), true);
  assert.equal(await ledger.update('c','d',0, doc => ({ ...doc, waves: [{ id: 'w' }] })), true);
  assert.equal(await ledger.update('c','d',0, () => { throw Error('stale callback'); }), false);
  assert.deepEqual(await ledger.read('c','d'), { revision: 1, doc: { waves: [{ id: 'w' }], candidates: [], checkpoints: [] } });
});
