import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { canonicalEvidence } from '../src/host/evidence-provider.mjs';
import { pluginId } from './enhancement-client.mjs';

// Synthetic evidence enters through the same authenticated API as external providers.
export async function seedChannelOutcome({ companyId, projectId, data, command: companyCommand }) {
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
  await command('configure-evidence-providers', {
    providers: [{ id: 'local-fixture', companyId, projectIds: [projectId], kinds: ['metric'], maxAgeSeconds: 604800, secretRef }],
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
  return review;
}
