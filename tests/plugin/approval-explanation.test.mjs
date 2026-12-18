import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { pack as product } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import { pack as creative } from '../../../PolyForge-Stacks/shared/adlc-creative-team/index.mjs';
import { GraphEngine } from '../../src/core/index.mjs';
import { buildAttestationBrief, buildDecisionBrief, buildStatusNotice, isOwnerText,
  renderApprovalBrief } from '../../src/core/approval-brief.mjs';
import { approvalExplanation } from '../../src/plugin/approval-projection.mjs';
import { syncGraphDecision } from '../../src/plugin/native-decisions.mjs';
import { ownerCopy } from '../../src/plugin/owner-language.mjs';

const sha = '5489397b0c8e1f26d3a47b95ce60f1d2a8e3b4c7';
const hex = /\b[0-9a-f]{12,}\b/i;

function waitingRun(pack, graph, node, extra = {}) {
  return { id: 'run-7f3a9c1d2b4e5f60', mode: 'manual', pack, graph, status: 'paused',
    pendingHuman: { kind: 'decision', nodeId: node.id, escalationDecisionId: 'decision-1' }, ...extra };
}

for (const locale of ['en', 'zh']) for (const pack of [product, creative])
  test(`${pack.id} owner decisions explain themselves in plain ${locale}`, () => {
    for (const graph of pack.graphs) for (const node of graph.nodes) {
      if (node.type !== 'decision') continue;
      const ref = `${graph.id}@${graph.version}/${node.id}`;
      const { brief, summary, details } = approvalExplanation({ run: waitingRun(pack, graph, node), nodeId: node.id,
        options: node.outcomes.map(id => ({ id, label: id })), locale, requestId: 'decision-1' });
      assert.equal(brief.wording, 'catalog', ref);
      for (const text of [brief.title, brief.lead, brief.why, brief.missing, brief.ifDeclined, ...brief.notAuthorized,
        ...brief.choices.flatMap(choice => [choice.label, choice.effect])])
        assert.ok(isOwnerText(text), `${ref}: ${text}`);
      assert.equal(brief.choices.length, node.outcomes.length, ref);
      assert.doesNotMatch(summary, hex, ref);
      assert.match(details, /runId = run-7f3a9c1d2b4e5f60/, ref);
    }
  });

test('a manual merge approval states the decision, the effects, why it is the owner and what stays unauthorized', () => {
  const graph = product.graphs.find(item => item.id === 'verification' && item.version === '0.1.12');
  const node = graph.nodes.find(item => item.id === 'g5');
  const run = waitingRun(product, graph, node);
  const escalation = { id: 'decision-1', reason: 'The author could not show independent review.' };
  const options = node.outcomes.map(id => ({ id, label: id }));
  const en = approvalExplanation({ run, nodeId: 'g5', options, escalation, locale: 'en', candidates: [{ id: 'head', version: sha }] });
  assert.match(en.brief.title, /request a code merge/);
  assert.match(en.brief.why, /manual mode the rule for this decision requires a person/);
  assert.match(en.brief.why, /author could not show independent review/);
  assert.match(en.brief.missing, /exactly this version/);
  assert.match(en.summary, /Lets the system request a merge of exactly this version/);
  assert.match(en.summary, /not merged until the merge itself is confirmed/);
  assert.match(en.summary, /does not authorize a release, a deployment/);
  assert.match(en.summary, /If you do not decide|Until you decide/);
  assert.doesNotMatch(en.summary, new RegExp(sha));
  assert.doesNotMatch(en.summary, /run-7f3a9c1d2b4e5f60/);
  assert.match(en.details, new RegExp(`candidates = \\["head@${sha}"\\]`));
  const zh = approvalExplanation({ run, nodeId: 'g5', options, escalation, locale: 'zh-CN' });
  assert.match(zh.summary, /合并/);
  assert.match(zh.summary, /它不授权发布、部署/);
  assert.doesNotMatch(zh.summary, hex);
});

test('the reason follows the applied rule, not a role label', () => {
  const graph = { id: 'flow', version: '1', nodes: [{ id: 'g5', type: 'decision', role: 'cto-caio', outcomes: ['accept', 'hold'] }],
    edges: [{ from: 'g5', to: 'done', when: 'accept' }, { from: 'g5', to: 'held', when: 'hold' }] };
  const options = [{ id: 'accept' }, { id: 'hold' }];
  const why = (rules, run = {}) => approvalExplanation({ run: { id: 'r', mode: 'assisted', graph, pack: { decisionRules: rules }, ...run },
    nodeId: 'g5', options, locale: 'en' }).brief.why;
  assert.match(why([{ type: 'g5', mode: 'assisted', requiresHuman: true }]), /assisted mode the rule .* requires a person/);
  assert.match(why([{ type: 'g5', mode: 'assisted', allowedKinds: ['human'] }]), /requires a person/);
  assert.match(why([{ type: 'g5', mode: 'assisted', allowedKinds: ['human', 'agent'], allowedRoles: ['human-owner'] }]),
    /does not allow the Engineering lead to decide this/);
  assert.match(why([], { pendingHuman: { kind: 'decision', nodeId: 'g5' } }), /Engineering lead escalated this decision to you/);
  assert.match(why([{ type: 'g5', mode: 'assisted', allowedKinds: ['agent'], allowedRoles: ['cto-caio'] }]),
    /keeps this choice with you/);
});

test('rework limits, takeovers and conflicts explain their own reason and options', () => {
  const run = { id: 'r', mode: 'manual', graph: { id: 'flow', version: '1', nodes: [], edges: [] }, pack: { decisionRules: [] } };
  const limit = approvalExplanation({ run, kind: 'rework_limit', nodeId: 'review', locale: 'en',
    options: [{ id: 'continue' }, { id: 'stop' }] });
  assert.match(limit.brief.why, /limit of revision rounds/);
  assert.match(limit.summary, /one more round of changes/);
  const conflict = approvalExplanation({ run, kind: 'conflict', nodeId: 'review', locale: 'zh',
    options: [{ id: 'product', label: '按产品意见' }, { id: 'tech', label: '按技术意见' }] });
  assert.match(conflict.summary, /按产品意见/);
  assert.match(conflict.brief.why, /意见不一致/);
  const takeover = approvalExplanation({ run, kind: 'takeover', nodeId: 'review', locale: 'en',
    options: [{ id: 'resume' }, { id: 'stop' }] });
  assert.match(takeover.summary, /Lets the agents continue the work/);
});

test('a host can describe a scoped choice it added and an unrouted choice never claims where it goes', () => {
  const graph = { id: 'flow', version: '1', nodes: [{ id: 'g5', type: 'decision', outcomes: ['accept', 'hold'] }],
    edges: [{ from: 'g5', to: 'request-merge', when: 'accept' }] };
  const { brief } = approvalExplanation({ run: { id: 'r', mode: 'manual', graph, pack: { decisionRules: [] } }, nodeId: 'g5', locale: 'en',
    options: [{ id: 'accept' }, { id: 'hold' }, { id: 'accept-clean-sync', label: 'Allow one merge after clean updates',
      effect: 'Allows one merge of this pull request after clean branch updates.' }] });
  assert.equal(brief.choices[2].effect, 'Allows one merge of this pull request after clean branch updates.');
  assert.doesNotMatch(brief.choices[1].effect, /ends/);
  const bare = brief.choices[1].effect;
  assert.equal(bare, 'Stops here. Nothing is merged and the pull request stays open.');
});

test('claims are shown as statements with their unverified source, and values stay in the details', () => {
  const claims = { currentContracts: true, initialBaselineReviewed: true,
    reviewedScope: { commit: sha }, contractId: 'REQ-14' };
  const brief = buildAttestationBrief({ locale: 'en', copy: ownerCopy('en'), node: { id: 'start' }, claims,
    graph: { id: 'implementation', version: '0.2.0' }, details: { proposalCode: 'a'.repeat(20), claims } });
  const { summary, details } = renderApprovalBrief(brief);
  assert.equal(brief.title, 'Start this workflow on the contracts you reviewed?');
  assert.match(summary, /The product and technical contracts this work relies on are the current ones/);
  assert.match(summary, /Not verified by the system/);
  assert.match(summary, /no trusted observer/);
  assert.match(summary, /does not approve a merge, a release/);
  for (const raw of ['currentContracts', 'initialBaselineReviewed', 'true', sha, 'REQ-14']) assert.ok(!summary.includes(raw), raw);
  assert.match(details, new RegExp(sha));
  assert.match(details, /REQ-14/);
  assert.match(renderApprovalBrief(buildAttestationBrief({ locale: 'zh', copy: ownerCopy('zh'), node: { id: 'start' }, claims,
    graph: {}, details: { code: 'x' } })).summary, /系统无法核对/);
});

test('an incomplete or machine-worded explanation is rejected before a request exists', () => {
  const base = { locale: 'en', copy: ownerCopy('en'), node: { id: 'g5' }, options: ['accept', 'hold'], details: { runId: 'r' } };
  assert.throws(() => buildDecisionBrief({ ...base, node: undefined }), /decision step is missing/);
  assert.throws(() => buildDecisionBrief({ ...base, options: [] }), /no available choices/);
  assert.throws(() => buildDecisionBrief({ ...base, outcome: 'accept', options: ['hold'] }), /not available at this step/);
  assert.throws(() => buildDecisionBrief({ ...base, details: undefined }), /supporting details are missing/);
  assert.throws(() => buildDecisionBrief({ ...base, ownerBrief: { recommendation: `Approve ${sha}` } }), /plain language/);
  assert.throws(() => buildDecisionBrief({ ...base, ownerBrief: { recommendation: 'Set currentContracts to true' } }), /plain language/);
  assert.throws(() => buildDecisionBrief({ ...base, ownerBrief: { checksDone: 'CI passed' } }), /must be a list/);
  assert.throws(() => buildAttestationBrief({ locale: 'en', copy: ownerCopy('en'), node: { id: 'start' }, claims: {}, details: { a: 1 } }),
    /claims to confirm are missing/);
  const ok = buildDecisionBrief({ ...base, ownerBrief: { recommendation: 'Approve it', checksDone: ['Unit tests', 'Compatibility check'],
    residualRisk: 'A rare export edge case was not tested', recovery: 'Revert the merge' } });
  assert.match(renderApprovalBrief(ok).summary, /Recommendation: Approve it/);
  assert.match(renderApprovalBrief(ok).summary, /- Compatibility check/);
  for (const bad of ['5489397b0c8e', 'abc1234e', 'merge_context', 'headSha', 'passed = true']) assert.equal(isOwnerText(bad), false, bad);
  for (const good of ['Merge the order export fix', 'Version 2.1 of the CSV format', 'Step 3 of 5']) assert.equal(isOwnerText(good), true, good);
});

test('a status update carries no choices and nothing to approve', () => {
  const notice = buildStatusNotice({ locale: 'en', headline: 'Main changed while the export fix waited',
    happened: 'The branch was synchronized and the export tests ran again.', next: 'The merge queue checks the latest candidate.',
    details: { branchHead: sha } });
  const { summary, details } = renderApprovalBrief(notice);
  assert.equal(notice.kind, 'status');
  assert.deepEqual(notice.choices, []);
  assert.doesNotMatch(summary, /confirm|decline|approve/i);
  assert.match(details, new RegExp(sha));
  assert.throws(() => buildStatusNotice({ locale: 'en', headline: 'Done', happened: '' }), /what happened is missing/);
  assert.throws(() => renderApprovalBrief({ ...notice, choices: [{ id: 'accept', label: 'Accept', effect: 'x' }] }), /must not offer choices/);
});

async function escalatedCard(evidence) {
  const engine = new GraphEngine();
  const actor = { id: 'owner', kind: 'human', roles: ['owner', 'human-owner'] };
  await engine.registerPack({ id: 'adlc', version: '1', graphs: [{ id: 'flow', version: '1', start: 'review-step',
    nodes: [{ id: 'review-step', type: 'decision', role: 'owner', outcomes: ['accept', 'hold'] }, { id: 'done', type: 'end' }],
    edges: [{ from: 'review-step', to: 'done', when: ['accept', 'hold'] }] }],
    decisionRules: [{ type: 'review-step', mode: 'manual', allowedKinds: ['human'], allowedRoles: ['owner'] }] });
  const { id: runId } = await engine.startRun({ packId: 'adlc', packVersion: '1', graphId: 'flow', actor,
    input: { paperclipIssueId: 'issue', locale: 'en' } });
  await engine.escalateNode({ runId, nodeId: 'review-step', actor, reason: 'The owner must choose', evidence });
  const cards = [];
  const result = await syncGraphDecision({ run: await engine.getRun(runId), engine, companyId: 'test', config: {},
    host: { issues: { listInteractions: async () => [], askUserQuestions: async (_, spec) => {
      cards.push(spec);
      return { ...spec, id: 'card', status: 'pending' };
    } } }, control: { getSetup: async () => ({ organization: { board: { id: 'owner' } } }) } });
  return { cards, result };
}

test('the native owner card leads with the decision and keeps references in its details', async () => {
  const brief = JSON.stringify({ recommendation: 'Accept it', checksDone: ['Unit tests'] });
  const { cards, result } = await escalatedCard([{ kind: 'owner_brief', summary: brief }]);
  assert.equal(result[0].status, 'pending');
  const [{ title, summary, payload }] = cards;
  const description = payload.questionSet.description;
  assert.match(summary, /^Waiting for you:/);
  assert.match(description, /Why this needs you: In manual mode the rule for this decision requires a person/);
  assert.match(description, /escalated this decision to you: The owner must choose\. What is missing/);
  assert.match(description, /Recommendation: Accept it/);
  assert.match(description, /This does not authorize:/);
  assert.ok(description.indexOf('Details') > description.indexOf('This does not authorize'));
  assert.match(description.slice(description.indexOf('Details')), /requestId = /);
  assert.ok(title);
});

test('machine-worded agent text never blocks the card: the owner sees a notice and the original stays in the details', async () => {
  const { cards, result } = await escalatedCard([{ kind: 'owner_brief', summary: JSON.stringify({ recommendation: `Approve ${sha}` }) }]);
  assert.equal(cards.length, 1);
  assert.equal(result[0].status, 'pending');
  const { description } = cards[0].payload.questionSet;
  const shown = description.slice(0, description.indexOf('Details\n'));
  assert.doesNotMatch(shown, new RegExp(sha));
  assert.match(shown, /Recommendation: The agent.s wording used internal codes/);
  assert.match(description.slice(description.indexOf('Details\n')), new RegExp(`unusedAgentText = .*${sha}`));
  const bad = await escalatedCard([{ kind: 'owner_brief', summary: 'not json' }]);
  assert.equal(bad.cards.length, 1);
  assert.match(bad.cards[0].payload.questionSet.description, /owner_brief is not a JSON object/);
});

test('the Graph copy of the shared brief module matches the Portable copy byte for byte', () => {
  const portable = readFileSync(new URL('../../../PolyForge-Stacks/runtime/approval-brief.mjs', import.meta.url), 'utf8');
  const graph = readFileSync(new URL('../../src/core/approval-brief.mjs', import.meta.url), 'utf8');
  assert.equal(graph.replace(/\r\n/g, '\n'), portable.replace(/\r\n/g, '\n'));
});
