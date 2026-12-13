import test from 'node:test';
import assert from 'node:assert/strict';
import { poolEventFromFailure, poolEventFromBalance } from '../../src/plugin/pool-health.mjs';
test('quota observations are distinct from unrelated infrastructure errors', () => {
  assert.equal(poolEventFromFailure('p',{status:429},'t','e').type,'pool.rate_limited');
  assert.equal(poolEventFromFailure('p',{code:'provider_quota'},'t','e').type,'pool.exhausted');
  assert.equal(poolEventFromFailure('p',{status:503},'t','e'),null);
});
test('balance without a unit remains unknown', () => {
  assert.equal(poolEventFromBalance('p',{value:5,total:10,source:'s',ttlMs:100},'t','e'),null);
  assert.equal(poolEventFromBalance('p',{value:0,total:10,unit:'credits',source:'s',ttlMs:100},'t','e').value,0);
});
test('host records bounded jitter for deterministic quota replay', () => {
  assert.equal(poolEventFromFailure('p',{status:429},'t','e',.1).jitter,.1);
  assert.throws(()=>poolEventFromFailure('p',{status:429},'t','e',1),/Invalid jitter/);
});
