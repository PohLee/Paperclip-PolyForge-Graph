import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGroomingObserver, groomingProviderErrors, groomingProviderFor, GroomingEvidenceUnavailable } from '../../src/plugin/grooming-evidence.mjs';
import { HEAD, MAIN, BASE, companyId, projectId, repository, hostDouble, evidenceProviderDouble, providerConfig } from '../helpers/grooming-harness.mjs';

// The grooming observer pulls signed observations from an operator-configured provider. The
// provider is an isolated double; nothing here reaches the network.

const ask = (overrides = {}) => ({ companyId, projectId, repository, runId: 'run-1', batchId: 'B-1', purpose: 'merge',
  baselineSha: BASE, currentSha: MAIN, pr: { repository, pullNumber: 7, headSha: HEAD }, handoff: { id: 'h-1', revision: '1' }, ...overrides });

function observer({ providers = [providerConfig()], mutate } = {}) {
  const provider = evidenceProviderDouble();
  const host = hostDouble({ provider });
  const fetches = [];
  const fetch = host.http.fetch;
  host.http.fetch = async (url, init) => {
    fetches.push(init);
    const reply = await fetch(url, init);
    if (!mutate) return reply;
    const body = await reply.json();
    mutate(body);
    return Response.json(body);
  };
  return { provider, host, fetches, observer: createGroomingObserver({ host, providers: async () => providers }) };
}

test('grooming providers need an https endpoint and a bounded receipt age', () => {
  assert.deepEqual(groomingProviderErrors(providerConfig()), []);
  assert.deepEqual(groomingProviderErrors({ kinds: ['release'] }), [], 'other evidence kinds keep their own rules');
  for (const endpoint of ['http://evidence.example.test/g', 'https://user:pw@evidence.example.test/g', 'https://evidence.example.test/g#x', 'not a url'])
    assert.equal(groomingProviderErrors(providerConfig({ endpoint })).length, 1, endpoint);
  assert.equal(groomingProviderErrors(providerConfig({ maxAgeSeconds: 0 })).length, 1);
  assert.equal(groomingProviderErrors(providerConfig({ maxAgeSeconds: 86401 })).length, 1);
  assert.equal(groomingProviderFor([providerConfig({ enabled: false })], companyId, projectId), null);
  assert.equal(groomingProviderFor([providerConfig({ projectIds: ['project-other'] })], companyId, projectId), null);
  assert.equal(groomingProviderFor([providerConfig({ companyId: 'company-2' })], companyId, projectId), null);
  assert.equal(groomingProviderFor([providerConfig()], companyId, projectId).id, 'flags-and-prs');
});

test('a signed answer to the exact request is accepted and host-owned facts are dropped', async () => {
  const { observer: o, provider, fetches } = observer();
  provider.extraFacts = { baselineSha: 'f'.repeat(40), currentSha: 'f'.repeat(40), decisions: [{ forged: true }] };
  const observed = await o.observeBatch(ask());
  assert.equal(observed.currentSha, MAIN);
  assert.equal(observed.facts.externalEvidence.complete, true);
  for (const key of ['baselineSha', 'currentSha', 'decisions']) assert.equal(Object.hasOwn(observed.facts, key), false, key);
  assert.match(observed.receipt.digest, /^sha256:[a-f\d]{64}$/);
  assert.equal(fetches[0].redirect, 'error', 'the observer never follows a redirect');
  assert.equal(provider.calls[0].request.handoff.id, 'h-1');
  assert.equal(typeof provider.calls[0].request.nonce, 'string');
});

test('every mismatch, forgery or outage is refused as unavailable evidence', async () => {
  const refuse = async (setup, pattern, request = ask()) => {
    const ctx = observer(setup.options);
    setup.before?.(ctx.provider);
    await assert.rejects(ctx.observer.observeBatch(request), error => error instanceof GroomingEvidenceUnavailable && pattern.test(error.message));
  };
  await refuse({ options: { providers: [] } }, /No grooming-observation evidence provider/);
  await refuse({ before: p => { p.tamper = 'attacker-chosen-secret-value-0000'; } }, /signature does not verify/);
  await refuse({ before: p => { p.unavailable = true; } }, /answered 503/);
  await refuse({ before: p => { p.wrongRun = true; } }, /another run, batch, purpose or head/);
  await refuse({ before: p => { p.now = () => new Date(Date.now() - 3_600_000).toISOString(); } }, /expired|older than the provider allows/);
  await refuse({ options: { mutate: body => { body.receipt.data.nonce = 'replayed'; } } }, /signature does not verify|does not answer this request/);
  await refuse({ before: p => { const facts = p.facts; p.facts = r => { const f = facts(r); f.externalEvidence.observedAt = new Date(Date.now() + 120_000).toISOString(); return f; }; } },
    /observation time no later than the receipt/);
  await refuse({ before: p => { const facts = p.facts; p.facts = r => { const f = facts(r); delete f.externalEvidence.complete; return f; }; } }, /completeness flag/);
  await refuse({}, /unknown grooming observation purpose/i, ask({ purpose: 'anything' }));
  await refuse({}, /current head is unobserved/, ask({ currentSha: null }));
  // A provider that answers for another pull request head is refused.
  const ctx = observer();
  const handle = ctx.provider.handle;
  ctx.provider.handle = (url, init) => { const body = JSON.parse(init.body); body.pr.headSha = 'e'.repeat(40); return handle(url, { ...init, body: JSON.stringify(body) }); };
  await assert.rejects(ctx.observer.observeBatch(ask()), /does not answer this request|another pull request head/);
  // A secret Paperclip cannot resolve leaves the evidence unavailable.
  const missing = observer({ providers: [providerConfig({ secretRef: { type: 'secret_ref', secretId: 'secret-unknown' } })] });
  await assert.rejects(missing.observer.observeBatch(ask()), /secret is unavailable/);
});

test('protected-input receipts bind both bases, the grant head and canonical rename paths', async () => {
  const { observer: o, provider } = observer();
  const sync = { syncId: 'sync-1', headBefore: HEAD, headAfter: 'e'.repeat(40), baseBefore: BASE, baseAfter: MAIN };
  const request = { companyId, projectId, repository, runId: 'successor', pr: { repository, pullNumber: 7, headSha: sync.headAfter },
    grant: { id: 'original-grant', approvedHeadSha: HEAD }, syncs: [sync] };
  const makeSyncs = provider.syncs;
  provider.syncs = input => makeSyncs(input).map(step => ({ ...step, protectedAfter: ['docs/glossary.md'],
    changes: [{ status: 'renamed', from: 'docs/terms.md', to: 'docs/glossary.md' }] }));
  const answer = await o.observeSyncs(request);
  assert.deepEqual(answer.syncs[0].changes, [{ status: 'renamed', from: 'docs/terms.md', to: 'docs/glossary.md' }]);
  assert.deepEqual(answer.syncs[0].protectedAfter, ['docs/glossary.md']);
  provider.syncs = input => makeSyncs(input).map(step => ({ ...step, baseAfter: BASE }));
  await assert.rejects(o.observeSyncs(request), /differs from the recorded sync chain/);
  provider.syncs = input => makeSyncs(input).map(step => ({ ...step, changes: [{ status: 'renamed', from: 'docs/../runtime.md', to: 'docs/glossary.md' }] }));
  await assert.rejects(o.observeSyncs(request), /renamed path names both sides/);
  const fetch = provider.handle;
  provider.handle = (url, init) => {
    const other = JSON.parse(init.body);
    other.grant.approvedHeadSha = BASE;
    return fetch(url, { ...init, body: JSON.stringify(other) });
  };
  provider.syncs = makeSyncs;
  await assert.rejects(o.observeSyncs(request), /another run, grant or pull request head/);
});
