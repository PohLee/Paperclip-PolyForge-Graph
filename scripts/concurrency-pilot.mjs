// A closed workload for measuring real slot refill. No project inputs, agent calls or filesystem writes.
import { pbkdf2 } from 'node:crypto';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { selectReady } from './concurrency-replay.mjs';

const derive = promisify(pbkdf2);
const expected = {
  A: '0908db5caab01e31a228f635ac5603c55ba07c00197f2564',
  B: '3affcf853d854d8f54de2b6543e8c0fb0389c05616c9b9a1',
  C: '68f4a5ed3d23ae455e3997447f21390c2e5fd29a8e7627b1',
  D: '657edede58e9cfb025b79bab846b2f87c06af4b4635836ee',
};
const jobs = Object.keys(expected).map(id => ({ id, ready: 0, deps: id === 'D' ? ['A'] : [],
  locks: ['B','C'].includes(id) ? ['shared-runner'] : [], files: [] }));

async function trial(slots) {
  const pending = new Set(jobs), active = new Map(), done = new Set();
  let peak = 0;
  const start = performance.now();
  while (pending.size || active.size) {
    for (const job of selectReady(pending, active.keys(), done, slots, 0)) {
      pending.delete(job);
      active.set(job, derive(job.id, 'polyforge-concurrency-fixture', 120000, 24, 'sha256').then(bytes => {
        if (bytes.toString('hex') !== expected[job.id]) throw new Error('Fixture result differs: ' + job.id);
        return job;
      }));
    }
    peak = Math.max(peak, active.size);
    if (!active.size) throw new Error('Fixture dependency deadlock');
    const finished = await Promise.race(active.values());
    active.delete(finished);
    done.add(finished.id);
  }
  return { slots, elapsedMs: performance.now() - start, peak, verified: done.size };
}

if (import.meta.main) {
  const trials = [];
  // Warm both configurations and balance execution order across six paired rounds.
  await trial(1); await trial(2);
  for (let i = 0; i < 6; i++) for (const slots of i % 2 ? [2,1] : [1,2]) trials.push(await trial(slots));
  const median = slots => {
    const sorted = trials.filter(t => t.slots === slots).map(t => t.elapsedMs).sort((a,b) => a - b);
    return (sorted[2] + sorted[3]) / 2;
  };
  const serialMs = median(1), refillMs = median(2), gainPercent = 100 * (serialMs - refillMs) / serialMs;
  console.log(JSON.stringify({ fixture: 'four-fixed-digests', trials, serialMs, refillMs, gainPercent,
    thresholdPercent: 5, result: gainPercent >= 5 ? 'fixture-threshold-met' : 'stop' }, null, 2));
}
