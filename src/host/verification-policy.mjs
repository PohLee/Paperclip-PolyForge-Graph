import semver from 'semver';

// The trusted Pack controls which versions may reach merge admission. Host checks
// introduced in these versions still apply when the Pack admits a later patch.
export function verificationPolicy(graph) {
  if (graph?.id !== 'verification' && !graph?.version) return {};
  const version = semver.parse(graph.version);
  if (!version) throw new Error('Unrecognized verification Graph version');
  return {
    automationCeiling: semver.gte(version, '0.1.9'),
    independentReview: semver.gte(version, '0.1.10'),
    compatibilityProof: semver.gte(version, '0.1.11'),
  };
}
