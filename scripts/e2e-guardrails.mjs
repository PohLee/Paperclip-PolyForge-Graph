// Record the limits of synthetic work against the exact submitted artifacts.
export function fixtureGuardrails(node, artifacts, runId) {
  if (node.type !== 'task' || !['principal-engineer', 'security-engineer'].includes(node.role)) return [];

  const evidenceRef = `fixture://${runId}/${node.id}/guardrails`;
  const observation = { status: 'unaffected', finding: 'The fixture emits synthetic Graph artifacts only.', evidenceRef };
  return [{
    kind: 'engineering-guardrails',
    subjectRefs: artifacts.map(({ id, version }) => ({ artifactId: id, version })),
    principles: [],
    noneReason: 'This orchestration fixture has no application implementation.',
    cleanArchitecture: observation,
    ddd: observation,
    ...(node.role === 'security-engineer' && { securityAudit: {
      mode: 'reference', evidenceRef, referenceRevision: 'c1c8a8c1471069fb0e188eeaff69b8e8db6564a8',
    } }),
  }];
}
