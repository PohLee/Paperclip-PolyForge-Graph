import test from 'node:test';
import assert from 'node:assert/strict';
import { replayConcurrency } from '../../scripts/concurrency-replay.mjs';

const tickets = ['A','B','C','D'].map(id => ({ id, assignee: 'dev-' + id, experimentReviewer: 'reviewer-' + id,
  experimentLocks: ['B','C'].includes(id) ? ['perf-host'] : [], likelyFiles: ['src/' + id], requires: [],
  blockedPrerequisites: [], blockedBy: id === 'D' ? ['A'] : [] }));
const events = tickets.flatMap(({ id, experimentReviewer }, n) => Object.entries({
  ready: id === 'D' ? 10 : 0, dispatch: n * 10, review: n * 10 + 6, merge: n * 10 + 10,
}).map(([kind, t]) => ({ ticketId: id, kind, actor: kind === 'review' ? experimentReviewer : 'coordinator',
  observedAt: new Date(t * 1000).toISOString() })));
const replay = (plan = tickets, observations = events) => replayConcurrency({tickets: plan}, observations, 4, new Set());

test('refills freed slots under a cap, DAG, independent actors and exclusive resources', () => {
  const result = replay();
  assert.deepEqual(result.trials.map(t => t.makespanMs), [40000,20000,20000,20000]);
  assert.equal(result.observedMs, 40000);
  assert.equal(result.bestSlots, 2);
  assert.equal(result.decision, 'eligible-for-isolated-pilot');
  assert.deepEqual(result.trials[1].assignments.map(t => [t.ticket,t.startMs]), [['A',0],['B',0],['C',10000],['D',10000]]);
  for (const conflict of [
    ticket => ({ ...ticket, experimentReviewer: 'common' }),
    ticket => ({ ...ticket, likelyFiles: ticket.id === 'B' ? ['Src'] : ['src/main'] }),
  ]) {
    const plan = tickets.map(conflict);
    const result = replay(plan, events.map(e => e.kind === 'review' ? { ...e, actor: plan.find(t => t.id === e.ticketId).experimentReviewer } : e));
    assert.equal(result.bestSlots, 1);
    assert.equal(result.decision, 'stop');
  }
});

test('incomplete measurements, unresolved readiness, external waits or self-review prevent a speed estimate', () => {
  const hold = { ticketId: 'A', kind: 'blocked', observedAt: null };
  for (const result of [
    replay(tickets, events.filter(row => row.kind !== 'dispatch')),
    replay(tickets, [...events, hold]),
    replay(tickets.map(t => ({...t, requires:['tenant']}))),
    replay(tickets.map(t => ({...t, experimentReviewer: t.assignee}))),
    replay(tickets.map(t => ({...t, capacityCriteria: ['p99'], experimentLocks: []}))),
    replay(tickets, events.map(e => e.kind === 'ready' ? {...e, observedAt: null} : e)),
  ]) {
    assert.equal(result.status, 'insufficient-evidence');
    assert.equal(result.againstObservedPercent, undefined);
  }
});
