const defaultEffortFields = { claude_local: 'effort', codex_local: 'modelReasoningEffort', opencode_local: 'variant' };
const defaultVendors = { claude_local: 'anthropic', codex_local: 'openai' };

export function infrastructureFailure(error) {
  const status = error?.status ?? error?.statusCode;
  if (status === 429 || (Number.isInteger(status) && status >= 500 && status < 600)) return 'http_' + status;
  if (error?.name === 'TimeoutError' || ['ETIMEDOUT', 'timeout'].includes(error?.code)) return 'timeout';
  if (['auth_expired', 'model_offline', 'provider_quota', 'adapter_engine_unavailable'].includes(error?.code)) return error.code;
  return null;
}

function agentSettings(agent) {
  return agent && { harness: agent.adapterType, model: agent.adapterConfig?.model };
}

function choices({ seat, layers, boundAgent, agents, project, rules, pinned, failure }) {
  if (pinned && !failure) return agents.some(agent => agent.id === pinned.agentId) ? [pinned] : [];
  const requested = rules.resolveSeatOrder({ ...layers });
  const fallbackReason = infrastructureFailure(failure);
  if (failure && (!fallbackReason || (fallbackReason === 'timeout' && failure.effectState !== 'absent'))) return [];
  const configurations = failure ? (requested.fallback ?? []).slice((pinned?.fallbackIndex ?? -1) + 1)
    .map((profile, index) => ({ ...requested, ...profile, fallbackIndex: (pinned?.fallbackIndex ?? -1) + index + 1 })) : [requested];
  return configurations.flatMap(profile => {
    const available = agent => agent && !['paused', 'terminated', 'error'].includes(agent.status);
    const eligible = profile.harness || seat.declaration.distinctVendor || seat.groupReview
      ? [boundAgent, ...agents.filter(agent => agent.id !== boundAgent?.id)] : [boundAgent];
    const matching = eligible.filter(agent => available(agent) && (!profile.harness || agent.adapterType === profile.harness));
    return matching.map(agent => {
      const resolved = rules.resolveSeatOrder({ paperclipAgent: agentSettings(agent), ...layers,
        ...(failure ? { runOverride: profile } : {}) });
      const model = resolved.model;
      const vendor = project.modelVendors?.[model] ?? project.adapterVendors?.[agent.adapterType]
        ?? defaultVendors[agent.adapterType];
      const effortField = project.effortFields?.[agent.adapterType] ?? defaultEffortFields[agent.adapterType];
      if (resolved.reasoning !== undefined && !effortField) return null;
      const adapterConfig = {
        ...(profile.model !== undefined ? { model } : {}),
        ...(resolved.reasoning !== undefined ? { [effortField]: resolved.reasoning } : {}),
      };
      const identity = project.modelIdentities?.[model];
      return { name: seat.name, vendor, agentId: agent.id, requested: resolved, adapterConfig,
        ...(identity && { identity: { family: identity.family, version: identity.version } }),
        fallbackIndex: profile.fallbackIndex, fallbackReason, actual: { harness: 'unverified', model: 'unverified' } };
    }).filter(Boolean);
  });
}

export function planModelSeats({ seats, agents, project = {}, rules, pinned = {}, failureBySeat = {}, requirePeer = false }) {
  const groupReview = seats.some(seat => seat.declaration.preferVendorOutside);
  const options = seats.map(seat => choices({ ...seat, seat: { ...seat, groupReview },
    agents: agents.filter(agent => (seat.roleAgentIds ?? [seat.boundAgentId]).includes(agent.id)), project, rules,
    boundAgent: agents.find(agent => agent.id === seat.boundAgentId),
    pinned: pinned[seat.name], failure: failureBySeat[seat.name] }));
  function* assignments(index, selected) {
    if (index === seats.length) {
      yield selected;
      return;
    }
    for (const option of options[index]) yield* assignments(index + 1, [...selected, option]);
  }
  function valid(selected, relaxVendor = false) {
    try {
      for (const { declaration } of seats) {
        if (declaration.name === 'judge-peer' && !selected.some(row => row.name === 'judge-peer')) continue;
        if ((declaration.distinctVendor || declaration.judgeVendorNotIn?.length) &&
            selected.some(seat => !seat.vendor || seat.vendor.trim().toLowerCase() === 'unverified')) return false;
        rules.checkSeatConstraints(selected.map(seat => ({ ...seat, vendor: seat.vendor ?? 'unverified' })),
          relaxVendor && declaration.distinctVendor ? { ...declaration, distinctVendor: false } : declaration);
      }
      return true;
    } catch {
      return false;
    }
  }
  const peer = requirePeer ? -1 : seats.findIndex(seat => seat.name === 'judge-peer');
  const teams = rules.reviewAssignments ? rules.reviewAssignments(options, peer) : assignments(0, []);
  if (seats.some(seat => seat.declaration.distinctVendor) && rules.selectReviewTeam) {
    return rules.selectReviewTeam(teams, valid, { strictReviewVendors: project.strictReviewVendors,
      vendorLimit: new Set(options.flat().map(row => row.vendor)).size });
  }
  for (const team of teams) if (valid(team)) return team;
  return null;
}

export function seatUnavailable(declaration, firstWaitAt, now, excludedMs = 0) {
  if (declaration.onUnavailable !== 'wait') return 'blocked';
  return now - firstWaitAt - Math.max(0, excludedMs) >= (declaration.waitDeadlineMs ?? 0) ? 'escalate' : 'waiting_seats';
}
