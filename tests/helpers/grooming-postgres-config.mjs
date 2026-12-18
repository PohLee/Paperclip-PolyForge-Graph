import { activationDocument } from './grooming-harness.mjs';

// Opt in only to the features exercised against the real PostgreSQL store.
export function postgresAuditConfig(companyId) {
  return { codebaseGrooming: { activation: activationDocument({
    company: companyId, capabilities: ['grooming-audit', 'architecture-grooming-offer'],
    acknowledgedBy: 'postgres-test-operator', acknowledgedAt: '2026-01-01T00:00:00.000Z',
  }) } };
}
