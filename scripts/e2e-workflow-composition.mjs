// Runs inside the official isolated Host image. Every generated artifact is synthetic.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const base = 'http://127.0.0.1:3100', pluginId = 'pohlee.polyforge-graph';
const evidencePath = '/paperclip/workflow-composition-evidence.json';
const gatewayToken = process.env.POLYFORGE_CREATIVE_E2E_TOKEN;
const gatewayPort = Number(process.env.POLYFORGE_CREATIVE_E2E_PORT || 3218);
const selectedPack = process.env.POLYFORGE_COMPOSITION_PACK || null;
assert.ok(selectedPack === null || ['adlc', 'creative-team', 'creative-assurance', 'creative-assurance-coverage', 'cto-assurance'].includes(selectedPack), 'Unknown fixture Pack filter');
const ctoAssurance = selectedPack === 'cto-assurance';
const assurance = ctoAssurance || (selectedPack?.startsWith('creative-assurance') ?? false);
const coverage = ctoAssurance || selectedPack === 'creative-assurance-coverage';
const subject = { id: 'synthetic-assurance-subject', version: 'v1', objective: 'Review a fixed candidate', audience: 'Operators' };
const stable = value => JSON.stringify(value, (key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);
const subjectRef = { id: subject.id, version: subject.version, kind: 'creative_brief', digest: createHash('sha256').update(stable(subject)).digest('hex') };
const observation = { id: 'synthetic-assurance-observation', version: 'v1', description: 'Synthetic screenshot metadata only; no rendered image or real observation was captured.' };
const observationRef = { id: observation.id, version: observation.version, kind: 'screenshot', digest: createHash('sha256').update(stable(observation)).digest('hex') };
let fixtureCompanyId;
const expected = [
  { id: 'adlc', graphs: [
    { id: 'system-architecture-workflow', version: '1.0.1', input: { system_id: 'synthetic-orders', architecture_brief: 'Synthetic example: isolate order writes behind one service and document its invariants.' }, manualGate: true },
    { id: 'architecture-review-composed', input: { system_id: 'synthetic-billing', architecture_brief: 'Synthetic composed example: separate invoice writes from payment capture.' }, manualGate: true, child: true },
    { id: 'code-delivery-workflow', version: '1.0.0', input: { implementation_candidate: { artifacts: [{ artifactId: 'fixture-candidate', version: 'v1' }] },
      delivery_target: { repository: 'fixture/local', prUrl: 'https://example.invalid/fixture/1', headSha: 'a'.repeat(40) },
      required_checks: ['fixture-check'], required_approvals: 1 } },
  ] },
  { id: 'creative-team', graphs: [{ id: 'brand-foundation-composed', input: {
    brandName: 'Northstar Fixture', category: 'Team scheduling software', targetAudience: 'Operations leads at distributed service teams',
    brandPromise: 'Make shift changes clear and dependable', proofPoints: ['Synthetic point: review coverage before publishing', 'Synthetic point: retain a change history'] }, child: true }] },
];
const evidence = { fixture: 'synthetic-local-process-agents', hostImage: 'ghcr.io/paperclipai/paperclip:2026.1117.0@sha256:bdf38d10544dc6c831e16dc027f23ad586353ef3be1a1b2c6979e63b956aceb1', expected, stages: [] };
const runToIssue = new Map();
const companyRoots = new Map();

async function record(stage, details = {}) {
  evidence.stages.push({ stage, ...details });
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ stage, ...details }));
}
async function call(method, path, body, { allowError = false, headers = {} } = {}) {
  const response = await fetch(base + path, { method, headers: { Origin: base,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  const raw = await response.text(); let data; try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  if (!response.ok && !allowError) throw new Error(`${method} ${path} HTTP ${response.status}: ${JSON.stringify(data)}`);
  return { status: response.status, data };
}
const pluginIssuePath = issueId => `/api/plugins/${pluginId}/api/issues/${issueId}/graph`;
const readRun = async (issueId, runId) => (await call('GET', `${pluginIssuePath(issueId)}?runId=${encodeURIComponent(runId)}`)).data;

async function resolveRunIssue(companyId, runId) {
  if (runToIssue.has(runId)) return runToIssue.get(runId);
  for (const [rootRunId, issueId] of companyRoots.get(companyId) ?? []) {
    const root = await readRun(issueId, rootRunId).catch(() => null);
    if (!root?.run) continue;
    const seen = new Set(); const pending = [root.run];
    while (pending.length) {
      const current = pending.pop();
      if (seen.has(current.id)) continue;
      seen.add(current.id); runToIssue.set(current.id, issueId);
      if (current.id === runId) return issueId;
      for (const childId of Object.values(current.nodeStates ?? {}).map(state => state.childRunId).filter(Boolean)) {
        if (seen.has(childId)) continue;
        const child = await readRun(issueId, childId).catch(() => null);
        if (child?.run) pending.push(child.run);
      }
    }
  }
  return null;
}

function evidenceArtifacts(dashboard) {
  const rows = [];
  for (const [nodeId, state] of Object.entries(dashboard.run.nodeStates ?? {})) {
    for (const artifact of state.artifacts ?? []) {
      const payload = state.output?.creativeArtifacts?.[artifact.kind] ?? state.output?.[artifact.kind] ??
        state.attempts?.at(-1)?.output?.creativeArtifacts?.[artifact.kind] ?? state.attempts?.at(-1)?.output?.[artifact.kind];
      if (artifact.id && artifact.version && payload && payload.id === artifact.id && payload.version === artifact.version) {
        rows.push({ nodeId, artifact, payload });
      }
    }
  }
  return rows;
}

async function createCreativeGateway() {
  if (!gatewayToken) throw new Error('POLYFORGE_CREATIVE_E2E_TOKEN is required for the loopback-only Creative fixture gateway');
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const input = raw ? JSON.parse(raw) : {};
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.headers.authorization !== `Bearer ${gatewayToken}`) return send(403, { protocol: 'polyforge-creative-host-v1', error: 'fixture gateway token rejected' });
    if (request.url === '/v1/creative/capabilities') return send(200, { protocol: 'polyforge-creative-host-v1', result: {
      services: ['resolveDecisionEvidence', ...(assurance ? ['loadExternalArtifact', 'getArtifactProvenance'] : [])], imageProviderIds: [], imageDecoder: false } });
    if (assurance && ['/v1/creative/artifacts/load', '/v1/creative/artifacts/provenance'].includes(request.url)) {
      const row = [ { ref: subjectRef, payload: subject }, ...(coverage ? [{ ref: observationRef, payload: observation }] : []) ]
        .find(item => stable(input.ref) === stable(item.ref));
      if (!fixtureCompanyId || input.companyId !== fixtureCompanyId || !row || (request.url.endsWith('/load') && input.kind !== row.ref.kind)) return send(403, { protocol: 'polyforge-creative-host-v1', error: 'Unknown fixture subject or company' });
      const result = request.url.endsWith('/load')
        ? { ...row.ref, payload: row.payload } : [{ kind: 'agent', roles: ['product-designer'], executionId: 'synthetic-subject-author' }];
      return send(200, { protocol: 'polyforge-creative-host-v1', companyId: input.companyId, result });
    }
    if (request.url !== '/v1/creative/evidence/resolve') return send(404, { protocol: 'polyforge-creative-host-v1', error: 'unsupported fixture operation' });
    try {
      if (typeof input.companyId !== 'string' || typeof input.runId !== 'string' || !Array.isArray(input.requiredKinds)) throw new Error('Evidence request identity is incomplete');
      const issueId = await resolveRunIssue(input.companyId, input.runId);
      if (!issueId) throw new Error('Requested workflow run is not linked to a registered root issue');
      const dashboard = await readRun(issueId, input.runId);
      if (dashboard.run?.id !== input.runId || dashboard.run.input?.paperclipCompanyId !== input.companyId ||
          dashboard.run.graph?.id !== input.graphId) throw new Error('Persisted workflow run scope does not match the evidence request');
      const sourceKind = { brand_strategy: 'brand_strategy', brand_identity_system: 'brand_identity_system',
        brand_voice_system: 'brand_voice_system', evidence_quality: 'brand_evidence_ledger', review_findings: 'brand_foundation_review' };
      const actual = evidenceArtifacts(dashboard);
      const resolved = input.requiredKinds.map(kind => {
        const expectedKind = assurance ? 'design_review' : sourceKind[kind] ?? kind;
        const source = [...actual].reverse().find(item => item.artifact.kind === expectedKind);
        if (!source) throw new Error(`No persisted ${expectedKind} artifact can support required evidence ${kind}`);
        const ref = { id: source.artifact.id, version: source.artifact.version, kind: source.artifact.kind };
        return { kind, payload: source.payload, sourceRef: ref, subjectRefs: [ref] };
      });
      send(200, { protocol: 'polyforge-creative-host-v1', companyId: input.companyId, result: resolved });
    } catch (error) { send(409, { protocol: 'polyforge-creative-host-v1', error: error.message }); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(gatewayPort, '127.0.0.1', resolve); });
  return server;
}

async function workflowTree(issueId, runId, seen = new Set()) {
  if (seen.has(runId)) return [];
  seen.add(runId);
  const dashboard = await readRun(issueId, runId); runToIssue.set(runId, issueId);
  const result = [{ dashboard, issueId }];
  for (const childId of Object.values(dashboard.run.nodeStates ?? {}).map(state => state.childRunId).filter(Boolean)) {
    result.push(...await workflowTree(issueId, childId, seen));
  }
  return result;
}

async function failedDispatch(companyId, runIds) {
  const issues = (await call('GET', `/api/companies/${companyId}/issues`)).data;
  for (const issue of issues) {
    if (!runIds.some(id => issue.originId?.startsWith(`${id}:`)) || issue.status !== 'blocked') continue;
    const detail = (await call('GET', `/api/issues/${issue.id}`)).data;
    const hostRunId = detail.executionBlocker?.runId ?? issue.interruption?.observedRunId ?? issue.activeRun?.id ?? issue.executionRunId;
    let heartbeat = null, log = null;
    if (hostRunId) {
      heartbeat = (await call('GET', `/api/heartbeat-runs/${hostRunId}`, undefined, { allowError: true })).data;
      log = (await call('GET', `/api/heartbeat-runs/${hostRunId}/log`, undefined, { allowError: true })).data;
    }
    return { issue: issue.identifier ?? issue.id, title: issue.title, hostRunId,
      heartbeat: heartbeat ? { status: heartbeat.status, error: heartbeat.error, exitCode: heartbeat.exitCode,
        startedAt: heartbeat.startedAt, finishedAt: heartbeat.finishedAt, stderr: heartbeat.resultJson?.stderr } : null,
      log: typeof log?.content === 'string' ? log.content.slice(-6000) : log };
  }
  return null;
}

export async function rejectHumanGateAsWrongAgent(companyId, tree, issueId, runId, item, wrongAgent, recordStage = record) {
  const execution = tree.flatMap(row => Object.values(row.dashboard.run.nodeStates ?? {}).flatMap(state => state.attempts ?? []))
    .find(attempt => attempt.actor?.kind === 'agent' && attempt.actor.executionId);
  if (!execution) throw new Error('Cannot exercise human-gate denial: no authenticated Agent execution is available as a negative-test run binding');
  const path = pluginIssuePath(issueId), before = await readRun(issueId, runId);
  const currentItem = before.work.find(work => work.kind === 'human' && work.operation === item.operation && work.nodeId === item.nodeId);
  if (!currentItem) throw new Error('The human work item changed before the authorization probe');
  const result = await call('POST', path, { operation: item.operation, runId, nodeId: item.nodeId,
    ...(item.operation === 'resolve-human-gate' ? { expectedDecisionId: before.run.pendingHuman.escalationDecisionId,
      expectedRunDigest: before.runDigest } : {}),
    outcome: currentItem.outcomes?.[0] ?? 'accept', reason: 'Wrong Agent credential must not resolve a human decision.',
    idempotencyKey: `composition-wrong-agent-human-gate:${runId}:${item.nodeId}` }, { allowError: true,
      headers: { Authorization: `Bearer ${wrongAgent.key}`, 'X-Paperclip-Run-Id': execution.actor.executionId } });
  const after = await readRun(issueId, runId);
  assert.ok([401, 403].includes(result.status), `wrong Agent was not denied authorization: HTTP ${result.status}`);
  assert.deepEqual(after.run, before.run, 'wrong Agent credential changed human-gated Graph state');
  assert.deepEqual(after.decisions, before.decisions, 'wrong Agent credential changed human-gated decisions');
  await recordStage('wrong-agent-human-gate-denied', { runId, nodeId: item.nodeId, wrongAgentId: wrongAgent.id,
    hostAgentRunId: execution.actor.executionId, status: result.status, unchanged: true });
}

export async function resolvePendingHuman(companyId, issueId, runId, dashboard, wrongAgent, recordStage = record) {
  const item = (dashboard.work ?? []).find(work => work.kind === 'human' && ['resolve-human-gate', 'decide', 'review'].includes(work.operation));
  if (!item) return false;
  const tree = await workflowTree(issueId, runId);
  await rejectHumanGateAsWrongAgent(companyId, tree, issueId, runId, item, wrongAgent, recordStage);
  // Prepare the owner's outcome, evidence and preconditions from the same displayed work item.
  const target = dashboard;
  const rule = target.run.pack.decisionRules.find(entry => entry.type === target.run.graph.nodes.find(node => node.id === item.nodeId)?.decisionType && entry.mode === target.run.mode);
  const refs = (item.operation === 'review' ? target.run.nodeStates[item.nodeId].artifacts :
    Object.values(target.run.nodeStates).flatMap(state => state.artifacts ?? []))
    .map(artifact => ({ artifactId: artifact.id, version: artifact.version }));
  if (!refs.length) throw new Error(`Human gate ${item.nodeId} has no persisted artifact references`);
  const operation = item.operation;
  const evidenceRows = operation === 'review'
    ? ['artifact_version', 'review_findings', 'self_review_history'].map(kind => ({ kind, subjectRefs: refs }))
    : (rule?.requiredEvidence ?? []).map(kind => ({ kind, subjectRefs: refs }));
  const scenario = target.run.input.fixtureScenario;
  const desired = scenario === 'omitted-finding' ? 'revision-required' : scenario === 'incomplete' ? 'incomplete' : 'verified';
  if (assurance && item.nodeId === 'assurance-disposition' && scenario === 'incomplete') {
    const before = await readRun(issueId, runId);
    const rejection = await call('POST', pluginIssuePath(issueId), { operation, runId, nodeId: item.nodeId,
      outcome: 'verified', reason: 'Synthetic mismatch probe', evidence: evidenceRows,
      idempotencyKey: `assurance-incomplete-verified:${runId}` }, { allowError: true });
    const after = await readRun(issueId, runId);
    assert.ok(rejection.status >= 400 && /matching review disposition/i.test(JSON.stringify(rejection.data)),
      `Incomplete disposition mismatch was not rejected: ${rejection.status} ${JSON.stringify(rejection.data)}`);
    assert.deepEqual(after.run.nodeStates[item.nodeId], before.run.nodeStates[item.nodeId]);
    assert.deepEqual(after.decisions, before.decisions);
    await recordStage('assurance-probe-rejected', { scenario, probe: 'incomplete-verified', status: rejection.status, unchanged: true, reason: JSON.stringify(rejection.data) });
  }
  const authorized = await call('POST', pluginIssuePath(issueId), { operation, runId, nodeId: item.nodeId,
    ...(operation === 'resolve-human-gate' ? { expectedDecisionId: target.run.pendingHuman.escalationDecisionId,
      expectedRunDigest: target.runDigest } : {}),
    outcome: assurance && item.nodeId === 'assurance-disposition' ? desired : item.outcomes.includes('accept') ? 'accept' : item.outcomes[0],
    reason: 'Authenticated local owner reviewed the synthetic proposal and its persisted fixture artifact references.', evidence: evidenceRows,
    idempotencyKey: `composition-local-owner-human-gate:${runId}:${item.nodeId}` });
  await recordStage(operation === 'review' ? 'local-owner-review-resolved' : 'local-owner-human-gate-resolved', { runId, nodeId: item.nodeId,
    result: authorized.data.result?.status ?? 'accepted', operation: 'official-local-owner-command' });
  return true;
}

export async function revalidateAssurance(issueId, runId, scenario, callHost = call, recordStage = record) {
  const result = (await callHost('POST', pluginIssuePath(issueId), { operation: 'revalidate-run', runId,
    reason: 'Revalidate the completed synthetic assurance fixture.', idempotencyKey: `assurance-revalidate:${scenario}:${runId}` })).data;
  assert.equal(result.valid, true, `Completed ${scenario} failed host revalidation: ${JSON.stringify(result.issues)}`);
  assert.equal(result.status, 'valid');
  assert.deepEqual(result.issues, []);
  await recordStage('assurance-revalidated', { scenario, runId, status: result.status, valid: result.valid,
    issueCount: result.issues.length, validatedSubjectCount: result.validatedSubjectRefs?.length ?? 0 });
  return result;
}

async function waitForWorkflow(companyId, issueId, reference, initialHandle, wrongAgent) {
  const deadline = Date.now() + 600_000;
  let lastTree = [];
  while (Date.now() < deadline) {
    lastTree = await workflowTree(issueId, initialHandle.runId);
    const failed = await failedDispatch(companyId, lastTree.map(row => row.dashboard.run.id));
    if (failed) throw new Error(`Blocked dispatch: ${JSON.stringify(failed)}`);
    let handledHuman = false;
    for (const row of lastTree) {
      if (row.dashboard.work?.some(item => item.kind === 'human' && ['resolve-human-gate', 'decide', 'review'].includes(item.operation))) {
        await resolvePendingHuman(companyId, issueId, row.dashboard.run.id, row.dashboard, wrongAgent);
        handledHuman = true;
      }
    }
    const root = lastTree[0].dashboard;
    if (root.run.status === 'completed') {
      if (assurance) return { dashboard: root, tree: lastTree, handle: { status: root.run.status } };
      const inspected = (await call('POST', pluginIssuePath(issueId), { operation: 'workflow-inspect', runId: initialHandle.runId })).data.handle;
      assert.equal(inspected.status, 'completed'); assert.deepEqual(inspected.workflow, reference);
      assert.ok(inspected.output && Object.keys(inspected.output).length, 'completed workflow returned no validated output');
      return { dashboard: root, tree: lastTree, handle: inspected };
    }
    if (['failed', 'stopped', 'blocked'].includes(root.run.status)) throw new Error(`Workflow ${reference.graphId} ended ${root.run.status}`);
    const blocked = lastTree.flatMap(row => row.dashboard.work ?? []).find(item => item.kind === 'blocked');
    if (blocked) throw new Error(`Workflow ${reference.graphId} is blocked at ${blocked.nodeId}: ${blocked.reason}`);
    if (!handledHuman) await new Promise(resolve => setTimeout(resolve, 600));
  }
  throw new Error(`Workflow deadline exceeded for ${reference.graphId}; last tree: ${JSON.stringify(lastTree.map(row => ({
    runId: row.dashboard.run.id, status: row.dashboard.run.status, work: row.dashboard.work })))}`);
}

async function main() {
  const snapshot = JSON.parse(await readFile('/opt/polyforge/plugin/dist/packs-catalog.json', 'utf8'));
  for (const fixture of expected) {
    const matches = snapshot.packs.filter(({ pack }) => pack.id === fixture.id);
    assert.equal(matches.length, 1, `Candidate must pin one ${fixture.id} release`);
    const { pack } = matches[0];
    fixture.version = pack.version;
    for (const graph of fixture.graphs) {
      const candidates = pack.graphs.filter(item => item.id === graph.id);
      if (graph.child) {
        // The snapshot installs one release of each Pack. Use the composed
        // revision that pins its child to this release.
        const compatible = candidates.filter(item => item.nodes.some(node => node.type === 'workflow' &&
          node.workflow.packId === pack.id && node.workflow.packVersion === pack.version &&
          pack.graphs.some(child => child.id === node.workflow.graphId && child.version === node.workflow.graphVersion)));
        assert.equal(compatible.length, 1, `Candidate must contain one ${pack.id}@${pack.version}/${graph.id} with a child pinned to this release`);
        graph.version = compatible[0].version;
      } else {
        assert.ok(candidates.some(item => item.version === graph.version),
          `Candidate does not contain ${pack.id}/${graph.id}@${graph.version}`);
      }
    }
  }
  await writeFile('/paperclip/creative-gateway-token', gatewayToken, { mode: 0o600, flag: 'wx' });
  const gateway = await createCreativeGateway();
  try {
    const health = (await call('GET', '/api/health')).data;
    assert.equal(health.status, 'ok'); assert.equal(health.serverVersion, '2026.1117.0');
    assert.equal(health.commit, 'c0f132898d2a2677312d8c72096187b27a3d9a38');
    const identity = { sha256: process.env.POLYFORGE_V1_CANDIDATE_SHA256, version: process.env.POLYFORGE_V1_CANDIDATE_VERSION };
    assert.match(identity.sha256 ?? '', /^[0-9a-f]{64}$/); assert.match(identity.version ?? '', /^\d+\.\d+\.\d+$/);
    await record('host-health', { serverVersion: health.serverVersion, commit: health.commit, candidateVersion: identity.version, candidateSha256: identity.sha256, selectedPack });
    const installed = await call('POST', '/api/plugins/install', { packageName: '/opt/polyforge/plugin', isLocalPath: true });
    assert.equal(installed.data.version, identity.version); assert.equal(installed.data.status, 'ready');
    assert.equal(installed.data.manifestJson.minimumHostVersion, '2026.1106.0');
    if (ctoAssurance) {
      const ctoAgents = installed.data.manifestJson.agents.filter(item => item.agentKey === 'adlc:cto-caio');
      assert.equal(ctoAgents.length, 1);
      assert.equal(ctoAgents[0].displayName, 'Chief Technology Officer');
      assert.equal(ctoAgents[0].title, 'Chief Technology Officer');
      assert.ok(!installed.data.manifestJson.agents.some(item => item.agentKey === 'adlc:cto'));
    }
    if (coverage) {
      const phrase = "Before opening checker reports, tool-annotated screenshots or other reviewers' findings, inspect the candidate yourself.";
      const skill = installed.data.manifestJson.skills?.find(item => item.skillKey === 'creative-team:interface-critique');
      assert.ok(skill?.markdown?.includes(phrase), 'Installed manifest does not contain the updated interface-critique method');
      await record('installed-method-verified', { skillKey: skill.skillKey, phrase, source: 'installed Paperclip plugin manifest' });
    }
    await record('plugin-installed', { version: installed.data.version, status: installed.data.status, creativeGateway: assurance ? 'loopback fixture evidence, subject and provenance' : 'loopback resolveDecisionEvidence only' });
    const company = await call('POST', '/api/companies', { name: 'Workflow composition synthetic E2E',
      description: 'Disposable isolated company; Agent outputs, gateway decisions, and all artifacts are synthetic.' });
    const companyId = company.data.id; assert.ok(companyId); fixtureCompanyId = companyId;
    const setupIssue = await call('POST', `/api/companies/${companyId}/issues`, { title: 'Synthetic composition provisioning',
      description: 'Disposable fixture setup issue.', status: 'todo', priority: 'medium' });
    const setupIssueId = setupIssue.data.id;
    const setupPath = pluginIssuePath(setupIssueId);
    const settings = (await call('GET', `/api/plugins/${pluginId}/api/settings?companyId=${companyId}`)).data;
    for (const pack of expected) assert.ok(settings.catalog.some(item => item.id === pack.id && item.version === pack.version),
      `Mounted Pack catalog lacks ${pack.id}@${pack.version}`);
    await record('catalog-verified', { packs: expected.map(pack => `${pack.id}@${pack.version}`) });
    const fixtureAgents = new Set();
    for (const pack of expected) {
      await call('POST', `/api/plugins/${pluginId}/api/company`, { companyId, operation: 'enable-pack', packId: pack.id, version: pack.version,
        reason: 'Enable exact candidate Pack in disposable workflow composition company.', idempotencyKey: `composition-enable:${pack.id}` });
      const provision = await call('POST', setupPath, { operation: 'provision', packId: pack.id, packVersion: pack.version,
        reason: 'Provision isolated Process fixture roles for workflow composition.', idempotencyKey: `composition-provision:${pack.id}` });
      assert.ok(provision.data.roleBindings && Object.keys(provision.data.roleBindings).length, `No roles provisioned for ${pack.id}`);
      for (const agentId of Object.values(provision.data.roleBindings)) fixtureAgents.add(agentId);
    }
    if (ctoAssurance) {
      const adlc = snapshot.packs.find(item => item.pack.id === 'adlc').pack;
      assert.ok(adlc.roles['cto-caio']);
      assert.equal(adlc.roles.cto, undefined, 'The installed ADLC Pack still declares a separate CTO role');
      const g4 = adlc.graphs.filter(graph => graph.id === 'technical-design').flatMap(graph => graph.nodes.filter(node => node.id === 'g4'));
      const g5 = adlc.graphs.filter(graph => graph.id === 'verification').flatMap(graph => graph.nodes.filter(node => node.id === 'g5'));
      assert.ok(g4.length && g5.length);
      assert.ok(g4.every(node => node.role === 'cto-caio' && node.decisionType === 'technical-contract-approval'));
      assert.ok(g5.every(node => node.role === 'cto-caio' && node.decisionType === 'implementation-merge-approval'));
      const g4Rules = adlc.decisionRules.filter(rule => rule.type === 'technical-contract-approval');
      const g5Manual = adlc.decisionRules.find(rule => rule.type === 'implementation-merge-approval' && rule.mode === 'manual');
      const g5Assisted = adlc.decisionRules.find(rule => rule.type === 'implementation-merge-approval' && rule.mode === 'assisted');
      assert.ok(g4Rules.length && g4Rules.every(rule => rule.allowedRoles.includes('cto-caio') && !rule.allowedRoles.includes('cto')));
      assert.ok(g5Manual?.allowedRoles.includes('human-owner') && !g5Manual.allowedKinds.includes('agent'));
      assert.ok(g5Assisted?.allowedRoles.includes('cto-caio') && g5Assisted.allowedKinds.includes('agent'));
      await record('cto-gate-policies-verified', { g4GraphCount: g4.length, g5GraphCount: g5.length,
        g4Role: 'cto-caio', g5Role: 'cto-caio', g5ManualOwnerRequired: true, g5AssistedAllowsCto: true });
      const ceo = (await call('POST', `/api/plugins/${pluginId}/api/company`, { companyId, operation: 'provision-pack',
        packId: adlc.id, version: adlc.version, cursor: 0, reason: 'Provision the disposable company CEO.',
        idempotencyKey: 'assurance-cto-provision-ceo' })).data.ceo;
      assert.ok(ceo?.agentId);
      await call('POST', `/api/plugins/${pluginId}/api/company`, { companyId, operation: 'configure-organization', derive: true,
        reason: 'Configure disposable reporting roots.', idempotencyKey: 'assurance-cto-organization' });
      const plan = (await call('POST', setupPath, { operation: 'org-reporting-plan', packId: adlc.id, packVersion: adlc.version,
        reason: 'Align synthetic disposable ADLC reporting.', idempotencyKey: 'assurance-cto-reporting-plan' })).data;
      assert.deepEqual(plan.conflicts, []);
      const byRole = Object.fromEntries(plan.assignments.map(row => [row.roleId, row]));
      assert.equal(byRole.cto, undefined);
      const ctoId = byRole['cto-caio']?.agentId;
      assert.ok(ctoId);
      assert.equal(new Set(plan.assignments.map(row => row.agentId)).size, plan.assignments.length, 'Managed roles share an agent');
      for (const change of plan.changes) {
        assert.equal(change.fromReportsTo, null);
        await call('PATCH', `/api/agents/${change.agentId}`, { reportsTo: change.toReportsTo });
      }
      const confirmation = (await call('POST', setupPath, { operation: 'org-reporting-confirm', packId: adlc.id, packVersion: adlc.version,
        planDecisionId: plan.planDecisionId, idempotencyKey: 'assurance-cto-reporting-confirm' })).data;
      assert.equal(confirmation.aligned, true);
      const agents = (await call('GET', `/api/companies/${companyId}/agents`)).data;
      const cto = agents.find(agent => agent.id === ctoId);
      assert.equal(cto?.name, 'Chief Technology Officer');
      assert.equal(cto?.title, 'Chief Technology Officer');
      assert.equal(agents.filter(agent => agent.name === 'Chief Technology Officer').length, 1);
      assert.equal(cto.reportsTo, ceo.agentId);
      const reports = Object.entries(adlc.roles).filter(([, role]) => role.reportsToRole === 'cto-caio').map(([role]) => role);
      assert.ok(reports.length > 0, 'The CTO has no declared engineering reports');
      for (const role of reports) assert.equal(agents.find(agent => agent.id === byRole[role]?.agentId)?.reportsTo, ctoId, `${role} does not report to the CTO`);
      await record('cto-provisioning-verified', { role: 'cto-caio', name: cto.name, title: cto.title,
        separateCtoRole: false, engineeringReports: reports, reportingAligned: true });
    }
    for (const agentId of fixtureAgents) {
      const agent = (await call('GET', `/api/agents/${agentId}`)).data;
      assert.equal(agent.adapterType, 'process', 'E2E must not invoke a paid model adapter');
      await call('PATCH', `/api/agents/${agentId}`, { adapterConfig: { ...agent.adapterConfig, timeoutSec: 300 } });
    }
    const session = (await call('GET', '/api/auth/get-session')).data;
    assert.ok(session?.user?.id, 'Official Host did not identify the local owner');
    await call('POST', setupPath, { operation: 'configure',
      userRoles: { [session.user.id]: ['cto-caio', 'creative-team:creative-director', ...(assurance ? ['creative-team:design-director'] : [])] },
      reason: 'Assign explicit domain review roles to the authenticated owner in this disposable synthetic company.',
      idempotencyKey: 'composition-owner-role-configuration' });
    await record('owner-domain-roles-configured', { userId: session.user.id, roles: ['cto-caio', 'creative-team:creative-director', ...(assurance ? ['creative-team:design-director'] : [])] });
    const wrong = await call('POST', `/api/companies/${companyId}/agents`, { name: 'Composition unauthorized fixture', role: 'general', adapterType: 'process',
      adapterConfig: { command: 'node', args: ['-e', 'process.exit(0)'], timeoutSec: 10 }, budgetMonthlyCents: 0 });
    const key = await call('POST', `/api/agents/${wrong.data.id}/keys`, { name: 'composition-wrong-agent' });
    const secret = key.data.key ?? key.data.apiKey ?? key.data.token;
    if (!secret) throw new Error('Official Agent key endpoint did not return its one-time secret');
    const wrongAgent = { id: wrong.data.id, key: secret };
    const wrongIdentity = await call('GET', '/api/agents/me', undefined, { headers: { Authorization: `Bearer ${secret}` } });
    assert.equal(wrongIdentity.data.id, wrongAgent.id, 'wrong-Agent secret did not authenticate as the issued Agent');
    await writeFile('/paperclip/workflow-composition-wrong-agent.json', JSON.stringify(wrongAgent), { mode: 0o600 });
    await record('company-ready', { companyId, setupIssueId, wrongAgentId: wrongAgent.id });

    if (assurance) {
      const pack = expected.find(item => item.id === 'creative-team');
      const graph = snapshot.packs.find(item => item.pack.id === pack.id).pack.graphs.find(item => item.id === 'design-assurance');
      assert.ok(graph);
      for (const scenario of ['clean', 'omitted-finding', 'incomplete', ...(coverage ? ['coverage'] : [])]) {
        const issue = (await call('POST', `/api/companies/${companyId}/issues`, { title: `Synthetic design assurance ${scenario}`, status: 'todo', priority: 'medium' })).data;
        const reference = { packId: pack.id, packVersion: pack.version, graphId: graph.id, graphVersion: graph.version };
        const started = (await call('POST', pluginIssuePath(issue.id), { operation: 'start', ...reference, mode: 'manual',
          input: { reviewSubjectRefs: [subjectRef], fixtureScenario: scenario, ...(scenario === 'coverage' ? { fixtureEvidenceRef: observationRef } : {}) }, idempotencyKey: `assurance-start:${scenario}` })).data;
        const handle = { runId: started.run.id };
        runToIssue.set(handle.runId, issue.id);
        if (!companyRoots.has(companyId)) companyRoots.set(companyId, new Map());
        companyRoots.get(companyId).set(handle.runId, issue.id);
        await record('assurance-started', { scenario, workflow: reference, runId: handle.runId });
        const result = await waitForWorkflow(companyId, issue.id, reference, handle, wrongAgent);
        const outcome = scenario === 'omitted-finding' ? 'revision-required' : scenario === 'incomplete' ? 'incomplete' : 'verified';
        assert.equal(result.dashboard.run.nodeStates['assurance-disposition'].outcome, outcome);
        if (scenario === 'coverage') {
          const check = name => ({ check: name, required: true, relevant: true, status: 'pass', evidenceRefs: [observationRef] });
          for (const [id, kind] of [['visual-review', 'visual_review_findings'], ['behavior-review', 'behavior_review_findings'], ['disposition', 'design_review']]) {
            const payload = result.dashboard.run.nodeStates[id].output.creativeArtifacts[kind];
            assert.deepEqual(payload.coverage, id === 'visual-review' ? [check('synthetic visual scope')] : id === 'behavior-review'
              ? [check('synthetic behavior scope')] : [check('synthetic visual scope'), check('synthetic behavior scope')]);
          }
        }
        await revalidateAssurance(issue.id, handle.runId, scenario);
        await record('assurance-completed', { scenario, outcome, runId: handle.runId, status: result.dashboard.run.status });
      }
      const probes = (await readFile('/paperclip/assurance-probes.jsonl', 'utf8')).trim().split('\n').map(JSON.parse);
      assert.ok(probes.some(row => row.probe === 'stale-subject' && row.unchanged));
      assert.ok(probes.some(row => row.probe === 'omitted-finding' && row.unchanged));
      if (coverage) for (const name of ['omitted-coverage', 'absent-coverage', 'changed-kind', 'missing-kind'])
        assert.ok(probes.some(row => row.probe === name && row.unchanged), `Missing rejected probe: ${name}`);
      for (const probe of probes) await record('assurance-probe-rejected', probe);
      return;
    }
    const actualRuns = [];
    const selected = expected.filter(pack => !selectedPack || pack.id === selectedPack)
      .toSorted((left, right) => Number(right.id === 'creative-team') - Number(left.id === 'creative-team'));
    for (const pack of selected) for (const graph of pack.graphs) {
      const rootIssue = await call('POST', `/api/companies/${companyId}/issues`, { title: `Synthetic ${graph.id} workflow root`,
        description: `Disposable isolated root issue for ${pack.id}/${graph.id}; fixture data is synthetic.`, status: 'todo', priority: 'medium' });
      const issueId = rootIssue.data.id, graphPath = pluginIssuePath(issueId);
      const reference = { packId: pack.id, packVersion: pack.version, graphId: graph.id, graphVersion: graph.version };
      const before = await call('GET', `/api/companies/${companyId}/issues`);
      const graphBefore = (await call('GET', graphPath)).data;
      const graphInventory = value => ({ runs: value.runs ?? [], decisions: value.decisions ?? [] });
      const badInput = graph.id.includes('architecture') ? { system_id: 'synthetic-only' } : {};
      const invalid = await call('POST', graphPath, { operation: 'workflow-start', issueId, ...reference,
        workflowInput: badInput, mode: graph.manualGate ? 'manual' : 'autonomous', idempotencyKey: `composition-invalid:${graph.id}` }, { allowError: true });
      assert.ok(invalid.status >= 400, `${graph.id} accepted malformed input`);
      const afterInvalid = await call('GET', `/api/companies/${companyId}/issues`);
      assert.equal(afterInvalid.data.length, before.data.length, `${graph.id} invalid input mutated issue inventory`);
      assert.deepEqual(graphInventory((await call('GET', graphPath)).data), graphInventory(graphBefore),
        `${graph.id} invalid input mutated run or decision state`);
      const wrongVersion = await call('POST', graphPath, { operation: 'workflow-start', issueId,
        ...reference, packVersion: '99.99.99', workflowInput: graph.input, mode: graph.manualGate ? 'manual' : 'autonomous',
        idempotencyKey: `composition-wrong-version:${graph.id}` }, { allowError: true });
      assert.ok(wrongVersion.status >= 400, `${graph.id} accepted wrong Pack version`);
      const afterVersion = await call('GET', `/api/companies/${companyId}/issues`);
      assert.equal(afterVersion.data.length, before.data.length, `${graph.id} wrong version mutated issue inventory`);
      assert.deepEqual(graphInventory((await call('GET', graphPath)).data), graphInventory(graphBefore),
        `${graph.id} wrong version mutated run or decision state`);
      await record('negative-starts-unchanged', { graph: `${pack.id}/${graph.id}@${graph.version}`,
        invalidInputStatus: invalid.status, wrongVersionStatus: wrongVersion.status, unchanged: true });

      try {
        const started = await call('POST', graphPath, { operation: 'workflow-start', issueId, ...reference,
          workflowInput: graph.input, mode: graph.manualGate ? 'manual' : 'autonomous', idempotencyKey: `composition-start:${graph.id}` });
        const handle = started.data.handle; assert.equal(handle.workflow.graphId, graph.id); assert.ok(handle.runId);
        runToIssue.set(handle.runId, issueId);
        if (!companyRoots.has(companyId)) companyRoots.set(companyId, new Map());
        companyRoots.get(companyId).set(handle.runId, issueId);
        await record('workflow-started', { workflow: reference, rootIssueId: issueId, runId: handle.runId,
          status: handle.status, childExpected: graph.child === true });
        const outcome = await waitForWorkflow(companyId, issueId, reference, handle, wrongAgent);
        const childLinks = outcome.tree.flatMap(row => Object.entries(row.dashboard.run.nodeStates ?? {}).filter(([, state]) => state.childRunId)
          .map(([nodeId, state]) => ({ parentRunId: row.dashboard.run.id, nodeId, childRunId: state.childRunId,
            childOutput: state.output, status: state.status })));
        if (graph.child) assert.ok(childLinks.length, `${graph.id} completed without a linked child workflow`);
        assert.ok(childLinks.every(link => link.status === 'completed' && link.childOutput), `${graph.id} omitted completed child output`);
        const result = { workflow: reference, rootIssueId: issueId, runId: handle.runId, status: outcome.handle.status,
          output: outcome.handle.output, childLinks };
        actualRuns.push(result); await record('workflow-completed', result);
      } catch (error) {
        const result = { workflow: reference, rootIssueId: issueId, status: 'integration-failed', error: error.message };
        actualRuns.push(result); await record('workflow-integration-failed', result);
      }
    }
    evidence.results = actualRuns;
    await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { mode: 0o600 });
    const failures = actualRuns.filter(result => result.status !== 'completed');
    if (failures.length) throw new Error(`Composition integration failures: ${failures.map(item => `${item.workflow.graphId}: ${item.error}`).join(' | ')}`);
    await record('all-selected-workflows-completed', { count: actualRuns.length, selectedPack, synthetic: true });
  } finally {
    await new Promise(resolve => gateway.close(resolve));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(async error => {
  await record('failed', { error: error.message }).catch(() => {});
  console.error(error.stack ?? error.message); process.exitCode = 1;
});
