import test from 'node:test';
import assert from 'node:assert/strict';
import { schedulingView } from '../../src/plugin/ui-scheduling.mjs';

test('scheduler projection preserves source, wait cause, release and capacity preview', () => {
  const snapshot = { bindingLimit: { key: 'maxReviewers', value: 1, source: 'project', scope: 'project:p' },
    waits: [{ requestId: 'r', state: 'quota-wait', cause: 'cooldown', owner: 'scheduler', release: { kind: 'event', event: 'capacity.changed' } }],
    preview: { active: 2, queued: 3, draining: true }, nextAction: { code: 'wait-quota', owner: 'scheduler', reason: 'cooldown' } };
  const view = schedulingView({ snapshot });
  assert.deepEqual(view.bindingLimit, snapshot.bindingLimit);
  assert.deepEqual(view.waits[0], { id: 'r', state: 'quota-wait', cause: 'cooldown', owner: 'scheduler', release: snapshot.waits[0].release });
  assert.deepEqual(view.preview, snapshot.preview);
  assert.deepEqual(view.nextAction, snapshot.nextAction);
  assert.equal(schedulingView(null), null);
});
