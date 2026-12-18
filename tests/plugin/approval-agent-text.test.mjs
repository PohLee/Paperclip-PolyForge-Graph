import assert from 'node:assert/strict';
import test from 'node:test';
import { GraphEngine } from '../../src/core/index.mjs';
import { isOwnerText } from '../../src/core/approval-brief.mjs';
import { approvalExplanation, ownerOptions } from '../../src/plugin/approval-projection.mjs';
import { hostedGrant } from '../../src/plugin/sync-authorization.mjs';
import { syncGraphDecision } from '../../src/plugin/native-decisions.mjs';

const sha = '5489397b0c8e1f26d3a47b95ce60f1d2a8e3b4c7';
const hex = /\b[0-9a-f]{12,}\b/i;
const machine = `status_code=${sha} and passed = true in mergeContext`;
const notice = { en: /used internal codes or an unreadable format/, zh: /内部代码或无法读取的格式/ };
const text = (en, zh, locale) => (locale === 'zh' ? zh : en);

const graph = { id: 'flow', version: '1', start: 'review-step',
  nodes: [{ id: 'review-step', type: 'decision', role: 'owner', outcomes: ['accept', 'hold'] }, { id: 'done', type: 'end' }],
  edges: [{ from: 'review-step', to: 'done', when: ['accept', 'hold'] }] };
const waiting = { id: 'run-1', mode: 'manual', graph, pack: { decisionRules: [] },
  pendingHuman: { kind: 'decision', nodeId: 'review-step', escalationDecisionId: 'decision-1' } };
const gate = (extra) => approvalExplanation({ run: waiting, nodeId: 'review-step', requestId: 'decision-1',
  options: [{ id: 'accept' }, { id: 'hold' }], ...extra });

for (const locale of ['en', 'zh']) {
  test(`${locale}: an escalation reason and owner brief in machine wording leave the decision usable`, () => {
    const ownerBrief = { recommendation: `Approve ${sha}`, alternatives: ['Wait for review', 'status_code=2', true, 'Wait for review'],
      checksDone: 'CI passed', checksMissing: ['mergeContext', 'Load test'], affected: false,
      residualRisk: 'A rare export edge case', recovery: 'passed = true', extraField: { headSha: sha } };
    const { brief, summary, details } = gate({ locale, escalation: { id: 'decision-1', reason: machine,
      evidence: [{ kind: 'owner_brief', summary: JSON.stringify(ownerBrief) }] } });
    assert.match(brief.why, notice[locale]);
    assert.match(brief.recommendation, notice[locale]);
    assert.deepEqual(brief.alternatives.slice(0, 1), ['Wait for review']);
    assert.equal(brief.alternatives.length, 2);
    assert.match(brief.alternatives[1], notice[locale]);
    assert.equal(brief.checksDone.length, 1);
    assert.match(brief.checksDone[0], notice[locale]);
    assert.equal(brief.checksMissing[0], 'Load test');
    assert.match(brief.affected, notice[locale]);
    assert.equal(brief.residualRisk, 'A rare export edge case');
    assert.match(brief.recovery, notice[locale]);
    for (const row of [brief.why, brief.recommendation, ...brief.alternatives, ...brief.checksDone, ...brief.checksMissing])
      assert.ok(isOwnerText(row), row);
    assert.doesNotMatch(summary, hex);
    assert.doesNotMatch(summary, /status_code|mergeContext|passed = true/);
    // The rejected wording is kept for the supporting record.
    assert.match(details, /unusedAgentText = /);
    for (const raw of [sha, 'status_code=2', 'CI passed', 'mergeContext', 'extraField']) assert.ok(details.includes(raw), raw);
    assert.equal(brief.choices.length, 2);
  });

  test(`${locale}: an unreadable or duplicated owner brief is reported in the details, not as a failure`, () => {
    const entry = (summary) => ({ kind: 'owner_brief', summary });
    for (const evidence of [[entry('not json')], [entry('["a"]')], [entry('{"recommendation":"A"}'), entry('{"recommendation":"B"}')]]) {
      const { brief, details } = gate({ locale, escalation: { id: 'decision-1', reason: 'Plain words.', evidence } });
      assert.match(brief.recommendation, notice[locale]);
      assert.match(details, /unusedAgentText = /);
      assert.match(details, /owner_brief/);
    }
    // The same entry sent twice is one entry.
    const twice = gate({ locale, escalation: { id: 'decision-1', evidence: [entry('{"recommendation":"Approve it"}'),
      entry('{"recommendation":"Approve it"}')] } });
    assert.equal(twice.brief.recommendation, 'Approve it');
    assert.doesNotMatch(twice.details, /unusedAgentText/);
  });

  test(`${locale}: conflict labels in machine wording get a readable name and keep the original in the details`, () => {
    const run = { id: 'r', mode: 'manual', graph: { id: 'flow', version: '1', nodes: [], edges: [] }, pack: { decisionRules: [] } };
    const options = [{ id: 'follow-product', label: `positionId=${sha}` }, { id: sha.slice(0, 20), label: 'passed = true' },
      { id: 'tech', label: locale === 'zh' ? '按技术意见' : 'Follow the technical view' }];
    const { brief, summary, details } = approvalExplanation({ run, kind: 'conflict', nodeId: 'review', locale, options });
    assert.equal(brief.choices[0].label, 'follow product');
    assert.equal(brief.choices[1].label, text('Option 2', '选项 2', locale));
    assert.equal(brief.choices[2].label, options[2].label);
    assert.match(brief.choices[1].effect, text(/Records .Option 2. as your decision/, /选项 2/, locale));
    assert.ok(summary.includes(options[2].label));
    assert.doesNotMatch(summary, hex);
    assert.ok(details.includes(`positionId=${sha}`));
    assert.ok(details.includes('passed = true'));
    assert.equal(ownerOptions(options.slice(2), locale).options[0], options[2]);
  });
}

test('host copy stays strict: a machine-worded host effect is still rejected', () => {
  assert.throws(() => gate({ locale: 'en', options: [{ id: 'accept', effect: 'Sets mergeContext to true' }, { id: 'hold' }] }), /plain language/);
  assert.throws(() => approvalExplanation({ run: waiting, nodeId: `review-${sha}`, locale: 'en', options: [{ id: 'accept' }] }), /plain language/);
});

const owner = { id: 'owner', kind: 'human', roles: ['owner', 'human-owner'] };
async function escalated(nodeId, evidence, reason, locale = 'en') {
  const engine = new GraphEngine();
  await engine.registerPack({ id: 'adlc', version: '1', graphs: [{ ...graph, start: nodeId,
    nodes: [{ id: nodeId, type: 'decision', role: 'owner', outcomes: ['accept', 'hold'] }, { id: 'done', type: 'end' }],
    edges: [{ from: nodeId, to: 'done', when: ['accept', 'hold'] }] }],
    decisionRules: [{ type: nodeId, mode: 'manual', allowedKinds: ['human'], allowedRoles: ['owner'] }] });
  const { id: runId } = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'flow', actor: owner,
    input: { paperclipIssueId: 'issue', locale } });
  await engine.escalateNode({ runId, nodeId, actor: owner, reason, evidence });
  return { engine, runId };
}
const decided = async (engine, runId) => (await engine.listDecisions({ runId })).find((item) => item.status === 'decided' && item.outcome);
const answerOf = (choice) => ({ resolvedByUserId: 'owner',
  result: { answers: [{ questionId: 'choice', optionIds: [choice] }, { questionId: 'reason', text: 'Looks right' }] } });
const hostFor = (cards, locale, interactions = async () => cards) => ({ config: { get: async () => ({ ownerLocale: locale }) },
  issues: { listInteractions: interactions, askUserQuestions: async (_, spec) => {
    const card = { ...spec, id: 'card', status: 'pending' };
    cards.push(card);
    return card;
  } } });
const wiring = (engine, host, run) => ({ run, engine, host, companyId: 'test', config: {},
  control: { getSetup: async () => ({ organization: { board: { id: 'owner' } } }) }, trustedActor: async () => ({ actor: owner }), dispatchReady: async () => {} });

for (const locale of ['en', 'zh']) {
  test(`${locale}: a native card with machine-worded escalation text opens, and its answer is processed`, async () => {
    const evidence = [{ kind: 'owner_brief', summary: JSON.stringify({ recommendation: `Approve ${sha}`, checksDone: [true] }) },
      { kind: 'owner_brief', summary: 'second entry' }];
    const { engine, runId } = await escalated('review-step', evidence, machine, locale);
    const cards = [], host = hostFor(cards, locale);
    const paused = await engine.getRun(runId);
    const opened = await syncGraphDecision(wiring(engine, host, paused));
    assert.equal(opened[0].status, 'pending', JSON.stringify(opened));
    assert.equal(cards.length, 1);
    const description = cards[0].payload.questionSet.description;
    assert.match(description, notice[locale]);
    assert.doesNotMatch(description.slice(0, description.indexOf(text('Details', '详情', locale) + '\n')), hex);
    assert.ok(description.includes(sha));
    Object.assign(cards[0], answerOf('accept'), { status: 'answered' });
    const processed = await syncGraphDecision(wiring(engine, host, await engine.getRun(runId)));
    assert.equal(processed[0].syncError, null);
    assert.equal((await decided(engine, runId)).outcome, 'accept');
  });

  test(`${locale}: an existing answered card is still processed when a new explanation cannot be built`, async () => {
    // A node name made of a hash cannot be explained in plain language, but its answered card is still valid.
    const nodeId = `review-${sha.slice(0, 16)}`;
    const { engine, runId } = await escalated(nodeId, [], 'Needs the owner', locale);
    const card = { id: 'card', status: 'answered', ...answerOf('accept') };
    const cards = [], host = hostFor(cards, locale, async () => ({ find: () => card }));
    const processed = await syncGraphDecision(wiring(engine, host, await engine.getRun(runId)));
    assert.equal(processed[0].syncError, null, JSON.stringify(processed));
    assert.equal(cards.length, 0);
    assert.equal((await decided(engine, runId)).outcome, 'accept');
    // Without a card, nothing is opened and the gap is reported.
    const second = await escalated(nodeId, [], 'Needs the owner', locale);
    const none = await syncGraphDecision(wiring(second.engine, hostFor(cards, locale), await second.engine.getRun(second.runId)));
    assert.equal(none[0].status, 'explanation_incomplete');
    assert.match(none[0].syncError, /plain language/);
    assert.equal(cards.length, 0);
  });

  test(`${locale}: an answered card from a stale or unauthorized resolver is still rejected`, async () => {
    const nodeId = `review-${sha.slice(0, 16)}`;
    const { engine, runId } = await escalated(nodeId, [], 'Needs the owner', locale);
    const card = { id: 'card', status: 'answered', ...answerOf('accept') };
    const run = await engine.getRun(runId);
    const stranger = { ...wiring(engine, hostFor([], locale, async () => ({ find: () => card })), run),
      trustedActor: async () => ({ actor: { id: 'agent', kind: 'agent', roles: ['developer'] } }) };
    const result = await syncGraphDecision(stranger);
    assert.match(result[0].syncError, /human-owner/);
    assert.equal(await decided(engine, runId), undefined);
    const invalid = { id: 'card', status: 'answered', ...answerOf('not-an-outcome') };
    const bad = await syncGraphDecision(wiring(engine, hostFor([], locale, async () => ({ find: () => invalid })), run));
    assert.match(bad[0].syncError, /outcome is invalid/);
  });

  test(`${locale}: a conflict with machine-worded option labels opens a readable card and its answer is processed`, async () => {
    const run = { id: 'run-c', status: 'paused', mode: 'manual', input: { paperclipIssueId: 'issue', locale },
      graph: { id: 'flow', version: '1', nodes: [], edges: [] }, pack: { decisionRules: [] },
      conflicts: [{ id: 'conflict-1', status: 'waiting_human', nodeId: 'review', escalationDecisionId: 'e1',
        options: [{ id: 'follow-product', label: `positionId=${sha}` }, { id: sha.slice(0, 20), label: 'headSha = true' }] }] };
    const cards = [], calls = [];
    const engine = { getRun: async () => run, listDecisions: async () => [], resolveConflict: async (call) => calls.push(call) };
    const host = hostFor(cards, locale);
    const opened = await syncGraphDecision(wiring(engine, host, run));
    assert.equal(opened[0].status, 'pending', JSON.stringify(opened));
    const [{ payload }] = cards;
    const choices = payload.questionSet.questions[0].options;
    assert.deepEqual(choices.map((item) => item.id), ['follow-product', sha.slice(0, 20)]);
    for (const item of choices) assert.ok(isOwnerText(item.label), item.label);
    assert.equal(choices[1].label, text('Option 2', '选项 2', locale));
    assert.ok(payload.questionSet.description.includes(`positionId=${sha}`));
    Object.assign(cards[0], answerOf(sha.slice(0, 20)), { status: 'answered' });
    const processed = await syncGraphDecision(wiring(engine, host, run));
    assert.equal(processed[0].syncError, null, JSON.stringify(processed));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].outcome, sha.slice(0, 20));
  });
}

// A paused G5 whose owner may allow one later clean-sync merge.
const project = { repository: 'org/app', githubRepositoryId: 10, ownerId: 'owner', automationMode: 'assisted',
  syncApprovalEnabled: true, implementationMergeEnabled: true, implementationBranchSyncEnabled: true };
const base = 'a'.repeat(40), head = 'b'.repeat(40);
const output = (value) => ({ status: 'completed', attempts: [{ output: { adlcProductMethods: value } }] });
function g5Run() {
  const pins = [{ contractId: 'orders', commit: base }];
  return { id: 's', mode: 'manual', packId: 'adlc', packVersion: '1', graph: { id: 'verification', version: '0.1.12',
    nodes: [{ id: 'g5', type: 'decision', decisionType: 'implementation-merge-approval', outcomes: ['accept', 'hold'] }, { id: 'done', type: 'end' }],
    edges: [{ from: 'g5', to: 'done', when: ['accept', 'hold'] }] },
  pack: { decisionRules: [] },
  input: { paperclipCompanyId: 'company', paperclipIssueId: 'issue', projectId: 'project', verification_scope: { cases: ['orders'] },
    contract_pins: pins, pr_head: { repository: project.repository, pullNumber: 1, headSha: head } }, contract_pins: pins,
  nodeStates: { modernize: output({ modernize_report: { baseSha: base, headSha: head, baseBranch: 'main', mergeBaseSha: base, outcome: 'MODERNIZE' } }),
    'verify-head': output({ verification_manifest: { id: 'qa', version: '1', checkoutSha: head } }),
    'prepare-g5': output({ merge_context: { modelRisk: 'low', riskLevel: 'low', risk: { riskLevel: 'low', authorAgentId: 'author', neverAutoMerge: [], evidenceComplete: true } } }),
    g5: { status: 'completed', attempts: [{ decisionId: 'approval' }] } } };
}

for (const locale of ['en', 'zh']) {
  async function openScoped() {
    const source = g5Run();
    const escalation = { id: 'request', runId: 's', nodeId: 'g5', at: new Date().toISOString(), evidence: [] };
    const decisions = [escalation], cards = [];
    const engine = { listDecisions: async () => decisions, getRun: async () => source,
      resolveHumanGate: async (data) => decisions.push({ ...data, id: 'approval', supersedes: 'request', status: 'decided' }) };
    const host = { ...hostFor(cards, locale), config: { get: async () => ({ adlcProjects: { project: { ...project, ownerLocale: locale } } }) } };
    const args = wiring(engine, host, { ...source, status: 'paused',
      pendingHuman: { kind: 'decision', nodeId: 'g5', escalationDecisionId: 'request' } });
    const opened = await syncGraphDecision(args);
    assert.equal(cards.length, 1, JSON.stringify(opened));
    return { args, cards, decisions, source };
  }

  test(`${locale}: the scoped merge choice says what it approves and how it differs from an ordinary accept`, async () => {
    const { cards } = await openScoped();
    const { questionSet } = cards[0].payload;
    const scoped = questionSet.questions[0].options.find((item) => item.id === 'accept-clean-sync');
    const description = questionSet.description;
    for (const part of text(['Approve one merge', 'eligible documentation updates on main'],
      ['批准合并一次', '符合条件的文档更新'], locale)) assert.ok(scoped.label.includes(part), scoped.label);
    assert.match(scoped.label, /\d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    assert.ok(isOwnerText(scoped.label));
    for (const phrase of text(['Approves this exact version now', 'remain low risk', 'only documentation updates that do not overlap',
      'pass fresh checks', 'independent CTO approval', 'one merge in total'],
    ['现在批准当前版本', '仍属低风险', '与本次改动无关的文档', '重新通过全部检查', '独立的技术负责人批准',
      '总共只允许合并一次'], locale)) assert.ok(description.includes(phrase), phrase);
    // The ordinary choice is explicitly separate: it carries no later merge.
    assert.ok(description.includes(text('Approves only the current version. You decide again after any update from main.',
      '只批准当前版本。同步主干后需要你重新批准。', locale)));
    assert.ok(description.includes(text('No permission to change behavior', '不授权改变行为', locale)));
  });

  test(`${locale}: an answered scoped card records the grant and an answered ordinary accept records none`, async () => {
    const scoped = await openScoped();
    Object.assign(scoped.cards[0], answerOf('accept-clean-sync'), { status: 'answered' });
    const done = await syncGraphDecision(scoped.args);
    assert.equal(done[0].syncError, null, JSON.stringify(done));
    assert.ok(hostedGrant(scoped.source, scoped.decisions, project), 'the scoped choice delegates one later merge');
    const ordinary = await openScoped();
    Object.assign(ordinary.cards[0], answerOf('accept'), { status: 'answered' });
    const plain = await syncGraphDecision(ordinary.args);
    assert.equal(plain[0].syncError, null, JSON.stringify(plain));
    assert.equal(ordinary.decisions.at(-1).outcome, 'accept');
    assert.ok(!ordinary.decisions.at(-1).evidence.some((item) => item.kind === 'clean_sync_grant'));
    assert.equal(hostedGrant(ordinary.source, ordinary.decisions, project), null);
  });
}
