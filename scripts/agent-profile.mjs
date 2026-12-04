// Fields Paperclip rewrites on its own while Agents work. The Graph recovery
// Agent heartbeats on a timer, so these can change during any alignment.
const runtimeFields = ['updatedAt', 'updated_at', 'lastHeartbeatAt', 'spentMonthlyCents', 'spendMonthUtc', 'errorReason', 'lifecycleError'];
// Heartbeats move an Agent between these. Pause, termination and approval stay compared.
const activityStates = ['active', 'idle', 'running', 'error'];

/** The part of a native Agent profile that only an operator or provisioning may change. */
export function configurationProfile(agent) {
  const profile = structuredClone(agent);
  for (const field of runtimeFields) delete profile[field];
  // The host derives this chain diagnosis from the company's reporting links.
  delete profile.orgChainHealth;
  if (activityStates.includes(profile.status)) profile.status = 'operational';
  return profile;
}

/** Field names only, so a failure never prints Agent configuration values. */
export function changedFields(before, after, ignore = []) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(key => !ignore.includes(key) && JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .sort();
}
