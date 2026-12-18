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
  const { receipt, payload, data } = verifiedEnvelope({ request, response, provider, secret, now });
  if (String(data.repository ?? '').toLowerCase() !== request.repository || data.runId !== request.runId ||
      data.batchId !== request.batchId || data.purpose !== request.purpose || data.currentSha !== request.currentSha)
    fail('The grooming observation is bound to another run, batch, purpose or head');
  if (request.pr && canonical(data.pr ?? null) !== canonical(request.pr)) fail('The grooming observation is bound to another pull request head');
  if (!Array.isArray(receipt.subjectRefs) || !receipt.subjectRefs.some(ref => ref?.version === request.currentSha))
    fail('The grooming observation does not name the observed head');
  if (!plain(data.facts) || !plain(data.facts.externalEvidence)) fail('The grooming observation has no external evidence');
  const evidence = data.facts.externalEvidence;
  const observed = Date.parse(evidence.observedAt);
  if (!Number.isFinite(observed) || observed > Date.parse(receipt.issuedAt) || typeof evidence.complete !== 'boolean')
    fail('External evidence needs a completeness flag and an observation time no later than the receipt');
  const facts = Object.fromEntries(Object.entries(data.facts).filter(([key]) => !hostOwnedFacts.includes(key)));
  return { projectId: request.projectId, repository: request.repository, runId: request.runId, batchId: request.batchId,
    currentSha: request.currentSha, facts, ...(plain(data.group) && { group: data.group }), receipt: receiptRef(receipt, provider, payload) };
}

// Paths the provider names must be canonical repository paths, so no alias reaches a protected input.
const canonicalPath = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.startsWith('/') &&
  !/[\\\u0000-\u001f\u007f]/u.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..');
const changeStatuses = new Set(['added', 'modified', 'deleted', 'renamed']);
const providerSyncFlags = ['repair', 'exception', 'release', 'contractOrPolicyChange', 'scopeChange', 'riskIncrease'];

/**
 * Authenticate the protected inputs of every sync between the granted head and the current
 * head. The request names the host-recorded chain; the answer must restate it step by step and
 * give, for each step, both protected inventories, the completeness of discovery and every
 * changed path. Graph, not the provider, decides whether a step was a clean merge of main and
 * whether it overlaps the pull request.
 */
export function verifySyncObservation({ request, response, provider, secret, now }) {
  const { receipt, payload, data } = verifiedEnvelope({ request, response, provider, secret, now });
  if (Date.parse(receipt.issuedAt) > new Date(now).getTime()) fail('The protected-input observation is dated in the future');
  if (String(data.repository ?? '').toLowerCase() !== request.repository || data.runId !== request.runId ||
      data.purpose !== request.purpose || canonical(data.grant ?? null) !== canonical(request.grant) || canonical(data.pr ?? null) !== canonical(request.pr))
    fail('The protected-input observation is bound to another run, grant or pull request head');
  if (!Array.isArray(receipt.subjectRefs) || !receipt.subjectRefs.some(ref => ref?.version === request.pr.headSha))
    fail('The protected-input observation does not name the current head');
  if (!Array.isArray(data.syncs) || data.syncs.length !== request.syncs.length)
    fail('The protected-input observation does not cover every recorded sync');
  const syncs = data.syncs.map((row, index) => {
    const step = request.syncs[index];
    if (!plain(row) || Object.entries(step).some(([field, value]) => row[field] !== value))
      fail('The protected-input observation differs from the recorded sync chain at step ' + (index + 1));
    if (typeof row.discoveryComplete !== 'boolean') fail('Each observed sync states whether protected-input discovery is complete');
    const inventory = list => Array.isArray(list) && list.every(item => canonicalPath(typeof item === 'string' ? item : item?.path))
      ? list.map(item => typeof item === 'string' ? item : item.path) : fail('Each observed sync lists both protected inventories as repository paths');
    if (!Array.isArray(row.changes)) fail('Each observed sync lists its changed paths');
    const changes = row.changes.map(change => {
      if (!plain(change) || !changeStatuses.has(change.status)) fail('Each observed change is added, modified, deleted or renamed');
      if (change.status === 'renamed') {
        if (!canonicalPath(change.from) || !canonicalPath(change.to)) fail('A renamed path names both sides as repository paths');
        return { status: 'renamed', from: change.from, to: change.to };
      }
      if (!canonicalPath(change.path)) fail('An observed change names a repository path');
      return { status: change.status, path: change.path };
    });
    if (providerSyncFlags.some(flag => row[flag] !== undefined && typeof row[flag] !== 'boolean')) fail('Sync flags must be boolean');
    const flags = Object.fromEntries(providerSyncFlags.filter(flag => row[flag] === true).map(flag => [flag, true]));
    return { syncId: step.syncId, headBefore: step.headBefore, headAfter: step.headAfter, discoveryComplete: row.discoveryComplete,
      protectedBefore: inventory(row.protectedBefore), protectedAfter: inventory(row.protectedAfter), changes, ...flags };
  });
  return { syncs, receipt: receiptRef(receipt, provider, payload) };
}

const standalonePurposes = new Set(['standalone-inventory', 'standalone-change']);

/**
 * Authenticate a provider answer about the standalone maintenance path (docs/grooming-standalone.md).
 * `standalone-inventory` answers with the contract inventory of one commit; `standalone-change` with what
 * the provider observed about one pull request head. Graph reads the actual diff and baseline itself and
 * compares, so the provider cannot widen or narrow either.
 */
export function verifyStandaloneObservation({ request, response, provider, secret, now }) {
  const { receipt, payload, data } = verifiedEnvelope({ request, response, provider, secret, now });
  if (String(data.repository ?? '').toLowerCase() !== request.repository || data.runId !== request.runId || data.purpose !== request.purpose)
    fail('The standalone observation is bound to another run, repository or purpose');
  const issued = Date.parse(receipt.issuedAt);
  const named = version => Array.isArray(receipt.subjectRefs) && receipt.subjectRefs.some(ref => ref?.version === version);
  const observedBefore = (value, what) => { const at = Date.parse(value); if (!Number.isFinite(at) || at > issued) fail(what + ' needs an observation time no later than the receipt'); };
  if (request.purpose === 'standalone-inventory') {
    const inventory = data.inventory;
    if (data.commitSha !== request.commitSha || !named(request.commitSha)) fail('The standalone observation does not name the observed commit');
    if (!plain(inventory) || inventory.kind !== 'contract-inventory' || inventory.version !== 1 || inventory.projectId !== request.projectId ||
        String(inventory.repository ?? '').toLowerCase() !== request.repository || inventory.commitSha !== request.commitSha || typeof inventory.complete !== 'boolean')
      fail('The contract inventory is bound to another project, repository or commit');
    observedBefore(inventory.observedAt, 'The contract inventory');
    return { inventory: { ...inventory, repository: request.repository }, receipt: receiptRef(receipt, provider, payload) };
  }
  if (canonical(data.pr ?? null) !== canonical(request.pr) || data.baselineSha !== request.baselineSha || !named(request.pr.headSha))
    fail('The standalone observation is bound to another pull request head or baseline');
  const change = data.change;
  if (!plain(change)) fail('The standalone observation has no change record');
  observedBefore(change.observedAt, 'The change observation');
  return { change, receipt: receiptRef(receipt, provider, payload) };
}

const receiptRef = (receipt, provider, payload) =>
  ({ id: receipt.id, providerId: provider.id, digest: 'sha256:' + createHash('sha256').update(payload).digest('hex'), issuedAt: receipt.issuedAt });

/** Signature, provider, company, project, time window and nonce of one provider answer. */
function verifiedEnvelope({ request, response, provider, secret, now }) {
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
  return { receipt, payload, data };
}

/**
 * Observer bound to the host's configured providers. `observeBatch` returns a verified
 * observation or throws GroomingEvidenceUnavailable; callers hold the batch on failure.
 */
export function createGroomingObserver({ host, providers, now = () => new Date().toISOString(), nonce = randomUUID }) {
  async function providerFor(companyId, projectId) {
    return groomingProviderFor(await providers(companyId), companyId, projectId);
  }
  async function ask(provider, request) {
    let response;
    try {
      const reply = await host.http.fetch(provider.endpoint, { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', 'user-agent': 'polyforge-graph' }, body: JSON.stringify(request) });
      if (!reply.ok || reply.redirected) fail('The evidence provider answered ' + reply.status);
      const text = await reply.text();
      if (Buffer.byteLength(text) > maxResponseBytes) fail('The grooming observation exceeds 64 KiB');
      response = JSON.parse(text);
    } catch (error) {
      if (error instanceof GroomingEvidenceUnavailable) throw error;
      fail('The evidence provider is unreachable');
    }
    let secret;
    try { secret = await host.secrets.resolve(provider.secretRef, { companyId: request.companyId, configPath: 'evidence.providers.' + provider.id + '.secretRef' }); }
    catch { fail('The evidence provider signing key is unavailable'); }
    return { response, secret };
  }
  return {
    /**
     * Protected inputs of a recorded sync chain, for the delegated merge path only. Throws
     * GroomingEvidenceUnavailable when nothing verifies; the caller then needs exact approval.
     */
    async observeSyncs({ companyId, projectId, repository, runId, grant, pr, syncs }) {
      if (!plain(grant) || typeof grant.id !== 'string' || !sha.test(grant.approvedHeadSha ?? '')) fail('The sync grant is not bound to an approved head');
      if (!plain(pr) || !sha.test(pr.headSha ?? '') || !Array.isArray(syncs) || !syncs.length) fail('No recorded sync connects the approved head to this head');
      const provider = await providerFor(companyId, projectId);
      if (!provider) fail('No grooming-observation evidence provider is configured for this project');
      const request = { companyId, projectId, repository, runId, purpose: 'protected-inputs',
        pr: { repository: pr.repository, pullNumber: pr.pullNumber, headSha: pr.headSha },
        grant: { id: grant.id, approvedHeadSha: grant.approvedHeadSha },
        syncs: syncs.map(step => ({ syncId: step.syncId, headBefore: step.headBefore, headAfter: step.headAfter, baseBefore: step.baseBefore, baseAfter: step.baseAfter })),
        nonce: nonce() };
      const { response, secret } = await ask(provider, request);
      return verifySyncObservation({ request, response, provider, secret, now: now() });
    },
    /**
     * A signed provider answer for the standalone path: `standalone-inventory` (commitSha) or
     * `standalone-change` (pr, baselineSha). Throws GroomingEvidenceUnavailable when nothing verifies.
     */
    async observeStandalone({ companyId, projectId, repository, runId = null, purpose, commitSha, pr, baselineSha }) {
      if (!standalonePurposes.has(purpose)) fail('Unknown standalone observation purpose');
      if (purpose === 'standalone-inventory' && !sha.test(commitSha ?? '')) fail('The commit to observe is unknown');
      if (purpose === 'standalone-change' && (!plain(pr) || !sha.test(pr.headSha ?? '') || !Number.isSafeInteger(pr.pullNumber) || !sha.test(baselineSha ?? '')))
        fail('The change to observe needs a pull request head and the admitted baseline');
      const provider = await providerFor(companyId, projectId);
      if (!provider) fail('No grooming-observation evidence provider is configured for this project');
      const request = { companyId, projectId, repository, runId, purpose,
        ...(purpose === 'standalone-inventory' ? { commitSha } : { pr: { repository: pr.repository, pullNumber: pr.pullNumber, headSha: pr.headSha }, baselineSha }), nonce: nonce() };
      const { response, secret } = await ask(provider, request);
      return verifyStandaloneObservation({ request, response, provider, secret, now: now() });
    },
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
      const { response, secret } = await ask(provider, request);
      return verifyGroomingObservation({ request, response, provider, secret, now: now() });
    },
  };
}
