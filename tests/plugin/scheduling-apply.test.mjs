import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSchedulingApplyReady } from '../../src/plugin/adlc-implementation.mjs';

test('scheduled candidates cannot fall through legacy merge without host-derived obligations',()=>{
 assert.doesNotThrow(()=>assertSchedulingApplyReady({}));
 assert.doesNotThrow(()=>assertSchedulingApplyReady({graph:{id:'implementation',version:'0.1.14'}}));
 for (const graph of [{id:'implementation',version:'0.2.0'},{id:'implementation-continue',version:'0.1.0'},
   {id:'future',version:'1',compatibility:{requiredCapabilities:{'delivery-scheduling':'^1.0.0'}}}])
   assert.throws(()=>assertSchedulingApplyReady({graph,scheduling:false}),/obligation verification is unavailable/);
 assert.throws(()=>assertSchedulingApplyReady({scheduling:{baselineReport:{status:'accept'},receipts:[{status:'pass'}]}}),/obligation verification is unavailable/);
});
