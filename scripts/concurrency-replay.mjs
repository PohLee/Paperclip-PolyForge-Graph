import { schedulingKernel } from '../src/plugin/trusted-pack-adapters.mjs';

// Pick the first ready jobs in plan order. Reserving each selection also prevents conflicts within a batch.
export function selectReady(pending, running, done, slots, now) {
  const occupied = [...running], selected = [];
  for (const job of pending) {
    if (occupied.length >= slots) break;
    if (job.ready > now || !job.deps.every(id => done.has(id))) continue;
    if (occupied.some(other => job.locks.some(lock => other.locks.includes(lock)) ||
      schedulingKernel.writesOverlap(job.files, other.files))) continue;
    selected.push(job);
    occupied.push(job);
  }
  return selected;
}

// Replay observed work on a virtual clock. This module has no dispatch or write capability.
export function replayConcurrency(plan, events, maxSlots, available) {
  if (!Number.isInteger(maxSlots) || maxSlots < 2 || maxSlots > 32)
    throw new Error('Choose a replay ceiling of 2 through 32 slots');
  const missing = [], jobs = [];
  const phases = ['ready', 'dispatch', 'review', 'merge'];
  const strings = value => Array.isArray(value) && value.every(s => typeof s === 'string' && s.trim());
  for (const ticket of plan.tickets) {
    const observed = events.filter(event => event.ticketId === ticket.id);
    const times = {};
    const reasons = [];
    for (const phase of phases) {
      const rows = observed.filter(event => event.kind === phase);
      const time = rows.length === 1 ? Date.parse(rows[0].observedAt) : NaN;
      if (!Number.isFinite(time)) reasons.push('require one dated ' + phase);
      times[phase] = time;
      if (phase === 'review' && rows.length === 1 && rows[0].actor !== ticket.experimentReviewer)
        reasons.push('review actor differs from plan');
    }
    if (times.ready > times.dispatch || times.dispatch > times.review || times.review > times.merge || times.merge <= times.dispatch)
      reasons.push('invalid observation order');
    if (observed.some(event => ['blocked', 'unblocked'].includes(event.kind))) reasons.push('external hold requires separate timing');
    if (!ticket.assignee?.trim() || !ticket.experimentReviewer?.trim() || ticket.assignee === ticket.experimentReviewer)
      reasons.push('require distinct developer and independent reviewer');
    if (!strings(ticket.experimentLocks) || !strings(ticket.likelyFiles) ||
        ticket.likelyFiles.some(p => /[\\:*?\[\]]/.test(p) || p.split('/').some(part => !part || part === '.' || part === '..')))
      reasons.push('declare shared resource locks and literal repository paths');
    if (ticket.capacityCriteria?.length && !ticket.experimentLocks?.length) reasons.push('capacity work requires an exclusive resource');
    if (!strings(ticket.requires) || !Array.isArray(ticket.blockedPrerequisites) || ticket.blockedPrerequisites.length ||
        ticket.requires?.some(id => !available.has(id))) reasons.push('unverified readiness');
    if (reasons.length) { missing.push({ ticket: ticket.id, reasons }); continue; }
    jobs.push({ id: ticket.id, ...times, duration: times.merge - times.dispatch, deps: ticket.blockedBy,
      locks: ['actor/' + ticket.assignee, 'actor/' + ticket.experimentReviewer, ...ticket.experimentLocks.map(key => 'resource/' + key)],
      files: ticket.likelyFiles.map(path => path.normalize('NFC').toLowerCase()) });
  }
  if (!missing.length) {
    const byId = new Map(jobs.map(job => [job.id, job]));
    for (const job of jobs) if (job.deps.some(id => !byId.has(id) || byId.get(id).merge > job.dispatch))
      missing.push({ ticket: job.id, reasons: ['historical dispatch preceded dependency merge'] });
  }
  const thresholdPercent = 5;
  if (missing.length) return { status: 'insufficient-evidence', thresholdPercent, missing };
  const start = Math.min(...jobs.map(j => j.ready));
  const observedMs = Math.max(...jobs.map(j => j.merge)) - start;
  function simulate(slots) {
    let now = start;
    const pending = new Set(jobs), done = new Set(), active = [], assignments = [];
    while (pending.size || active.length) {
      for (let i = active.length - 1; i >= 0; i--) if (active[i].end === now) {
        done.add(active[i].job.id);
        active.splice(i, 1);
      }
      for (const job of selectReady(pending, active.map(row => row.job), done, slots, now)) {
        pending.delete(job);
        active.push({ job, end: now + job.duration });
        assignments.push({ ticket: job.id, startMs: now - start, endMs: now + job.duration - start });
      }
      if (!pending.size && !active.length) break;
      now = Math.min(...active.map(row => row.end), ...Array.from(pending, j => j.ready).filter(time => time > now));
      if (!Number.isFinite(now)) throw new Error('Unresolvable replay dependencies');
    }
    return { slots, makespanMs: now - start, assignments };
  }
  const trials = Array.from({ length: maxSlots }, (_, i) => simulate(i + 1));
  const best = trials.reduce((a, b) => a.makespanMs <= b.makespanMs ? a : b);
  const gain = (base, after) => 100 * (base - after) / base;
  const againstObservedPercent = gain(observedMs, best.makespanMs);
  const againstOneSlotPercent = gain(trials[0].makespanMs, best.makespanMs);
  return { status: 'replayed', thresholdPercent, observedMs, trials, bestSlots: best.slots,
    againstOneSlotPercent, againstObservedPercent, decision: Math.min(againstObservedPercent, againstOneSlotPercent) >= thresholdPercent
      ? 'eligible-for-isolated-pilot' : 'stop' };
}
