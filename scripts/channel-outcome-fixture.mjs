import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { canonicalEvidence } from '../src/host/evidence-provider.mjs';
import { pluginId } from './enhancement-client.mjs';

// Synthetic evidence enters through the same authenticated API as external providers.
// The review is saved in the checkpoint: once its strategy adjustment lands, the
// product holds further escalations for 24 hours, so a resumed run must reuse it.
export async function seedChannelOutcome({ companyId, projectId, state, save, read, data, command: companyCommand }) {
  const { control } = await read(companyId);
  const saved = state.channelOutcome;
  if (saved?.companyId === companyId && saved.projectId === projectId) {
    const existing = control.reviews?.find(item => item.id === saved.reviewId);
    if (existing) return existing;
  }
  const latest = control.adjustments?.at(-1);
  assert.ok(!latest || Date.now() - Date.parse(latest.at) >= 86_400_000,
    'This company is inside the 24-hour strategy cooldown and the checkpoint holds no reusable channel review; use a fresh synthetic company');

  const endpoint = `/api/plugins/${pluginId}`;
  const command = (operation, fields) => companyCommand(companyId, operation, fields, randomUUID());
  const goals = [{ id: 'enhancement-users', kind: 'long-term', title: 'Reach ten synthetic trial users',
    keyResults: [{ id: 'users', baseline: 0, target: 10, unit: 'users', source: 'local-fixture', window: 'synthetic-launch+10d' }] }];
  const { revision } = await command('set-goals', { scope: 'company', subjectId: companyId, goals });
  const value = randomBytes(32).toString('base64url');
  const secret = await data('POST', `/api/companies/${companyId}/secrets`, {
    name: `Local channel evidence ${randomUUID()}`, key: `POLYFORGE_CHANNEL_E2E_METRIC_${randomUUID().replaceAll('-', '_')}`,
    value, description: 'Synthetic test evidence for the local stage only',
  });
  const secretRef = { type: 'secret_ref', secretId: secret.id, version: 'latest' };
  const { configJson = {} } = (await data('GET', `${endpoint}/config?companyId=${companyId}`)) ?? {};
  await data('POST', `${endpoint}/config`, {
    companyId, configJson: { ...configJson, evidence: {
      ...configJson.evidence, providers: { ...configJson.evidence?.providers, 'local-fixture': { secretRef } },
    } },
  });
  // `provider` adds or replaces this one entry; `providers` would drop the company's others.
  await command('configure-evidence-providers', {
    provider: { id: 'local-fixture', companyId, projectIds: [projectId], kinds: ['metric'], maxAgeSeconds: 604800, secretRef },
  });
  const now = Date.now();
  const receipt = { id: `channel-metric-${randomUUID()}`, providerId: 'local-fixture', companyId, projectId,
    kind: 'metric', issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 604800000).toISOString(),
    subjectRefs: [{ id: 'synthetic-billing-report', version: 'v1' }],
    data: { goalRevisionId: revision.id, goalId: 'enhancement-users', keyResultId: 'users', source: 'local-fixture',
      window: 'synthetic-launch+10d', value: 7, observedAt: new Date(now - 2000).toISOString() } };
  const signature = createHmac('sha256', value).update(canonicalEvidence(receipt)).digest('hex');
  const proof = await command('import-evidence', { projectId, receipt, signature });
  const review = await command('review-outcome', { projectId, goalId: 'enhancement-users',
    goalRevisionId: revision.id, observations: [{ keyResultId: 'users', evidenceReceiptId: proof.id }] });
  assert.equal(review.observations[0].status, 'observed');
  assert.equal(review.observations[0].value, 7);
  state.channelOutcome = { companyId, projectId, reviewId: review.id };
  await save();
  return review;
}
