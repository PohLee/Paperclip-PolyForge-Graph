import { planModelSeats, seatUnavailable } from './model-seats.mjs';

const arenaIds = ['candidate-a', 'candidate-b', 'judge', 'judge-peer'];

export function arenaAgents(run, nodeId, project) {
  if (run.packId !== 'adlc' || run.graph.id !== 'requirements-baseline' || !arenaIds.includes(nodeId) ||
      !run.graph.nodes.some(node => node.id === 'judge-peer')) return [];
  return Array.isArray(project?.arenaAgentIds) ? project.arenaAgentIds : [];
}

export function createSeatDispatch(host, rules) {
  return async function resolveSeat({ companyId, engine, run, node, config, attempt }) {
    if (run.packId !== 'adlc' && run.packId !== 'creative-team') return null;
    const operator = await host.config?.get(companyId);
    const project = operator?.adlcProjects?.[run.input.projectId];
    const slot = project?.seats?.[node.id];
    const runOverride = run.startedBy?.kind === 'human' && run.startedBy.roles?.includes('human-owner') && run.input.seatOverrides?.[node.id];
    const standalone = !node.seat && node.type === 'task' && (slot || runOverride);
    if (!node.seat && !standalone) return null;
    const configuredGroup = project?.seatGroups?.[run.graph.id]?.find(item => Object.hasOwn(item, node.id));
    const councilMembers = run.packId === 'adlc' && run.graph.id === 'requirements-baseline' &&
      node.produces?.includes('product_council_opinion')
      ? Object.fromEntries(run.graph.nodes.filter(member => member.produces?.includes('product_council_opinion')).map(member => [member.id, true]))
      : undefined;
    const codeCouncil = run.packId === 'adlc' && run.graph.id === 'implementation' && ['0.1.14', '0.1.15', '0.1.16', '0.1.17'].includes(run.graph.version) &&
      ['council-a','council-b','council-c'].includes(node.id);
    const codeMembers = codeCouncil ? { 'council-a': true, 'council-b': true, 'council-c': true } : undefined;
    const arena = run.graph.id === 'requirements-baseline' && arenaIds.includes(node.id) &&
      run.graph.nodes.some(member => member.id === 'judge-peer');
    const arenaMembers = arena ? Object.fromEntries(arenaIds.map(id => [id, true])) : undefined;
    const group = standalone ? { [node.id]: true } : arenaMembers ?? codeMembers ?? councilMembers ?? configuredGroup;
    if (!group) return { status: 'blocked', reason: 'Declared model seat has no project configuration' };
    if (!rules.resolveSeatOrder || !rules.checkSeatConstraints) return { status: 'blocked', reason: 'Installed Pack does not support model seats' };
    const declarations = Object.keys(group).map(nodeId =>
      [nodeId, standalone ? { name: nodeId, minSeats: 1, onUnavailable: 'block' } : run.graph.nodes.find(item => item.id === nodeId)?.seat]);
    const undeclared = declarations.find(([, seat]) => !seat);
    if (undeclared) return { status: 'blocked', reason: `Model seat group member ${undeclared[0]} has no Graph seat declaration` };
    const declaration = declarations.find(([nodeId]) => nodeId === node.id)[1];
    const seats = declarations.map(([nodeId, declaration]) => {
      const role = run.graph.nodes.find(item => item.id === nodeId)?.role;
      const roleAgentIds = [config.roleBindings?.[run.packId + ':' + role], config.roleBindings?.[role],
        ...arenaAgents(run, nodeId, project)].filter(Boolean);
      const slot = project?.seats?.[nodeId] ?? project?.seats?.[declaration.name];
      const profileName = typeof slot === 'string' ? slot : slot?.profile ?? declaration.name;
      return { name: declaration.name, declaration, roleAgentIds,
        boundAgentId: config.roleBindings?.[run.packId + ':' + role] ?? config.roleBindings?.[role],
        layers: { companyProfile: operator?.adlcProfiles?.[profileName], projectProfile: project?.profiles?.[profileName],
          projectNodeSeat: typeof slot === 'object' ? slot : undefined,
          runOverride: run.startedBy?.kind === 'human' && run.startedBy.roles?.includes('human-owner')
            ? run.input.seatOverrides?.[nodeId] : undefined },
      };
    });
    const decisions = await engine.listDecisions({ runId: run.id });
    const pinned = Object.fromEntries(declarations.flatMap(([nodeId, declaration]) => {
      const record = decisions.findLast(item => item.type === 'model-seat-dispatch' && item.actor?.kind === 'system' &&
        item.nodeId === nodeId && (nodeId !== node.id || item.evidence?.[0]?.attempt === attempt));
      const selection = record?.evidence?.[0]?.selection;
      return selection ? [[declaration.name, selection]] : [];
    }));
    const previous = decisions.findLast(item => item.type === 'model-seat-runtime' && item.nodeId === node.id
      && item.evidence?.[0]?.attempt === attempt - 1 && item.evidence[0].fallback)?.evidence[0];
    const name = declaration.name;
    const failureBySeat = previous && !pinned[name]
      ? { [name]: { ...(previous.failure.startsWith('http_') ? { status: Number(previous.failure.slice(5)) }
        : previous.failure === 'timeout' ? { code: 'ETIMEDOUT' } : { code: previous.failure }), effectState: 'absent' } }
      : {};
    if (failureBySeat[name]) pinned[name] = previous.selection;
    let agents = await host.agents.list({ companyId });
    if (codeCouncil) {
      const producers = ['integrate-candidate', 'build-tickets', 'independent-implementation-review'].map(id =>
        run.nodeStates[id]?.attempts.at(-1)?.actor?.id);
      const plan = run.nodeStates['plan-tickets']?.attempts.at(-1)?.output?.adlcProductMethods?.technical_tickets;
      const excluded = new Set([...producers, ...(plan?.tickets ?? []).map(ticket => ticket.assignee)]);
      agents = agents.filter(agent => !excluded.has(agent.id));
    }
    const plan = planModelSeats({ seats, agents, project, rules, pinned, failureBySeat,
      requirePeer: node.id === 'judge-peer' });
    const actor = { id: host.manifest.id, kind: 'system', roles: [] };
    if (!plan) {
      const waiting = await engine.recordDecision({
        type: 'model-seat-unavailable', status: 'pending', runId: run.id, nodeId: node.id, actor,
        reason: (arena ? 'P6: ' : '') + 'Model seat constraints could not be satisfied',
        idempotencyKey: 'seat-wait:' + JSON.stringify([run.id, node.id, attempt, run.resumeCount ?? 0]),
      });
      const status = seatUnavailable(declaration, Date.parse(waiting.at), Date.now());
      const pause = status === 'escalate' || (status === 'blocked' &&
        (arena || seats.some(seat => seat.declaration.preferVendorOutside)));
      if (pause && engine.pauseRun) await engine.pauseRun({ runId: run.id, actor,
        reason: 'Independent model seats unavailable for ' + declaration.name + '. Review identities and resume.',
        idempotencyKey: 'seat-escalation:' + JSON.stringify([run.id, node.id, attempt, run.resumeCount ?? 0]) });
      return { status: pause && engine.pauseRun ? 'waiting_human' : status, ...(arena && { reviewTier: 'P6' }), reason: 'Model seat constraints could not be satisfied' };
    }
    return { selection: plan.find(item => item.name === declaration.name) };
  };
}
