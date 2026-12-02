import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeDispatchAttempt, nodeAttemptNumber } from '../../src/core/node-attempt.mjs';

test('node history numbers the pending attempt and both review phases', () => {
  const abandoned = { status: 'abandoned_before_submission' };
  const submitted = { output: {} };
  for (const [status, attempts, number, phase] of [
    ['pending', undefined, 1, 'work'],
    ['pending', [abandoned], 2, 'work'],
    ['awaiting_self_review', [abandoned, submitted], 2, 'work'],
    ['awaiting_supervisor_review', [abandoned, submitted], 2, 'supervisor'],
    ['completed', [abandoned, submitted], 2, null],
    ['waiting_child', [{ childRunId: 'child' }], 1, null],
    ['skipped', [], 0, null],
    ['awaiting_self_review', [], 0, null],
    ['awaiting_supervisor_review', [], 0, null],
  ]) {
    const state = { status, attempts };
    assert.equal(nodeAttemptNumber(state), number, status);
    assert.deepEqual(activeDispatchAttempt(state), phase ? { attempt: number, phase } : null, status);
  }
  assert.equal(activeDispatchAttempt(undefined), null);
});
