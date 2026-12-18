import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonical } from '../core/canonical.mjs';
import { GROOMING_OBSERVATION_KIND, GroomingEvidenceUnavailable, groomingProviderFor } from './grooming-evidence.mjs';

// Signed observations for the delivery, closure and prevention stages of codebase grooming.
// They reuse the operator-configured `grooming-observation` evidence provider (same endpoint,
// secret, company and project binding, freshness limit and nonce discipline as the revalidation
// observations) and add one signed purpose per fact the host cannot read itself. A purpose is
// answered only by that provider: a recording actor, project JSON or an imported receipt never
// supplies it. Every answer must restate the exact subject the host asked about.

export const OBSERVATION_PURPOSES = Object.freeze({
  deliveryMerge: 'delivery-merge',
  closureObservation: 'closure-observation',
  preventionInstall: 'prevention-install',
  preventionCi: 'prevention-ci',
  preventionScan: 'prevention-scan',
});
const purposes = new Set(Object.values(OBSERVATION_PURPOSES));
const maxResponseBytes = 262144;
const clockSkewMs = 60_000;
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new GroomingEvidenceUnavailable(message); };

/**
 * One verified provider answer. `result` is the provider's statement about the subject; the
 * receipt reference names the answer so a ledger record can point at it.
 */
export function verifyPurposeObservation({ request, response, provider, secret, now }) {
  if (!plain(response) || !plain(response.receipt)) fail('The evidence provider returned no receipt');
  const receipt = response.receipt;
  const payload = canonical(receipt);
  if (Buffer.byteLength(payload) > maxResponseBytes) fail('The grooming observation exceeds 256 KiB');
  if (typeof secret !== 'string' || secret.length < 16) fail('The evidence provider secret is unavailable');
  const supplied = String(response.signature ?? '').replace(/^sha256:/, '');
  if (!/^[a-f\d]{64}$/i.test(supplied)) fail('The grooming observation signature is invalid');
  const expected = createHmac('sha256', secret).update(payload).digest();
  if (!timingSafeEqual(expected, Buffer.from(supplied, 'hex'))) fail('The grooming observation signature does not verify');
  if (receipt.providerId !== provider.id || receipt.kind !== GROOMING_OBSERVATION_KIND ||
      receipt.companyId !== request.companyId || receipt.projectId !== request.projectId)
    fail('The grooming observation belongs to another provider, company or project');
  const current = Date.parse(now), issued = Date.parse(receipt.issuedAt), expires = Date.parse(receipt.expiresAt);
  if (![current, issued, expires].every(Number.isFinite) || issued > current + clockSkewMs || expires <= current || expires <= issued)
    fail('The grooming observation is expired or has an invalid time');
  if (current - issued > provider.maxAgeSeconds * 1000) fail('The grooming observation is older than the provider allows');
  const data = receipt.data;
  if (!plain(data) || data.nonce !== request.nonce) fail('The grooming observation does not answer this request');
  if (data.purpose !== request.purpose || String(data.repository ?? '').toLowerCase() !== request.repository ||
      (request.runId !== undefined && data.runId !== request.runId) || canonical(data.subject ?? null) !== canonical(request.subject))
    fail('The grooming observation is bound to another purpose, repository, run or subject');
  if (!plain(data.result)) fail('The grooming observation carries no result');
  return { result: data.result, issuedAt: receipt.issuedAt,
    receipt: { id: receipt.id, providerId: provider.id, purpose: request.purpose, issuedAt: receipt.issuedAt,
      digest: 'sha256:' + createHash('sha256').update(payload).digest('hex') } };
}

/**
 * Ask the project's evidence provider for a signed observation. Throws
 * GroomingEvidenceUnavailable when no provider is configured or nothing verifies; callers hold
 * the stage and never fall back to a claim.
 */
export function createGroomingAttestor({ host, providers, now = () => new Date().toISOString(), nonce = randomUUID }) {
  return {
    async available(companyId, projectId) {
      return Boolean(groomingProviderFor(await providers(companyId), companyId, projectId));
    },
    async observe({ companyId, projectId, repository, runId, purpose, subject }) {
      if (!purposes.has(purpose)) fail('Unknown grooming observation purpose');
      if (!plain(subject)) fail('A grooming observation names its subject');
      const provider = groomingProviderFor(await providers(companyId), companyId, projectId);
      if (!provider) fail('No grooming-observation evidence provider is configured for this project');
      const request = { companyId, projectId, repository: String(repository).toLowerCase(), ...(runId !== undefined && { runId }),
        purpose, subject, nonce: nonce() };
      let response;
      try {
        const reply = await host.http.fetch(provider.endpoint, { method: 'POST', redirect: 'error',
          headers: { 'content-type': 'application/json', 'user-agent': 'polyforge-graph' }, body: JSON.stringify(request) });
        if (!reply.ok || reply.redirected) fail('The evidence provider answered ' + reply.status);
        const text = await reply.text();
        if (Buffer.byteLength(text) > maxResponseBytes) fail('The grooming observation exceeds 256 KiB');
        response = JSON.parse(text);
      } catch (error) {
        if (error instanceof GroomingEvidenceUnavailable) throw error;
        fail('The evidence provider is unreachable');
      }
      let secret;
      try { secret = await host.secrets.resolve(provider.secretRef, { companyId, configPath: 'evidence.providers.' + provider.id + '.secretRef' }); }
      catch { fail('The evidence provider signing key is unavailable'); }
      return verifyPurposeObservation({ request, response, provider, secret, now: now() });
    },
  };
}
