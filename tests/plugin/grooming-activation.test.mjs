import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  BASE, HEAD, companyId, projectId, repository, people, groomingHarness, groomingRequest, auditScope,
  activationDocument, activatableCapabilities, acknowledgedBy,
} from '../helpers/grooming-harness.mjs';
import { driver, startGrooming, toHandoff, minutesAgo } from '../helpers/grooming-flow.mjs';
import { GroomingBlocked, EXPERIMENT_STATEMENT } from '../../../PolyForge-Stacks/shared/adlc/runtime/grooming.mjs';
import { CORE_RUNTIME } from '../../src/core/compatibility.mjs';
import { createGroomingActivationGate } from '../../src/plugin/grooming-dispatch-gate.mjs';
import { groomingActivationConfigErrors } from '../../src/plugin/grooming-activation.mjs';
import { groomingPackIdentity } from '../../src/plugin/grooming-host.mjs';

// Grooming is registered but unvalidated. It runs only after an operator saves an activation document in the
// company's plugin configuration. These tests drive the real engine, the shared ADLC adapter and the Graph
// host; the document is built the way an operator obtains it and saved in the configuration double.

const auditOnly = () => groomingRequest({ auditIntent: 'audit-only' });
const caps = (h, company = companyId) => h.groomingHost.resolveCapabilities(company);
const ordinaryTriage = (h, key = 'ordinary-1') => h.engine.startRun({ packId: h.pack.id, packVersion: h.pack.version,
  graphId: 'request-triage', actor: people.owner, mode: 'manual', idempotencyKey: key,
  input: { source_request: { id: 'TICKET-ORD', version: '1' }, paperclipCompanyId: companyId, paperclipIssueId: 'issue-ordinary', projectId } });
const packageVersion = async () => JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')).version;

test('grooming is off by default: nothing starts, nothing is written and ordinary work is unaffected', async () => {
  const h = await groomingHarness({ activation: false });
  const report = await h.groomingHost.capabilityReport(companyId);
  assert.equal(report.active, false);
  assert.equal(report.activation.configured, false);
  assert.equal(report.activation.problem.code, 'grooming_activation_missing');
  assert.deepEqual(report.host, { id: 'paperclip-polyforge-graph', version: await packageVersion(), scopeId: companyId });
  for (const [name, entry] of Object.entries(report.capabilities)) {
    assert.equal(entry.enabled, false, name);
    assert.equal(entry.code, 'grooming_activation_missing', name);
    assert.equal(report.status[name].ceiling, 'experimental', 'an unvalidated capability can only be an experiment');
  }
  // The activation gate answers before any project, ledger or provider is touched.
  await assert.rejects(startGrooming(h, { request: auditOnly() }), /grooming_activation_missing/);
  await assert.rejects(h.engine.startRun({ packId: h.pack.id, packVersion: h.pack.version, graphId: 'codebase-grooming', actor: people.le, mode: 'assisted',
    idempotencyKey: 'direct', input: { grooming_request: auditOnly(), paperclipCompanyId: companyId, paperclipIssueId: 'issue-direct', projectId } }),
  error => error.code === 'grooming_activation_missing');
  await assert.rejects(h.groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'maintenance-change', input: { grooming_handoff: {} } }), /grooming_activation_missing/);
  assert.deepEqual(Object.keys((await h.store.read())?.runs ?? {}), []);
  assert.equal(h.host.db.ledgers.size, 0);
  assert.equal(h.provider.calls.length, 0);
  // Ordinary graphs start and finish exactly as before.
  await h.groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'request-triage', input: {} });
  const run = await ordinaryTriage(h);
  assert.equal(run.graph.id, 'request-triage');
  assert.equal(await h.groomingHost.runBlocker(companyId, run), null);
  assert.equal(h.host.db.ledgers.size, 0, 'ordinary work leaves the grooming ledger alone');
});

test('nothing turns grooming on but the operator document: not the environment, a flag or the release matrix', async () => {
  for (const file of ['grooming-host.mjs', 'grooming-activation.mjs', 'grooming-dispatch-gate.mjs']) {
    const source = await readFile(new URL('../../src/plugin/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /NODE_ENV|node:test|process\.env|tested:\s*true/, file);
  }
  const h = await groomingHarness({ activation: false });
  assert.equal((await h.groomingHost.capabilityReport(companyId)).active, false);
  h.host.setActivation();
  const on = await h.groomingHost.capabilityReport(companyId);
  assert.equal(on.active, true);
  assert.equal(on.level, 'experimental');
});

test('an activation turns on exactly the capabilities it lists, at the experimental level', async () => {
  const h = await groomingHarness();
  const all = await caps(h);
  const supported = await h.groomingHost.capabilities(companyId);
  for (const name of activatableCapabilities) {
    if (!supported[name].enabled) { assert.equal(all[name].code, 'grooming_capability_unsupported', name); continue; }
    assert.deepEqual([all[name].enabled, all[name].level, all[name].experimental, all[name].version], [true, 'experimental', true, '0.1.0'], name);
  }
  // Standalone maintenance also requires both operator switches and a trusted provider.
  assert.equal(all['standalone-maintenance-admission'].enabled, false);
  assert.equal(all['standalone-maintenance-admission'].code, 'grooming_capability_unsupported');
  const standalone = await groomingHarness({ config: { codebaseGrooming: { maintenanceAdmission: true, standaloneMaintenance: true } } });
  assert.equal((await caps(standalone))['standalone-maintenance-admission'].enabled, true);
  standalone.host.setActivation(['grooming-audit', 'grooming-remediation', 'downstream-grooming-enforcement', 'maintenance-admission']);
  assert.equal((await caps(standalone))['standalone-maintenance-admission'].enabled, false);
  assert.deepEqual(groomingActivationConfigErrors({ codebaseGrooming: { standaloneMaintenance: 'on' } }), ['grooming-config-invalid']);
  // Merge delegation needs migration 041 and a project opt-in; the document alone does not enable it.
  assert.equal(all['grooming-merge-delegation'].enabled, false);

  h.host.setActivation(['grooming-audit']);
  const audit = await caps(h);
  assert.equal(audit['grooming-audit'].enabled, true);
  assert.equal(audit['grooming-remediation'].code, 'grooming_capability_not_activated');
  assert.equal(audit['downstream-grooming-enforcement'].code, 'grooming_capability_not_activated');
  await h.groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'codebase-grooming', input: { grooming_request: auditOnly() } });
  await assert.rejects(h.groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'codebase-grooming',
    input: { grooming_request: groomingRequest({ auditIntent: 'audit-and-remediate' }) } }), /grooming_capability_not_activated/);
  assert.ok((await startGrooming(h, { request: auditOnly() })).id);
  // An entry the operator disables stays off even though it is listed.
  const document = activationDocument({ capabilities: ['grooming-audit', 'grooming-remediation'] });
  document.capabilities['grooming-remediation'].enabled = false;
  h.host.setActivation(document);
  assert.equal((await caps(h))['grooming-remediation'].code, 'grooming_capability_not_activated');
});

test('every field of the document is checked, and each failure names what to change', async () => {
  const h = await groomingHarness();
  const mutate = change => { const document = activationDocument(); change(document); return document; };
  const cases = [
    ['grooming_activation_scope', d => { d.scope.id = 'another-company'; }],
    ['grooming_activation_host', d => { d.host.version = '0.0.1'; }],
    ['grooming_activation_host', d => { d.host.id = '@polyforge/stacks'; }],
    ['grooming_activation_pack', d => { d.pack.version = '1.0.0'; }],
    ['grooming_activation_unacknowledged', d => { d.acknowledgement.statement = 'I agree.'; }],
    ['grooming_activation_unacknowledged', d => { d.acknowledgement.by = ' '; }],
    ['grooming_activation_unacknowledged', d => { d.acknowledgement.at = new Date(Date.now() + 3_600_000).toISOString(); }],
    ['grooming_activation_invalid', d => { d.version = 2; }],
    ['grooming_activation_invalid', d => { d.kind = 'other'; }],
    ['grooming_activation_invalid', d => { d.expiresAt = d.acknowledgement.at; }],
    ['grooming_activation_expired', d => { d.acknowledgement.at = minutesAgo(120); d.expiresAt = minutesAgo(60); }],
  ];
  for (const [code, change] of cases) {
    h.host.setActivation(mutate(change));
    const map = await caps(h);
    for (const name of activatableCapabilities) assert.equal(map[name].code, code, code + ' ' + name);
    await assert.rejects(startGrooming(h, { request: auditOnly() }), new RegExp(code));
  }
  // A document that is an array or text is not a document.
  for (const value of [[], 'enabled', 7]) { h.host.setActivation(value === false ? false : { ...activationDocument(), capabilities: value }); assert.equal((await caps(h))['grooming-audit'].enabled, false); }

  const perCapability = [
    ['grooming_activation_level_required', d => { d.capabilities['grooming-audit'] = { version: '0.1.0' }; }, /experimental/],
    ['grooming_capability_unvalidated', d => { d.capabilities['grooming-audit'].level = 'validated'; }, /tested: false/],
    ['grooming_capability_unvalidated', d => { d.capabilities['grooming-audit'].level = 'production'; }, /experimental/],
    ['grooming_activation_version', d => { d.capabilities['grooming-audit'].version = '0.2.0'; }, /re-confirm/i],
    ['grooming_capability_not_activated', d => { delete d.capabilities['grooming-audit']; }, /explicit level/],
  ];
  for (const [code, change, reason] of perCapability) {
    h.host.setActivation(mutate(change));
    const entry = (await caps(h))['grooming-audit'];
    assert.equal(entry.code, code);
    assert.match(entry.reason, reason);
    // Everything that needs the audit is turned off with it.
    assert.equal((await caps(h))['grooming-remediation'].code, 'grooming_capability_dependency');
    assert.equal((await caps(h))['architecture-grooming-offer'].code, 'grooming_capability_dependency');
  }
});

test('the host identity comes from this build, binds the company and is versioned', async () => {
  const h = await groomingHarness();
  const service = await h.services().groomingActivation();
  assert.deepEqual(service.host, { id: 'paperclip-polyforge-graph', version: CORE_RUNTIME.version, scopeId: companyId });
  assert.equal(service.host.version, await packageVersion(), 'the release the operator pins is the package release');
  assert.deepEqual(service.activation, activationDocument({ acknowledgedAt: service.activation.acknowledgement.at }));
  assert.deepEqual(groomingPackIdentity(), { id: h.pack.id, version: h.pack.version });
  const declared = await h.services().groomingCapabilities();
  for (const [name, entry] of Object.entries(declared)) {
    assert.match(entry.version, /^\d+\.\d+\.\d+$/, name);
    assert.notEqual(entry.version, '0.0.0', name);
  }
  // A document copied to another company names the first one, so it activates nothing there.
  const get = h.host.config.get;
  h.host.config.get = async () => get(companyId);
  const other = await caps(h, 'company-2');
  assert.equal(other['grooming-audit'].code, 'grooming_activation_scope');
  assert.equal((await h.groomingHost.servicesFor({ companyId: 'company-2' }).groomingActivation()).host.scopeId, 'company-2');
  h.host.config.get = get;
  // Without a company the host offers no grooming services at all.
  assert.deepEqual(h.groomingHost.servicesFor({}), {});
});

test('an unreadable configuration fails closed and recovers when it can be read', async () => {
  const h = await groomingHarness();
  h.host.breakConfig();
  const map = await caps(h);
  for (const name of activatableCapabilities) assert.equal(map[name].code, 'grooming_activation_invalid', name);
  await assert.rejects(h.services().groomingActivation(), error => error instanceof GroomingBlocked && error.code === 'grooming_activation_invalid');
  await assert.rejects(startGrooming(h, { request: auditOnly() }), /grooming_activation_invalid/);
  assert.equal((await h.groomingHost.blocker(companyId, ['grooming-audit'])).code, 'grooming_activation_invalid');
  h.host.breakConfig(false);
  assert.equal((await caps(h))['grooming-audit'].enabled, true);
});

test('an upgrade needs a deliberate new document, drafted for the running release and saved by the operator', async () => {
  const upgraded = await groomingHarness({ hostVersion: '9.9.9' });
  assert.equal((await caps(upgraded))['grooming-audit'].code, 'grooming_activation_host');
  await assert.rejects(startGrooming(upgraded, { request: auditOnly() }), /grooming_activation_host/);
  const before = structuredClone(await upgraded.host.config.get(companyId));
  const draft = await upgraded.groomingHost.activationDraft(companyId, { acknowledgedBy: 'Alex Operator' });
  // Drafting writes nothing; the operator still has to save the document.
  assert.deepEqual(await upgraded.host.config.get(companyId), before);
  assert.deepEqual([draft.kind, draft.version, draft.scope.id, draft.host, draft.pack],
    ['grooming-activation', 1, companyId, { id: 'paperclip-polyforge-graph', version: '9.9.9' }, groomingPackIdentity()]);
  assert.deepEqual(draft.acknowledgement.statement, EXPERIMENT_STATEMENT);
  assert.equal(draft.acknowledgement.by, 'Alex Operator');
  assert.deepEqual(Object.keys(draft.capabilities).sort(), ['architecture-grooming-offer', 'downstream-grooming-enforcement', 'grooming-audit', 'grooming-remediation']);
  assert.ok(Object.values(draft.capabilities).every(entry => entry.level === 'experimental' && entry.version === '0.1.0'));
  upgraded.host.setActivation(draft);
  assert.equal((await caps(upgraded))['grooming-audit'].enabled, true);
  assert.ok((await startGrooming(upgraded, { request: auditOnly() })).id);

  const h = await groomingHarness();
  const names = ['grooming-audit', 'architecture-grooming-offer'];
  assert.deepEqual(Object.keys((await h.groomingHost.activationDraft(companyId, { acknowledgedBy: 'A', capabilities: names })).capabilities), names);
  const draftOf = options => h.groomingHost.activationDraft(companyId, options);
  await assert.rejects(draftOf({}), /acknowledgedBy/);
  await assert.rejects(draftOf({ acknowledgedBy: ' ' }), /acknowledgedBy/);
  await assert.rejects(draftOf({ acknowledgedBy: 'A', capabilities: [] }), /at least one/);
  await assert.rejects(draftOf({ acknowledgedBy: 'A', capabilities: ['grooming-remediation'] }), /requires grooming-audit/);
  await assert.rejects(draftOf({ acknowledgedBy: 'A', capabilities: ['nothing'] }), /Unknown grooming capability/);
  await assert.rejects(draftOf({ acknowledgedBy: 'A', capabilities: ['grooming-merge-delegation'] }), /not supported on this host/);
  await assert.rejects(draftOf({ acknowledgedBy: 'A', capabilities: ['standalone-maintenance-admission'] }), /not supported on this host/);
  await assert.rejects(draftOf({ acknowledgedBy: 'A', expiresAt: minutesAgo(5) }), /future/);
  const bounded = await draftOf({ acknowledgedBy: 'A', expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  h.host.setActivation(bounded);
  assert.equal((await caps(h))['grooming-audit'].enabled, true);
});

test('revoking stops grooming where it is, writes nothing, and re-activating resumes the same run', async () => {
  const h = await groomingHarness();
  const run = await startGrooming(h, { request: auditOnly() });
  const d = driver(h, run.id);
  await d.decide('entry-route', people.le, 'audit');
  const ledgerBefore = structuredClone((await h.services().groomingLedger.read({ projectId })).events);
  const stateOf = async () => (await h.engine.getRun(run.id)).nodeStates.inventory.status;
  const status = await stateOf();
  assert.equal(await h.groomingHost.runBlocker(companyId, run), null);

  h.host.removeActivation();
  await assert.rejects(d.submit('inventory', people.le, { audit_scope: auditScope(run.input.grooming_request) }), /grooming_activation_missing/);
  assert.equal(await stateOf(), status, 'a refused transition leaves the run as it was');
  assert.deepEqual((await h.services().groomingLedger.read({ projectId })).events, ledgerBefore, 'and the ledger as it was');
  assert.equal((await h.groomingHost.runBlocker(companyId, await h.engine.getRun(run.id))).code, 'grooming_activation_missing');
  // Recovery validation reports the inactive capability instead of passing the run.
  const stopped = await h.hostApi().validateRun({ run: await h.engine.getRun(run.id), decisions: await h.engine.listDecisions({ runId: run.id }) });
  assert.equal(stopped.valid, false);
  assert.ok(stopped.issues.some(issue => issue.code === 'grooming-capability-inactive' && /docs\/grooming-activation\.md/.test(issue.action)));
  // Ordinary work in the same company is not held.
  assert.ok((await ordinaryTriage(h)).id);

  h.host.setActivation();
  const resumed = await h.hostApi().validateRun({ run: await h.engine.getRun(run.id), decisions: await h.engine.listDecisions({ runId: run.id }) });
  assert.equal(resumed.issues.some(issue => issue.code === 'grooming-capability-inactive'), false);
  await d.submit('inventory', people.le, { audit_scope: auditScope(run.input.grooming_request) });
  assert.notEqual(await stateOf(), status);
});

test('a lapsed activation holds automatic dispatch, resume and retry of grooming work only', async () => {
  const h = await groomingHarness();
  const run = await startGrooming(h, { request: auditOnly() });
  const triage = await ordinaryTriage(h);
  const calls = [];
  const inner = { dispatchReady: async (...args) => { calls.push(['ready', args[2]]); return ['ready']; },
    dispatchAfterCommit: async (...args) => { calls.push(['commit', args[2]]); return ['commit']; },
    retryNode: async (_company, _engine, input) => { calls.push(['retry', input.runId]); return { retried: true }; }, currentDispatches: () => 'kept' };
  const warnings = [];
  const gate = createGroomingActivationGate({ runBlocker: (company, target) => h.groomingHost.runBlocker(company, target),
    blockedError: (code, reason) => new GroomingBlocked(code, reason), warn: (message, fields) => warnings.push([message, fields.code]) });
  const dispatch = gate.wrapDispatch(inner);
  const engine = { getRun: id => h.engine.getRun(id) };

  assert.deepEqual(await dispatch.dispatchAfterCommit(companyId, engine, run.id, {}), ['commit']);
  assert.equal(dispatch.currentDispatches(), 'kept');
  h.host.removeActivation();
  calls.length = 0;
  for (const method of ['dispatchAfterCommit', 'dispatchReady']) {
    assert.deepEqual(await dispatch[method](companyId, engine, run.id, {}), [{ runId: run.id, status: 'grooming_inactive', code: 'grooming_activation_missing',
      reason: (await h.groomingHost.runBlocker(companyId, run)).reason }]);
  }
  await assert.rejects(dispatch.retryNode(companyId, engine, { runId: run.id }), error => error.code === 'grooming_activation_missing');
  await assert.rejects(gate.assertRunActive(companyId, await h.engine.getRun(run.id)), /grooming_activation_missing/);
  assert.deepEqual(calls, [], 'no agent is woken for held grooming work');
  assert.equal(warnings.length, 2);
  // An ordinary run, an unknown run and a missing run pass straight through.
  assert.deepEqual(await dispatch.dispatchAfterCommit(companyId, engine, triage.id, {}), ['commit']);
  assert.deepEqual(await dispatch.dispatchReady(companyId, { getRun: async () => null }, 'gone', {}), ['ready']);
  assert.deepEqual(await dispatch.retryNode(companyId, engine, { runId: triage.id }), { retried: true });
  // A host that cannot decide holds the work instead of letting it through.
  const unresolved = createGroomingActivationGate({ runBlocker: async () => { throw new Error('database unavailable'); }, blockedError: (code, reason) => new GroomingBlocked(code, reason) });
  assert.equal((await unresolved.wrapDispatch(inner).dispatchAfterCommit(companyId, engine, run.id, {}))[0].code, 'grooming_activation_unresolved');

  h.host.setActivation();
  assert.deepEqual(await dispatch.dispatchAfterCommit(companyId, engine, run.id, {}), ['commit']);
  assert.deepEqual(await dispatch.retryNode(companyId, engine, { runId: run.id }), { retried: true });
});

// ---- Architecture offers and the scheduler ---------------------------------------------------------

async function finishRun(h, runId, status) {
  const state = await h.store.read();
  state.runs[runId].status = status;
  state.revision += 1;
  await h.store.write(state, state.revision - 1);
}

async function seedArchitectureRun(h) {
  const state = await h.store.read();
  const template = Object.values(state.runs)[0];
  const graph = h.pack.graphs.find(g => g.id === 'architecture-improvement');
  const id = 'arch-run-1';
  const at = new Date(Date.now() - 3_600_000).toISOString();
  state.runs[id] = { ...structuredClone(template), id, graph, status: 'completed', completedAt: at, updatedAt: at, startedBy: people.owner,
    input: { paperclipCompanyId: companyId, paperclipIssueId: 'issue-architecture', projectId },
    nodeStates: { 'architecture-work-authorized': { status: 'completed', attempts: [] }, 'authorize-tech-debt': { status: 'completed', attempts: [{ decisionId: 'decision-arch' }] } } };
  state.revision += 1;
  await h.store.write(state, state.revision - 1);
  return id;
}

test('without the offer capability a finished architecture review records and shows no offer, and the scheduler stays quiet', async () => {
  const h = await groomingHarness({ activation: ['grooming-audit'] });
  const earlier = await startGrooming(h, { request: auditOnly() });
  const archId = await seedArchitectureRun(h);
  const writes = h.host.db.statements.length;
  assert.equal(await h.groomingHost.recordCompletion(companyId, archId), null);
  assert.deepEqual(await h.groomingHost.reconcileCompletions(companyId), []);
  assert.deepEqual(await h.groomingHost.listOffers(companyId, projectId), []);
  assert.equal(h.host.db.statements.slice(writes).some(sql => /INSERT|UPDATE/.test(sql)), false, 'no ledger write');
  assert.equal((await h.groomingHost.blocker(companyId, ['architecture-grooming-offer'])).code, 'grooming_capability_not_activated');
  const answer = { choice: 'start-full', answerId: 'answer-1', baselineSha: BASE };
  await assert.rejects(h.groomingHost.answerOffer({ companyId, actor: people.owner, hostActor: people.owner, projectId, offerId: 'any', answer }), /grooming_capability_not_activated/);
  assert.equal((await h.groomingHost.resolveCapabilities(companyId))['architecture-grooming-offer'].enabled, false);

  h.host.setActivation();
  const offer = await h.groomingHost.recordCompletion(companyId, archId);
  assert.ok(offer?.offerId);
  await finishRun(h, earlier.id, 'cancelled');
  // An interrupted start leaves a claimed offer and a due reminder.
  h.control.failStart = 'Paperclip issue service unavailable';
  await assert.rejects(h.groomingHost.answerOffer({ companyId, actor: people.owner, hostActor: people.owner, projectId, offerId: offer.offerId, answer }), /service unavailable/);
  assert.ok((await h.groomingHost.ledgerView(companyId, projectId)).due.some(item => item.kind === 'architecture-offer-start'));

  h.host.removeActivation();
  assert.deepEqual(await h.groomingHost.listOffers(companyId, projectId), [], 'offers that cannot be answered are not shown');
  await assert.rejects(h.groomingHost.answerOffer({ companyId, actor: people.owner, hostActor: people.owner, projectId, offerId: offer.offerId, answer }), /grooming_activation_missing/);
  assert.deepEqual(await h.groomingHost.remindDue(companyId), []);
  await h.groomingHost.tick();
  assert.equal(h.host.comments.length, 0, 'the scheduler writes nothing for an inactive company');
  assert.equal((await h.groomingHost.ledgerView(companyId, projectId)).offers[offer.offerId].status, 'starting', 'the ledger keeps the claim');

  h.host.setActivation(['grooming-audit']);
  await h.groomingHost.tick();
  assert.equal(h.host.comments.length, 0, 'offer reminders need the offer capability');
  h.host.setActivation();
  await h.groomingHost.tick();
  assert.equal(h.host.comments.filter(c => /was interrupted/.test(c.body)).length, 1, 'the reminder is sent once the activation returns');
  const resumed = await h.groomingHost.answerOffer({ companyId, actor: people.owner, hostActor: people.owner, projectId, offerId: offer.offerId, answer });
  assert.equal(resumed.status, 'started');
});

// ---- Direct commands ------------------------------------------------------------------------------

test('commands that write need their capabilities; read-only commands and an unknown command are handled by default-deny', async () => {
  const h = await groomingHarness({ activation: false });
  const need = (operation, payload = {}) => h.groomingHost.assertOperation(companyId, operation, payload);
  for (const operation of ['grooming-capabilities', 'grooming-activation-draft', 'grooming-offers', 'grooming-ledger', 'grooming-inspect', 'grooming-due', 'grooming-merge-check'])
    await need(operation);
  for (const operation of ['grooming-record', 'grooming-settings-decision', 'grooming-pe-review', 'grooming-offer-answer', 'grooming-reconcile-offers', 'grooming-future-write'])
    await assert.rejects(need(operation), /grooming_activation_missing/, operation);

  h.host.setActivation(['grooming-audit']);
  await need('grooming-record', { events: [{ type: 'observation' }] });
  await need('grooming-settings-decision');
  await need('grooming-future-write');
  await assert.rejects(need('grooming-record', { events: [{ type: 'observation' }, { type: 'delivery' }] }), /grooming_capability_not_activated/);
  await assert.rejects(need('grooming-record', { events: [{ type: 'prevention-status' }] }), /grooming_capability_not_activated/);
  await assert.rejects(need('grooming-pe-review'), /grooming_capability_not_activated/);
  await assert.rejects(need('grooming-offer-answer'), /grooming_capability_not_activated/);

  h.host.setActivation(['grooming-audit', 'grooming-remediation']);
  await need('grooming-record', { events: [{ type: 'delivery' }] });
  await assert.rejects(need('grooming-pe-review'), /downstream-grooming-enforcement is not active/);
  h.host.setActivation();
  await need('grooming-pe-review');
  await need('grooming-offer-answer');
  // The host entry points check again, so a caller that skips the command layer is refused too.
  h.host.removeActivation();
  const at = new Date().toISOString();
  await assert.rejects(h.groomingHost.recordEvents({ companyId, actor: people.le, projectId, expectedRevision: 0, events: [{ type: 'observation', eventId: 'o-1', at }] }), /grooming_activation_missing/);
  await assert.rejects(h.groomingHost.recordSettingsDecision({ companyId, actor: people.pe, projectId, change: {}, role: 'pe', outcome: 'approve', reason: 'r', idempotencyKey: 'k' }), /grooming_activation_missing/);
  await assert.rejects(h.groomingHost.recordPeReview({ companyId, actor: people.pe, runId: 'run', outcome: 'approve', evidenceRef: 'e', reason: 'r', idempotencyKey: 'k' }), /grooming_activation_missing/);
  // Reads stay available while grooming is off.
  assert.equal((await h.groomingHost.ledgerView(companyId, projectId)).projectId, projectId);
  assert.equal((await h.groomingHost.capabilityReport(companyId)).active, false);
});

// ---- Delivery: G5, the merge write and PR bindings --------------------------------------------------

const prHead = { repository, pullNumber: 7, headSha: HEAD, version: HEAD };
const verificationStart = (h, handoff, { key = 'verify-1', pr = prHead } = {}) => h.engine.startRun({ packId: h.pack.id, packVersion: h.pack.version,
  graphId: 'verification', actor: people.owner, mode: 'manual', idempotencyKey: key,
  input: { ...(handoff && { grooming_handoff: handoff }), pr_head: pr, contract_pins: ['product', 'technical'].map(section => ({ contractId: 'C-' + section, section, commit: BASE })),
    verification_scope: { expectedScenarios: ['BDD-1'], dimensions: [] }, paperclipCompanyId: companyId, paperclipIssueId: 'issue-verify-' + key, projectId } });

async function seedVerification(h, runId) {
  const state = await h.store.read();
  const run = state.runs[runId];
  const ref = { kind: 'merge_context', id: 'merge-context', version: 'v-low' };
  const output = { adlcProductMethods: { merge_context: { id: ref.id, version: ref.version, riskLevel: 'low', authorAgentId: 'agent-impl' } } };
  run.nodeStates['prepare-g5'] = { ...run.nodeStates['prepare-g5'], status: 'completed', artifacts: [ref], output, attempts: [{ actor: people.owner, artifacts: [ref], output }] };
  state.revision += 1;
  await h.store.write(state, state.revision - 1);
}
const guard = async (h, runId, stage, actor = null) => {
  const state = await h.store.read();
  return h.groomingHost.assertMergeAllowed({ companyId, run: state.runs[runId], state, stage, actor });
};

test('grooming work cannot merge or slip its binding while the activation is off, and ordinary merges are unaffected', async () => {
  const h = await groomingHarness();
  const ctx = await toHandoff(h);
  const handoff = ctx.units[0].handoff;
  const run = await verificationStart(h, handoff);
  await seedVerification(h, run.id);
  await h.groomingHost.recordPeReview({ companyId, actor: people.pe2, runId: run.id, outcome: 'approve', evidenceRef: 'review://exact', reason: 'Reviewed the exact head', idempotencyKey: 'pe-1' });
  assert.equal((await guard(h, run.id, 'g5', people.owner)).path, 'exact');

  h.host.removeActivation();
  // Neither G5 nor the merge write passes, and the work is not treated as ordinary.
  for (const stage of ['g5', 'merge-write']) await assert.rejects(guard(h, run.id, stage, people.owner), error => error.code === 'grooming-merge-blocked' && /grooming_activation_missing/.test(error.message));
  await assert.rejects(h.groomingHost.recordPeReview({ companyId, actor: people.pe2, runId: run.id, outcome: 'revoke', reason: 'r', idempotencyKey: 'pe-2' }), /grooming_activation_missing/);
  // A pull request that grooming bound cannot start again without its handoff, even with grooming off.
  await assert.rejects(verificationStart(h, undefined, { key: 'verify-unbound' }), /handoff|bound|binding/i);
  // Delegated grants are never available without the activation.
  assert.equal(await h.groomingHost.delegationAllowed(companyId, projectId), false);

  // Work that never touched grooming merges as before: no origin, no activation needed.
  const other = await verificationStart(h, undefined, { key: 'verify-ordinary', pr: { ...prHead, pullNumber: 8 } });
  assert.equal(await guard(h, other.id, 'g5', people.owner), null);
  assert.equal(await guard(h, other.id, 'merge-write'), null);

  h.host.setActivation();
  assert.equal((await guard(h, run.id, 'merge-write', people.owner)).path, 'exact');
});

// ---- Operator configuration and help ---------------------------------------------------------------

test('the operator gets a documented configuration entry, a status report and next steps', async () => {
  const h = await groomingHarness({ activation: false });
  const report = await h.groomingHost.capabilityReport(companyId);
  assert.equal(report.statement, EXPERIMENT_STATEMENT);
  assert.equal(report.activation.path, 'codebaseGrooming.activation');
  assert.ok(report.help.some(line => /grooming-activation-draft/.test(line)));
  assert.ok(report.help.some(line => /revoke/i.test(line) && /codebaseGrooming\.activation/.test(line)));
  assert.ok(report.help.some(line => /upgrade/i.test(line)));
  assert.equal(report.support['downstream-grooming-enforcement'].enabled, true);
  const closed = await groomingHarness({ providers: [] });
  assert.match((await closed.groomingHost.capabilityReport(companyId)).capabilities['downstream-grooming-enforcement'].reason, /grooming-observation evidence provider/);

  h.host.setActivation(activationDocument({ capabilities: ['grooming-audit'] }));
  const on = await h.groomingHost.capabilityReport(companyId);
  assert.deepEqual([on.active, on.level, on.activation.configured, on.activation.problem, on.activation.acknowledgedBy, on.activation.scope],
    [true, 'experimental', true, null, acknowledgedBy, companyId]);
  assert.deepEqual(on.activation.capabilities, { 'grooming-audit': { enabled: true, level: 'experimental', version: '0.1.0' } });
  assert.deepEqual(on.status['grooming-audit'], { active: true, level: 'experimental', version: '0.1.0', experimental: true });
  assert.equal(on.status['grooming-remediation'].active, false);

  // Saved configuration is checked for shape when the operator saves it; the policy checks the rest on every use.
  assert.deepEqual(groomingActivationConfigErrors({}), []);
  assert.deepEqual(groomingActivationConfigErrors({ codebaseGrooming: { maintenanceAdmission: true, activation: activationDocument() } }), []);
  assert.deepEqual(groomingActivationConfigErrors({ codebaseGrooming: { activation: { ...activationDocument(), kind: 'x' } } }), ['grooming-activation-invalid']);
  assert.deepEqual(groomingActivationConfigErrors({ codebaseGrooming: { activation: { ...activationDocument(), scope: {} } } }), ['grooming-activation-invalid']);
  assert.deepEqual(groomingActivationConfigErrors({ codebaseGrooming: { activation: { ...activationDocument(), capabilities: { 'grooming-audit': { level: 'maximum' } } } } }), ['grooming-activation-invalid']);
  assert.deepEqual(groomingActivationConfigErrors({ codebaseGrooming: { maintenanceAdmission: 'yes' } }), ['grooming-config-invalid']);
  assert.deepEqual(groomingActivationConfigErrors({ codebaseGrooming: [] }), ['grooming-config-invalid']);
  const { default: manifest } = await import('../../src/plugin/manifest.mjs');
  const schema = manifest.instanceConfigSchema.properties.codebaseGrooming.properties.activation;
  assert.deepEqual(schema.required, ['kind', 'version', 'scope', 'host', 'pack', 'acknowledgement', 'capabilities']);
  assert.match(schema.description, /grooming-activation-draft/);
  assert.ok(manifest.tools.find(tool => tool.name === 'company-command').parametersSchema.properties.acknowledgedBy);
});
