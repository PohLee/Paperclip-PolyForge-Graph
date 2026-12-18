import { createHmac } from 'node:crypto';
import { canonical } from '../../src/core/canonical.mjs';
import { OBSERVATION_PURPOSES } from '../../src/plugin/grooming-closure-observation.mjs';
import { providerSecret, evidenceProviderDouble } from './grooming-harness.mjs';

// Isolated evidence provider for the delivery, closure and prevention observation purposes. It
// signs only what a test configures in `answers`; every other purpose is the base double's.

/** The base provider double plus signed answers for the delivery, closure and prevention purposes. */
export function attestingProvider() {
  const base = evidenceProviderDouble();
  const original = base.handle;
  base.answers = {};
  base.asked = [];
  base.tamper = null;
  base.handle = async (url, init) => {
    const request = JSON.parse(init.body);
    if (!Object.values(OBSERVATION_PURPOSES).includes(request.purpose)) return original(url, init);
    base.asked.push(request);
    const answer = base.answers[request.purpose];
    if (!answer) return new Response('no answer', { status: 503 });
    const issuedAt = new Date().toISOString();
    const receipt = { id: 'attest-' + base.asked.length, providerId: base.providerId, kind: 'grooming-observation', companyId: request.companyId,
      projectId: request.projectId, issuedAt, expiresAt: new Date(Date.parse(issuedAt) + 600_000).toISOString(),
      data: { nonce: request.nonce, repository: request.repository, ...(request.runId !== undefined && { runId: request.runId }), purpose: request.purpose,
        subject: base.wrongSubject ? { ...request.subject, headSha: 'f'.repeat(40) } : request.subject, result: answer(request) } };
    const signature = 'sha256:' + createHmac('sha256', base.tamper ?? providerSecret).update(canonical(receipt)).digest('hex');
    return Response.json({ receipt, signature });
  };
  return base;
}
