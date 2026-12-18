import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OBSERVATION_PURPOSES } from '../../src/plugin/grooming-closure-observation.mjs';
import { patternScanAdapter, validateRule } from '../../src/plugin/grooming-prevention-scan.mjs';
import { companyId, projectId, repository, people, groomingHarness, digest } from '../helpers/grooming-harness.mjs';
import { attestingProvider } from '../helpers/grooming-closure.mjs';

// The lint prevention lifecycle on Graph: an authenticated LE proposal, an authenticated PE
// approval bound to the accepted handoff, provider-observed install, CI controls and scan,
// and an independent PE acceptance. The handoff and PR binding are the workflow's own ledger
// events, seeded through the same host service the kernel writes them with.

const at = seconds => new Date(Date.now() + seconds * 1000).toISOString();
const RULE = 'no-legacy-fetch';
const rule = JSON.stringify({ kind: 'polyforge-pattern-rule', version: 1, ruleId: RULE, forbidCall: { module: 'legacy-sdk', method: 'fetchAll' } });
const bad = "import legacy from 'legacy-sdk';\nlegacy.fetchAll();\n";
const good = "import legacy from 'legacy-sdk';\nlegacy.fetch();\n";
const files = [
  { path: 'lint/rules/' + RULE + '.json', role: 'rule', content: rule }, { path: 'fixtures/bad.mjs', role: 'fixture', content: bad },
  { path: 'fixtures/good.mjs', role: 'fixture', content: good }, { path: '.lintrc.json', role: 'config', content: '{"rules":["' + RULE + '"]}' },
  { path: '.github/workflows/lint.yml', role: 'ci', content: 'name: lint' },
].map(({ content, ...file }) => ({ ...file, digest: digest(content) }));
const MERGE = 'b'.repeat(40), HEAD = 'c'.repeat(40);
const SUBJECT = 'sha256:' + '1'.repeat(64);
const PROPOSALS = 'sha256:' + '2'.repeat(64);

const proposal = (overrides = {}) => ({ kind: 'prevention-proposal', version: 1, projectId, repository, ruleId: RULE, patternId: 'p-legacy-fetch',
  findingIds: ['H-01', 'H-02', 'H-03'], standardRef: 'standards/no-legacy-sdk', ruleKind: 'generated-rule', risk: 'low', humanPeReviewRequired: false,
  proposalsDigest: PROPOSALS, preparedAt: at(-300), scanner: { adapter: 'polyforge-pattern-scan' }, ci: { checkName: 'lint', branch: 'main' },
  exemptions: { requireOwner: true, requireExpiry: true, maxDays: 30 }, rollback: { viable: true, owner: 'le', steps: ['revert the install commit'] },
  files, samples: { violating: [{ id: 'bad', path: 'fixtures/bad.mjs', content: bad, expect: [{ ruleId: RULE, line: 2 }] }],
    correct: [{ id: 'good', path: 'fixtures/good.mjs', content: good }] }, ...overrides });

const rev = async h => (await h.services().groomingLedger.read({ projectId })).revision;
const ledger = async h => h.services().groomingLedger.read({ projectId });
const record = async (h, actor, events, extra = {}) => h.groomingHost.recordEvents({ companyId, actor, projectId, events, expectedRevision: await rev(h), ...extra });
const transition = (name, evidence, when) => ({ type: 'prevention-status', ruleId: RULE, transition: name, evidence, at: when });

/** The host's own handoff and PR binding events for the approved prevention batch. */
async function seedDelivery(h, { risk = 'low', humanPeReviewRequired = false, decisions = [{ id: 'd1:B-prev', subjectDigest: SUBJECT, expiresAt: at(86_400) }] } = {}) {
  await h.services().groomingLedger.append({ projectId }, [
    { type: 'handoff', eventId: 'handoff:work-1', at: at(-200), workRef: 'work-1', record: { batchId: 'B-prev', destination: 'verification', starterRole: 'human-owner',
      workItem: 'TICKET-1', prevention: { rules: [{ patternId: 'p-legacy-fetch', ruleId: RULE }], proposalsDigest: PROPOSALS, humanPeReviewRequired, risk, decisions } } },
    { type: 'pr-binding', eventId: 'pr-binding:org/shop#9', at: at(-190), record: { repository, pullNumber: 9, workRef: 'work-1', memberId: 'B-prev',
      handoffId: 'handoff-1', sourceRunId: 'run-1', projectId, boundByRun: 'run-v' } },
  ], await rev(h));
}

const proposeAndApprove = async (h, { proposalOverrides, approvalOverrides, approver = people.pe } = {}) => {
  const proposed = await record(h, people.le, [{ type: 'prevention-proposal', ruleId: RULE, proposal: proposal(proposalOverrides), at: at(-250) }]);
  const evidence = { proposalDecisionId: proposed.proposals[0].id, workRef: 'work-1', batchId: 'B-prev', approvalSubjectDigest: SUBJECT, peRisk: 'low', ...approvalOverrides };
  return { proposed, evidence, result: await record(h, approver, [transition('approve', evidence, at(-100))]) };
};

const installAnswer = overrides => () => ({ merged: true, mergeCommitSha: MERGE, mergedAt: at(-90), observedAt: at(-80), evidenceRef: 'github:pull/9',
  installedBy: { id: 'agent-impl', executionId: 'exec-impl' }, files: files.map(({ path, digest: d }) => ({ path, digest: d })),
  headSha: HEAD, mergeCommitOnHead: true, headFiles: files.map(({ path, digest: d }) => ({ path, digest: d })), ...overrides });
const ciAnswer = overrides => () => ({ installCommitSha: MERGE, checkName: 'lint', evidenceRef: 'ci://lint', observedAt: at(-70),
  protection: { branch: 'main', requiredChecks: ['lint'], enforceAdmins: true, bypassActors: [] },
  runs: { block: { runId: 'run-block', headSha: '1'.repeat(40), conclusion: 'failure', mergeBlocked: true, diagnostics: [{ ruleId: RULE, path: 'fixtures/bad.mjs', line: 2 }] },
    pass: { runId: 'run-pass', headSha: '2'.repeat(40), conclusion: 'success', mergeBlocked: false, diagnostics: [] },
    exempt: { runId: 'run-exempt', headSha: '3'.repeat(40), conclusion: 'success', exemptionId: 'ex-1', owner: 'team-a', grantedAt: at(-75), expiresAt: at(86_400 * 7) },
    rollback: { runId: 'run-rollback', headSha: '4'.repeat(40), conclusion: 'success', revertedCommitSha: MERGE } }, ...overrides });
const scanAnswer = overrides => () => ({ installCommitSha: MERGE, adapter: { id: 'polyforge-pattern-scan' }, ruleConfigDigest: files[0].digest, evidenceRef: 'scan://1',
  observedAt: at(-60), ruleText: rule,
  results: { violating: [{ id: 'bad', diagnostics: [{ ruleId: RULE, path: 'fixtures/bad.mjs', line: 2 }] }], correct: [{ id: 'good', diagnostics: [] }] },
  baseline: { scope: ['src'], filesScanned: 12, unexpected: 0, evidenceRef: 'baseline://1' }, ...overrides });
const checks = { approved: true, installed: true, ciBlocks: true, violationHit: true, correctClean: true, exemptionControl: true, rollbackControl: true };

async function through(h, provider, { upto = 'accept' } = {}) {
  await seedDelivery(h);
  await proposeAndApprove(h);
  provider.answers[OBSERVATION_PURPOSES.preventionInstall] = installAnswer();
  provider.answers[OBSERVATION_PURPOSES.preventionCi] = ciAnswer();
  provider.answers[OBSERVATION_PURPOSES.preventionScan] = scanAnswer();
  const steps = [['install', { pullNumber: 9 }, -85, people.le], ['ci-verify', {}, -65, people.le], ['validate', {}, -55, people.le],
    ['accept', { checks, evidenceRef: 'review://acceptance' }, -10, people.pe2]];
  for (const [name, evidence, when, actor] of steps) {
    await record(h, actor, [transition(name, evidence, at(when))]);
    if (name === upto) break;
  }
}

test('the reference scanner proves a rule on its own samples and ignores lookalikes', () => {
  const adapter = patternScanAdapter;
  const result = validateRule({ adapter, ruleText: rule, violating: [{ id: 'bad', path: 'bad.mjs', content: bad, expect: [{ ruleId: RULE, line: 2 }] }],
    correct: [{ id: 'good', path: 'good.mjs', content: good }, { id: 'comment', path: 'c.mjs', content: "import legacy from 'legacy-sdk';\n// legacy.fetchAll()\nconst s = 'legacy.fetchAll()';\n" },
      { id: 'other', path: 'o.mjs', content: 'class A { fetchAll() {} }\nnew A().fetchAll();\n' }] });
  assert.equal(result.passed, true);
  assert.equal(validateRule({ adapter, ruleText: rule, violating: [{ id: 'bad', path: 'bad.mjs', content: good, expect: [{ ruleId: RULE, line: 2 }] }],
    correct: [{ id: 'good', path: 'good.mjs', content: good }] }).passed, false);
});

test('an LE proposal and an independent PE approval bind the accepted handoff before anything installs', async () => {
  const h = await groomingHarness({ provider: attestingProvider() });
  await seedDelivery(h);
  await assert.rejects(record(h, people.pe, [{ type: 'prevention-proposal', ruleId: RULE, proposal: proposal(), at: at(-250) }]), /Only the authenticated LE records a prevention proposal/);
  await assert.rejects(record(h, people.le, [{ type: 'prevention-proposal', ruleId: RULE, proposal: proposal({ rollback: { viable: false } }), at: at(-250) }]), /viable rollback/);
  await assert.rejects(record(h, people.le, [{ type: 'prevention-proposal', ruleId: RULE, proposal: proposal({ autofix: true }), at: at(-250) }]), /no autofix or ambiguity/);
  const proposed = await record(h, people.le, [{ type: 'prevention-proposal', ruleId: RULE, proposal: proposal(), at: at(-250) }]);
  assert.equal(proposed.proposals.length, 1);
  // A proposal is a Core decision, not a ledger event, and no status exists yet.
  assert.equal((await ledger(h)).events.some(e => e.type === 'prevention-status'), false);
  const evidence = { proposalDecisionId: proposed.proposals[0].id, workRef: 'work-1', batchId: 'B-prev', approvalSubjectDigest: SUBJECT, peRisk: 'low' };
  await assert.rejects(record(h, people.le, [transition('approve', evidence, at(-100))]), /Only an authenticated PE approves/);
  await assert.rejects(record(h, people.pe, [transition('approve', { ...evidence, approvalSubjectDigest: 'sha256:' + '9'.repeat(64) }, at(-100))]), /does not authorize this rule/);
  await assert.rejects(record(h, people.pe, [transition('approve', { ...evidence, proposalDecisionId: 'unknown' }, at(-100))]), /not a current LE proposal/);
  await assert.rejects(record(h, people.pe, [transition('approve', { ...evidence, workRef: 'other-work' }, at(-100))]), /does not authorize this rule/);
  await assert.rejects(record(h, people.pe, [transition('install', { pullNumber: 9 }, at(-90))]), /install cannot follow a rule with no verified lifecycle/);
  const approved = await record(h, people.pe, [transition('approve', evidence, at(-100))]);
  assert.equal(approved.appended.length, 1);
  const state = (await h.groomingHost.ledgerView(companyId, projectId)).prevention[RULE];
  assert.equal(state.status, 'approved');
  assert.equal(state.active, false);
  assert.deepEqual((await record(h, people.pe, [transition('approve', evidence, at(-100))])).appended, []);
});

test('a high-risk rule needs a human PE and an LE cannot approve its own proposal', async () => {
  const h = await groomingHarness({ provider: attestingProvider() });
  await seedDelivery(h, { risk: 'high', humanPeReviewRequired: false, decisions: [
    { id: 'd1:B-prev', subjectDigest: SUBJECT, expiresAt: at(86_400) }, { id: 'd2:B-prev', subjectDigest: SUBJECT, expiresAt: at(86_400) }] });
  const proposed = await record(h, people.le, [{ type: 'prevention-proposal', ruleId: RULE, proposal: proposal({ risk: 'high' }), at: at(-250) }]);
  const evidence = { proposalDecisionId: proposed.proposals[0].id, workRef: 'work-1', batchId: 'B-prev', approvalSubjectDigest: SUBJECT, peRisk: 'low' };
  await assert.rejects(record(h, people.pe, [transition('approve', evidence, at(-100))]), /needs a human PE/);
  await assert.rejects(record(h, { ...people.hpe, id: people.le.id }, [transition('approve', evidence, at(-100))]), /independent of the proposer/);
  assert.equal((await record(h, people.hpe, [transition('approve', evidence, at(-100))])).appended.length, 1);
});

test('install, CI controls and scan are observed and never taken from the caller', async () => {
  const provider = attestingProvider();
  const h = await groomingHarness({ provider });
  await seedDelivery(h);
  await proposeAndApprove(h);
  await assert.rejects(record(h, people.le, [transition('install', { pullNumber: 9 }, at(-90))]), /install of no-legacy-fetch is unobserved/);
  await assert.rejects(record(h, people.le, [transition('install', { pullNumber: 9, merged: true, mergeCommitSha: MERGE }, at(-90))]), /unobserved/);
  await assert.rejects(record(h, people.le, [transition('install', { pullNumber: 10 }, at(-90))]), /not bound to the approved delivery/);
  provider.answers[OBSERVATION_PURPOSES.preventionInstall] = installAnswer({ files: files.slice(1).map(({ path, digest: d }) => ({ path, digest: d })) });
  await assert.rejects(record(h, people.le, [transition('install', { pullNumber: 9 }, at(-90))]), /installed files must be exactly the approved/);
  provider.answers[OBSERVATION_PURPOSES.preventionInstall] = installAnswer({ mergeCommitOnHead: false });
  await assert.rejects(record(h, people.le, [transition('install', { pullNumber: 9 }, at(-90))]), /part of the default branch history/);
  provider.answers[OBSERVATION_PURPOSES.preventionInstall] = installAnswer({ installedBy: { id: people.pe.id, executionId: 'exec-x' } });
  await assert.rejects(record(h, people.le, [transition('install', { pullNumber: 9 }, at(-90))]), /cannot be the author/);
  provider.answers[OBSERVATION_PURPOSES.preventionInstall] = installAnswer();
  await assert.rejects(record(h, people.le, [transition('ci-verify', {}, at(-65))]), /ci-verify cannot follow approved/);
  await record(h, people.le, [transition('install', { pullNumber: 9 }, at(-85))]);
  assert.equal((await h.groomingHost.ledgerView(companyId, projectId)).prevention[RULE].status, 'installed');
  // Another rule cannot reuse the same merge and commit.
  const stored = (await ledger(h)).events.find(e => e.record?.transition === 'install');
  assert.ok(stored.record.evidenceIds.includes('commit:' + MERGE));

  const ciCases = [
    [{ protection: { branch: 'main', requiredChecks: ['lint'], enforceAdmins: false, bypassActors: [] } }, /required on main for everyone/],
    [{ protection: { branch: 'main', requiredChecks: ['lint'], enforceAdmins: true, bypassActors: ['admin'] } }, /required on main for everyone/],
    [{ runs: { ...ciAnswer()().runs, block: { ...ciAnswer()().runs.block, mergeBlocked: false } } }, /fail and block the merge/],
    [{ runs: { ...ciAnswer()().runs, pass: { ...ciAnswer()().runs.pass, diagnostics: [{ ruleId: RULE, path: 'fixtures/good.mjs', line: 2 }] } } }, /pass the correct samples/],
    [{ runs: { ...ciAnswer()().runs, exempt: { ...ciAnswer()().runs.exempt, expiresAt: at(86_400 * 90) } } }, /within 30 days/],
    [{ runs: { ...ciAnswer()().runs, rollback: { ...ciAnswer()().runs.rollback, revertedCommitSha: HEAD } } }, /revert the installed commit/],
    [{ runs: { ...ciAnswer()().runs, pass: { ...ciAnswer()().runs.pass, runId: 'run-block' } } }, /own run/],
  ];
  for (const [overrides, pattern] of ciCases) {
    provider.answers[OBSERVATION_PURPOSES.preventionCi] = ciAnswer(overrides);
    await assert.rejects(record(h, people.le, [transition('ci-verify', {}, at(-65))]), pattern);
  }
  provider.answers[OBSERVATION_PURPOSES.preventionCi] = ciAnswer();
  await record(h, people.le, [transition('ci-verify', {}, at(-65))]);

  // The host re-runs the installed rule: a report cannot vouch for a rule that does not fire.
  provider.answers[OBSERVATION_PURPOSES.preventionScan] = scanAnswer({ ruleText: rule.replace('fetchAll', 'fetchEverything') });
  await assert.rejects(record(h, people.le, [transition('validate', {}, at(-55))]), /installed rule file so the host can re-run it/);
  const weak = JSON.stringify({ kind: 'polyforge-pattern-rule', version: 1, ruleId: RULE, forbidCall: { module: 'other-sdk', method: 'fetchAll' } });
  provider.answers[OBSERVATION_PURPOSES.preventionScan] = scanAnswer({ ruleText: weak });
  await assert.rejects(record(h, people.le, [transition('validate', {}, at(-55))]), /installed rule file so the host can re-run it/);
  provider.answers[OBSERVATION_PURPOSES.preventionScan] = scanAnswer({ results: { violating: [{ id: 'bad', diagnostics: [] }], correct: [{ id: 'good', diagnostics: [] }] } });
  await assert.rejects(record(h, people.le, [transition('validate', {}, at(-55))]), /must hit violating sample bad/);
  provider.answers[OBSERVATION_PURPOSES.preventionScan] = scanAnswer({ baseline: { scope: ['src'], filesScanned: 12, unexpected: 2, evidenceRef: 'baseline://1' } });
  await assert.rejects(record(h, people.le, [transition('validate', {}, at(-55))]), /unexpected match/);
  provider.answers[OBSERVATION_PURPOSES.preventionScan] = scanAnswer();
  await record(h, people.le, [transition('validate', {}, at(-55))]);
  assert.equal((await h.groomingHost.ledgerView(companyId, projectId)).prevention[RULE].status, 'validated');
  // Replaying the recorded evidence is a no-op, and a stage cannot be redone out of order.
  assert.deepEqual((await record(h, people.le, [transition('install', { pullNumber: 9 }, at(-85))])).appended, []);
  await assert.rejects(record(h, people.le, [transition('ci-verify', { skipped: true }, at(-64))]), /cannot follow validated/);
});

test('a rule becomes active only after independent acceptance, and rollback, exemptions and reopening are controlled', async () => {
  const provider = attestingProvider();
  const h = await groomingHarness({ provider });
  await through(h, provider, { upto: 'validate' });
  const accept = (actor, evidence = { checks, evidenceRef: 'review://acceptance' }, when = at(-10)) => record(h, actor, [transition('accept', evidence, when)]);
  await assert.rejects(accept(people.le), /Only an authenticated PE accepts/);
  await assert.rejects(accept(people.pe2, { checks: { ...checks, rollbackControl: false }, evidenceRef: 'review://acceptance' }), /must confirm each control/);
  await assert.rejects(accept({ ...people.pe2, id: people.le.id }), /independent of the proposer/);
  await assert.rejects(accept({ ...people.pe2, id: 'agent-impl' }), /independent of the proposer/);
  await assert.rejects(accept({ ...people.pe, executionId: 'exec-pe' }), /independent of the proposer, the approval and the installing author/);
  provider.answers[OBSERVATION_PURPOSES.preventionInstall] = installAnswer({ headFiles: files.slice(1).map(({ path, digest: d }) => ({ path, digest: d })) });
  await assert.rejects(accept(people.pe2), /unchanged at its head/);
  provider.answers[OBSERVATION_PURPOSES.preventionInstall] = installAnswer();
  assert.equal((await h.groomingHost.ledgerView(companyId, projectId)).prevention[RULE].active, false);
  assert.equal((await accept(people.pe2)).appended.length, 1);
  const view = (await h.groomingHost.ledgerView(companyId, projectId)).prevention[RULE];
  assert.equal(view.status, 'active');
  assert.equal(view.active, true);
  assert.equal(view.verified, true);
  assert.deepEqual((await accept(people.pe2)).appended, []);
  assert.deepEqual(await h.groomingHost.verifyPrevention({ companyId, projectId, ruleId: RULE }), { active: true, reasons: [] });

  // Exemptions need a PE, an owner and an expiry within the approved maximum.
  const exemption = (overrides = {}) => ({ type: 'exemption', eventId: 'exemption:ex-1:' + (overrides.expiresAt ?? 'a'), exemptionId: 'ex-1', at: at(-5), record: { ruleId: RULE, fingerprint: 'fp-1', owner: 'team-a',
    grantedAt: at(-5), expiresAt: at(86_400 * 7), ...overrides } });
  await assert.rejects(record(h, people.le, [exemption()]), /requires PE review/);
  await assert.rejects(record(h, people.pe, [exemption({ expiresAt: at(86_400 * 90) })]), /within 30 days/);
  await assert.rejects(record(h, people.pe, [exemption({ ruleId: 'unverified-rule' })]), /only to a rule whose installation was verified/);
  await record(h, people.pe, [exemption()]);
  assert.equal(Object.keys((await h.groomingHost.ledgerView(companyId, projectId)).exemptions).length, 1);

  // Reliance re-observes the install: edits at the head deactivate the rule for the caller.
  provider.answers[OBSERVATION_PURPOSES.preventionInstall] = installAnswer({ headFiles: files.slice(1).map(({ path, digest: d }) => ({ path, digest: d })) });
  const stale = await h.groomingHost.verifyPrevention({ companyId, projectId, ruleId: RULE });
  assert.equal(stale.active, false);
  assert.match(stale.reasons.join(' '), /unchanged at its head/);
  provider.answers[OBSERVATION_PURPOSES.preventionInstall] = installAnswer();

  // Rollback needs a PE and the named revert; the rule is no longer active and a new generation starts clean.
  await assert.rejects(record(h, people.le, [transition('rollback', { reason: 'false positives', owner: 'le', evidenceRef: 'incident://1', revertRef: 'git:revert' }, at(-3))]), /Only an authenticated PE records a prevention disposition/);
  await assert.rejects(record(h, people.pe, [transition('rollback', { reason: 'false positives', owner: 'le', evidenceRef: 'incident://1' }, at(-3))]), /names the revert/);
  await record(h, people.pe, [transition('rollback', { reason: 'false positives', owner: 'le', evidenceRef: 'incident://1', revertRef: 'git:revert' }, at(-3))]);
  const rolled = (await h.groomingHost.ledgerView(companyId, projectId)).prevention[RULE];
  assert.equal(rolled.status, 'rolled-back');
  assert.equal(rolled.active, false);
  assert.equal((await h.groomingHost.verifyPrevention({ companyId, projectId, ruleId: RULE })).active, false);
  await assert.rejects(accept(people.pe2, { checks, evidenceRef: 'review://again' }, at(-2)), /cannot follow rolled-back/);
  assert.deepEqual((await accept(people.pe2)).appended, [], 'the recorded acceptance replays as a no-op and does not reactivate the rule');
  assert.equal((await h.groomingHost.ledgerView(companyId, projectId)).prevention[RULE].status, 'rolled-back');
});
