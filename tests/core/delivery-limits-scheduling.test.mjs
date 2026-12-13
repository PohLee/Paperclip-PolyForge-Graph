import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeDeliveryReset, initDelivery, schedulingControlledWait, settleDeliveryTransitions, deliverySnapshot } from '../../src/core/delivery-limits.mjs';

test('linked runs share their reset allowance and a stopped chain cannot resume', () => {
  const state = { runs: {}, deliveries: {}, audit: [] };
  const make = id => ({ id, status: 'running', scheduling: { chainRoot: id }, input: { deliveryId: 'd', segment_resume: { chainRoot: id } }, graph: { nodes: [], maxRunResets: 2 } });
  const a = make('a'); initDelivery(state, a, '2026-01-01T00:00:00Z'); state.runs.a = a;
  assert.equal(consumeDeliveryReset(state, a).count, 1);
  const b = make('b'); initDelivery(state, b, '2026-01-01T00:00:00Z'); state.runs.b = b;
  assert.equal(consumeDeliveryReset(state, b).count, 2);
  assert.equal(consumeDeliveryReset(state, b).allowed, false);
  assert.throws(() => initDelivery(state, make('c'), '2026-01-01T00:00:00Z'), /linked chain/);
  const forged = make('forged');
  delete forged.scheduling;
  assert.throws(() => initDelivery(state, forged, '2026-01-01T00:00:00Z'), /Verified scheduling state/);
});

test('controlled waits require explicit paths and no occupied entries', () => {
  const run = { id: 'r', status: 'running', input: {}, graph: { nodes: [] }, scheduling: { snapshot: { paths: [{ controlled: true }], entries: [] } } };
  const state = { runs: { r: run }, deliveries: {}, audit: [] };
  initDelivery(state, run, '2026-01-01T00:00:00Z');
  assert.equal(schedulingControlledWait(state, run), true);
  settleDeliveryTransitions(state, { r: 'running' }, '2026-01-01T00:01:00Z', () => {}, (s, r) => !schedulingControlledWait(s, r));
  run.scheduling.snapshot.entries.push({ state: 'unknown' });
  assert.equal(schedulingControlledWait(state, run), false);
  settleDeliveryTransitions(state, { r: 'running' }, '2026-01-01T00:03:00Z', () => {}, (s, r) => !schedulingControlledWait(s, r));
  assert.equal(deliverySnapshot(state, run, '2026-01-01T00:03:00Z').scheduling.pausedMs, 120000);
});
