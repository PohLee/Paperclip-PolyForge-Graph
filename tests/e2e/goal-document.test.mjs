import test from 'node:test';
import assert from 'node:assert/strict';
import { pinnedGoalMarkdown } from '../../src/plugin/dispatch.mjs';

test('GOAL.md projection uses only the immutable run goal snapshot', () => {
  const text = pinnedGoalMarkdown({ id: 'run-a', input: { goalContext: { forged: true } },
    goalContext: { capturedAt: '2026-10-29T00:00:00.000Z', revisions: [{
      id: 'revision-a', version: 2, scope: 'agent', subjectId: 'agent-a', goals: [{
        id: 'goal-a', title: 'Improve activation', keyResults: [{ id: 'kr-a', baseline: 3,
          target: 7, unit: '%', source: 'analytics', window: 'weekly' }],
      }],
    }] } });
  assert.match(text, /# GOAL\.md/);
  assert.match(text, /Revision: revision-a \(version 2\)/);
  assert.match(text, /kr-a: target 7 %; baseline 3; source analytics; window weekly/);
  assert.equal(text.includes('forged'), false);
  assert.doesNotMatch(text, /Long-term goal|Quarterly OKR/);
});

test('new GOAL.md identifies the strategic horizon separately from measurement cadence', () => {
  const text = pinnedGoalMarkdown({ id: 'run-b', input: { title: 'Fix COS-14 today' }, goalContext: { revisions: [{
    id: 'current', version: 3, goalSchemaVersion: 2, scope: 'company', subjectId: 'company-a', goals: [
      { id: 'quality', title: 'Sustain reliability', kind: 'long-term', keyResults: [] },
      { id: 'availability', title: 'Improve uptime', kind: 'quarterly-okr', quarter: '2027-Q1', keyResults: [
        { id: 'uptime', target: 99.99, unit: '%', source: 'telemetry', window: 'daily' }] },
    ],
  }] } });
  assert.match(text, /Goal ID: quality\nLong-term goal/);
  assert.match(text, /Goal ID: availability\nQuarterly OKR: 2027-Q1/);
  assert.match(text, /window daily/);
  assert.doesNotMatch(text, /COS-14/);
});
