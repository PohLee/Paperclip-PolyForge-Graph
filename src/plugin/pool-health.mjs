import { infrastructureFailure } from './model-seats.mjs';
import { randomInt } from 'node:crypto';

// IDs, time and observations are supplied by the host for deterministic replay.
export function poolEventFromFailure(poolId, error, at, eventId, jitter = randomInt(0, 250001) / 1000000) {
  if (!eventId) throw new TypeError('Event ID required');
  const cause = infrastructureFailure(error);
  if (cause === 'provider_quota') return { eventId, type: 'pool.exhausted', poolId, at, cause, resetAt: error.resetAt ?? null };
  if (cause !== 'http_429') return null;
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > .25) throw new TypeError('Invalid jitter');
  return { eventId, type: 'pool.rate_limited', poolId, at, cause, jitter, ...(error.retryAt && { retryAt: error.retryAt }) };
}
export function poolEventFromBalance(poolId, observation, at, eventId) {
  if (!eventId) throw new TypeError('Event ID required');
  const valid = Number.isFinite(observation?.value) && observation.value >= 0 && Number.isFinite(observation.total) && observation.total > 0 && observation.value <= observation.total && typeof observation.unit === 'string' && observation.unit.length > 0 && typeof observation.source === 'string' && observation.source.length > 0 && Number.isFinite(observation.ttlMs) && observation.ttlMs > 0;
  if (!valid) return null;
  return { eventId, type: 'pool.balance_observed', poolId, at, source: observation.source, unit: observation.unit, value: observation.value, total: observation.total, observedAt: observation.observedAt ?? at, ttlMs: observation.ttlMs, resetAt: observation.resetAt ?? null };
}
