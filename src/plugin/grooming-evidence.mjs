import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonical } from '../core/canonical.mjs';

// Trusted external evidence for codebase grooming (Stacks docs/codebase-grooming.md,
// "Approval revalidation"). An operator configures an evidence provider of kind
// `grooming-observation` with an HTTPS endpoint and a Paperclip secret. For every
// revalidation, downstream admission and merge check the host asks that endpoint for a
// fresh observation and accepts it only when the HMAC signature, the request nonce and
// every binding match. Agent input, project JSON and imported receipts cannot supply it.

export const GROOMING_OBSERVATION_KIND = 'grooming-observation';
export const groomingEvidenceKinds = Object.freeze([GROOMING_OBSERVATION_KIND]);
const purposes = new Set(['revalidate-approval', 'downstream-admission', 'merge']);
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// Facts the host observes itself. A provider value for any of them is discarded.
const hostOwnedFacts = ['decisions', 'baselineSha', 'currentSha', 'currentShaObserved'];
const maxResponseBytes = 65536;
const clockSkewMs = 60_000;

export class GroomingEvidenceUnavailable extends Error {
  constructor(message) { super(message); this.code = 'grooming-evidence-unavailable'; }
}

const fail = message => { throw new GroomingEvidenceUnavailable(message); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);

/** Configuration errors for a grooming provider entry. Empty when the entry is usable. */
export function groomingProviderErrors(provider) {
  const errors = [];
  if (!provider?.kinds?.includes(GROOMING_OBSERVATION_KIND)) return errors;
  let url;
  try { url = new URL(provider.endpoint); } catch { url = null; }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash)
    errors.push('A grooming-observation provider needs an https endpoint without credentials or fragment');
  if (!Number.isInteger(provider.maxAgeSeconds) || provider.maxAgeSeconds < 1 || provider.maxAgeSeconds > 86400)
    errors.push('A grooming-observation provider needs maxAgeSeconds between 1 and 86400');
  return errors;
}

/** The enabled provider that may observe this project, or null. */
export function groomingProviderFor(providers, companyId, projectId) {
  return [...(providers ?? [])].sort((a, b) => String(a.id).localeCompare(String(b.id))).find(item => item?.enabled !== false &&
    item.companyId === companyId && item.kinds?.includes(GROOMING_OBSERVATION_KIND) &&
    (!item.projectIds?.length || item.projectIds.includes(projectId)) && !groomingProviderErrors(item).length && item.secretRef) ?? null;
}

/**
 * Authenticate one provider response against the exact request the host sent.
 * Returns the observation in the shape createAdlcHostApi expects.
 */
export function verifyGroomingObservation({ request, response, provider, secret, now }) {
  if (!plain(response) || !plain(response.receipt)) fail('The evidence provider returned no receipt');
  const receipt = response.receipt;
  const payload = canonical(receipt);
  if (Buffer.byteLength(payload) > maxResponseBytes) fail('The grooming observation exceeds 64 KiB');
  if (typeof secret !== 'string' || secret.length < 16) fail('The evidence provider secret is unavailable');
  const supplied = String(response.signature ?? '').replace(/^sha256:/, '');
  if (!/^[a-f\d]{64}$/i.test(supplied)) fail('The grooming observation signature is invalid');
  const expected = createHmac('sha256', secret).update(payload).digest();
  if (!timingSafeEqual(expected, Buffer.from(supplied, 'hex'))) fail('The grooming observation signature does not verify');
  if (receipt.providerId !== provider.id || receipt.kind !== GROOMING_OBSERVATION_KIND ||
      receipt.companyId !== request.companyId || receipt.projectId !== request.projectId) fail('The grooming observation belongs to another provider, company or project');
  const current = Date.parse(now), issued = Date.parse(receipt.issuedAt), expires = Date.parse(receipt.expiresAt);
  if (![current, issued, expires].every(Number.isFinite) || issued > current + clockSkewMs || expires <= current || expires <= issued)
    fail('The grooming observation is expired or has an invalid time');
  if (current - issued > provider.maxAgeSeconds * 1000) fail('The grooming observation is older than the provider allows');
  const data = receipt.data;
  if (!plain(data) || data.nonce !== request.nonce) fail('The grooming observation does not answer this request');
  if (String(data.repository ?? '').toLowerCase() !== request.repository || data.runId !== request.runId ||
      data.batchId !== request.batchId || data.purpose !== request.purpose || data.currentSha !== request.currentSha)
    fail('The grooming observation is bound to another run, batch, purpose or head');
  if (request.pr && canonical(data.pr ?? null) !== canonical(request.pr)) fail('The grooming observation is bound to another pull request head');
  if (!Array.isArray(receipt.subjectRefs) || !receipt.subjectRefs.some(ref => ref?.version === request.currentSha))
    fail('The grooming observation does not name the observed head');
  if (!plain(data.facts) || !plain(data.facts.externalEvidence)) fail('The grooming observation has no external evidence');
  const evidence = data.facts.externalEvidence;
  const observed = Date.parse(evidence.observedAt);
  if (!Number.isFinite(observed) || observed > issued || typeof evidence.complete !== 'boolean')
    fail('External evidence needs a completeness flag and an observation time no later than the receipt');
  const facts = Object.fromEntries(Object.entries(data.facts).filter(([key]) => !hostOwnedFacts.includes(key)));
  return { projectId: request.projectId, repository: request.repository, runId: request.runId, batchId: request.batchId,
    currentSha: request.currentSha, facts, ...(plain(data.group) && { group: data.group }),
    receipt: { id: receipt.id, providerId: provider.id, digest: 'sha256:' + createHash('sha256').update(payload).digest('hex'), issuedAt: receipt.issuedAt } };
}

/**
 * Observer bound to the host's configured providers. `observeBatch` returns a verified
 * observation or throws GroomingEvidenceUnavailable; callers hold the batch on failure.
 */
export function createGroomingObserver({ host, providers, now = () => new Date().toISOString(), nonce = randomUUID }) {
  async function providerFor(companyId, projectId) {
    return groomingProviderFor(await providers(companyId), companyId, projectId);
  }
  return {
    async available(companyId, projectId) {
      const list = await providers(companyId);
      return projectId ? Boolean(groomingProviderFor(list, companyId, projectId))
        : (list ?? []).some(item => item?.enabled !== false && item.companyId === companyId &&
          item.kinds?.includes(GROOMING_OBSERVATION_KIND) && !groomingProviderErrors(item).length && item.secretRef);
    },
    async observeBatch(input) {
      const { companyId, projectId, repository, runId, batchId, purpose, baselineSha, currentSha, handoff, pr } = input;
      if (!purposes.has(purpose)) fail('Unknown grooming observation purpose');
      if (!sha.test(currentSha ?? '')) fail('The current head is unobserved');
      const provider = await providerFor(companyId, projectId);
      if (!provider) fail('No grooming-observation evidence provider is configured for this project');
      const request = { companyId, projectId, repository, runId, batchId, purpose, baselineSha: baselineSha ?? null, currentSha,
        ...(pr && { pr: { repository: pr.repository, pullNumber: pr.pullNumber, headSha: pr.headSha } }),
        ...(handoff && { handoff: { id: handoff.id, revision: handoff.revision } }), nonce: nonce() };
      let response;
      try {
        const reply = await host.http.fetch(provider.endpoint, { method: 'POST', redirect: 'error',
          headers: { 'content-type': 'application/json', 'user-agent': 'polyforge-graph' }, body: JSON.stringify(request) });
        if (!reply.ok || reply.redirected) fail('The evidence provider answered ' + reply.status);
        const text = await reply.text();
        if (text.length > maxResponseBytes * 2) fail('The grooming observation exceeds 64 KiB');
        response = JSON.parse(text);
      } catch (error) {
        if (error instanceof GroomingEvidenceUnavailable) throw error;
        fail('The evidence provider is unreachable');
      }
      const secret = await host.secrets.resolve(provider.secretRef, { companyId, configPath: 'evidence.providers.' + provider.id + '.secretRef' });
      return verifyGroomingObservation({ request, response, provider, secret, now: now() });
    },
  };
}
