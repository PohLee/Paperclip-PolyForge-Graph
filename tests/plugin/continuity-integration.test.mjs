import test from 'node:test';
import assert from 'node:assert/strict';
import { exactContinuityEvidence, deliveryMessage } from '../../src/plugin/review-context.mjs';
import { planScreenshotMatrix } from '../../src/plugin/dispatch-state.mjs';
import { previewHandoffDecision, previewHandoffThaw } from '../../src/plugin/pack-runtime-recovery-store.mjs';
import { previewContinuityReconciliation } from '../../src/plugin/continuity-store.mjs';

test('exact evidence rejects a different subject version', () => {
  const subject = { type: 'sha', ref: 'repo', version: '2', digest: 'digest' };
  const requirement = { kind: 'review', subject, exactOnly: true };
  assert.equal(exactContinuityEvidence([requirement], [{ kind: 'review', subject: { ...subject, version: '1' }, validity: 'valid' }])[0].ok, false);
  assert.equal(exactContinuityEvidence([requirement], [{ kind: 'review', subject, validity: 'valid' }])[0].ok, true);
});

test('matrix applicability and delivery budget hold before a new start', () => {
  const inputs = { base: 'a', candidate: 'b', diff: ['ui/app.js'], impactMap: { approvedBy: 'pe', digest: 'd', rules: [{ glob: 'ui/**', class: 'frontend', surfaces: ['web'] }] } };
  const operation = { matrixId: 'm', operationId: 'o', buildDigest: 'b' };
  const first = planScreenshotMatrix(inputs, { rows: [{ id: 'web' }] }, {}, operation, { matrixRuns: 1 });
  assert.equal(first.status, 'charged');
  assert.equal(planScreenshotMatrix(inputs, { rows: [{ id: 'web' }] }, first.state, { ...operation, operationId: 'other' }, { matrixRuns: 1 }).status, 'waiting');
  assert.equal(planScreenshotMatrix({ ...inputs, diff: ['unknown'] }, {}, {}, operation, { matrixRuns: 1 }).status, 'hold-pe');
});

test('handoff acceptance and thaw require verified authority and proof', () => {
  assert.throws(() => previewHandoffDecision(null, 'accepted', {}, {}, true), /accept_forbidden/);
  assert.throws(() => previewHandoffThaw({}, {}, null, {}, true), /refusal_proof_missing/);
});

test('delivery final message is based on one snapshot', () => {
  const now = '2026-01-01T00:00:00Z';
  const result = deliveryMessage({ scopeConfirmed: true, mappingComplete: true, asks: [] }, 'owner', now);
  assert.equal(result.final.snapshotId, result.snapshot.snapshotId);
  assert.equal(result.final.text.split('\n').length, 4);
});

test('reconciliation reads the event chain without writes', async () => {
  const db = { namespace: 'plugin_test', query: async () => [], execute: () => assert.fail('preview must not write') };
  const binding = { deliveryId: 'd' };
  const report = await previewContinuityReconciliation(db, 'company', binding);
  assert.equal(report.firstSideEffect, null);
});
