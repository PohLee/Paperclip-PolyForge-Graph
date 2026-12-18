import { buildDecisionBrief, isOwnerText, renderApprovalBrief } from '../core/approval-brief.mjs';
import { riskSummary } from '../core/risk-brief.mjs';
import { ownerCopy } from './owner-language.mjs';

// One explanation for every Graph surface: native cards, confirmation prompts and the run view.
// The explanation is presentation only. Authority, outcomes and evidence rules come from the run.
const matches = (when, outcome) => Array.isArray(when) ? when.includes(outcome) : when === outcome;
// Agent-authored text is shown only when it is plain language. Anything else is replaced by a short
// notice and kept verbatim in the supporting details, so the owner can still decide. Host copy stays strict.
const isChinese = (locale) => /^zh(?:-|_|$)/i.test(locale ?? '');
const unreadable = (zh) => zh ? '\u4ee3\u7406\u7ed9\u51fa\u7684\u6587\u5b57\u542b\u6709\u5185\u90e8\u4ee3\u7801\u6216\u65e0\u6cd5\u8bfb\u53d6\u7684\u683c\u5f0f\uff0c\u539f\u6587\u5df2\u653e\u5165\u9644\u5e26\u8bb0\u5f55\u3002'
  : 'The agent\u2019s wording used internal codes or an unreadable format, so the original is kept in the supporting details.';
const clip = (value) => typeof value === 'string' && value.length > 1000 ? value.slice(0, 1000) + '\u2026' : value;
const plain = (value) => typeof value === 'string' && value.trim() !== '' && isOwnerText(value);
const blank = (value) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
const humanizeId = (id) => String(id).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim();
const STRINGS = ['recommendation', 'changeSinceLastDecision', 'affected', 'residualRisk', 'recovery'];
const LISTS = ['alternatives', 'checksDone', 'checksMissing'];

// An agent can add a recommendation, alternatives and the checks it ran as one owner_brief evidence entry.
function readOwnerBrief(evidence) {
  const entries = (Array.isArray(evidence) ? evidence : []).filter((item) => item?.kind === 'owner_brief');
  const distinct = [...new Set(entries.map((item) => item.summary))];
  if (!distinct.length) return {};
  if (distinct.length > 1) return { unusable: { problem: 'more than one different owner_brief entry', entries: distinct.map(clip) } };
  try {
    const brief = JSON.parse(distinct[0]);
    if (brief && typeof brief === 'object' && !Array.isArray(brief)) return { brief };
  } catch { /* Kept in the details below. */ }
  return { unusable: { problem: 'owner_brief is not a JSON object', entry: clip(distinct[0]) } };
}

/** Keep the readable parts of an owner brief. Everything else is returned as `rejected` for the details. */
function sanitizeOwnerBrief(brief, zh) {
  const note = unreadable(zh), kept = {}, rejected = {};
  for (const name of STRINGS) {
    const value = brief[name];
    if (blank(value)) continue;
    if (plain(value)) kept[name] = value.trim();
    else { kept[name] = note; rejected[name] = clip(value); }
  }
  for (const name of LISTS) {
    const value = brief[name];
    if (blank(value)) continue;
    if (!Array.isArray(value)) { kept[name] = [note]; rejected[name] = clip(value); continue; }
    const good = [], bad = [];
    for (const item of value) {
      if (plain(item)) { if (!good.includes(item.trim())) good.push(item.trim()); } else if (!blank(item)) bad.push(clip(item));
    }
    if (bad.length) { rejected[name] = bad; good.push(note); }
    if (good.length) kept[name] = good;
  }
  const unknown = Object.keys(brief).filter((name) => !STRINGS.includes(name) && !LISTS.includes(name));
  if (unknown.length) rejected.unusedFields = Object.fromEntries(unknown.map((name) => [name, clip(brief[name])]));
  return { kept, rejected };
}

/**
 * Safe choice labels for options an agent named, such as the sides of a conflict. A label that is empty or
 * not plain language is replaced and the original is returned under `rejected`.
 */
export function ownerOptions(options, locale) {
  const zh = isChinese(locale), rejected = {};
  const safe = options.map((item, index) => {
    if (plain(item.label)) return item;
    if (!blank(item.label)) rejected[item.id] = clip(item.label);
    const readable = humanizeId(item.id);
    return { ...item, label: plain(readable) ? readable : (zh ? '\u9009\u9879 ' : 'Option ') + (index + 1) };
  });
  return { options: safe, rejected };
}
const refId = (ref) => `${ref.id ?? ref.artifactId}@${ref.version}`;

const unusual = {
  rework_limit: (zh) => zh ? '这项工作已经达到修改轮数的上限，只有真人才能允许继续修改。'
    : 'This work reached its limit of revision rounds, and only a person can allow more.',
  takeover: (zh) => zh ? '这项工作已被人工接管，在你决定之前代理保持停止。'
    : 'A person took over this work, so agents stay stopped until you decide.',
  conflict: (zh) => zh ? '两个角色的意见不一致，系统无法自动解决。'
    : 'Two roles disagree and the system could not settle it automatically.',
};

function context(run, nodeId, outcomes) {
  const node = run.graph?.nodes?.find((item) => item.id === nodeId);
  const type = node?.decisionType ?? nodeId;
  const rules = (run.pack?.decisionRules ?? []).filter((rule) => rule.type === type && rule.mode === run.mode);
  const edges = (run.graph?.edges ?? []).filter((edge) => edge.from === nodeId);
  // Name a next step only when the graph states one. An outcome the graph does not route says nothing about it.
  const next = (id) => edges.find((edge) => matches(edge.when, id))?.to ??
    (node?.reworkTarget && id === (node.reworkOutcome ?? 'rework') ? node.reworkTarget : undefined);
  return { node, rules, nextByOutcome: Object.fromEntries(outcomes.map((id) => [id, next(id)])) };
}

/**
 * @param {object} input
 * @param {object} input.run
 * @param {'decision'|'confirmation'|'rework_limit'|'takeover'|'conflict'} [input.kind]
 * @param {string} input.nodeId
 * @param {{id: string, label?: string}[]} input.options  choices shown to the owner
 * @param {object} [input.escalation]  the recorded escalation, for the reason it reached a person
 * @param {{accept: string, reject: string}} [input.outcomes]  confirmation gates only
 */
export function approvalExplanation({ run, kind = 'decision', nodeId, options, escalation, outcomes, locale,
  requestId, candidates = [], documentRef, riskBrief, ownerBrief }) {
  const copy = ownerCopy(locale);
  const zh = isChinese(locale);
  const synthetic = ['rework_limit', 'takeover', 'conflict'].includes(kind);
  // Labels an agent wrote for a conflict are replaced when they are not plain language. The original stays in the details.
  const unused = {};
  if (kind === 'conflict') {
    const safe = ownerOptions(options, locale);
    options = safe.options;
    if (Object.keys(safe.rejected).length) unused.optionLabels = safe.rejected;
  }
  const ids = options.map((item) => item.id);
  // A label that only repeats the machine identifier says nothing to the owner.
  const labels = Object.fromEntries(options.filter((item) => item.label && item.label !== item.id).map((item) => [item.id, item.label]));
  // A host may state the exact effect of a choice it added, such as a scoped permission.
  const effects = Object.fromEntries(options.filter((item) => item.effect).map((item) => [item.id, item.effect]));
  // A conflict choice is named by the agent, so its effect repeats that name rather than a catalog entry for its identifier.
  if (kind === 'conflict') for (const item of options) if (!effects[item.id]) effects[item.id] = zh
    ? '\u5c06\u201c' + item.label + '\u201d\u8bb0\u4e3a\u4f60\u7684\u51b3\u5b9a\u3002' : 'Records \u201c' + item.label + '\u201d as your decision.';
  const { node, rules, nextByOutcome } = synthetic ? { node: undefined, rules: undefined, nextByOutcome: {} }
    : context(run, nodeId, ids);
  const risk = riskBrief ?? run.pendingHuman?.riskBrief;
  // The reason the agent gave for escalating. Without plain wording the owner sees a notice and the original is kept.
  let escalationReason = escalation?.reason;
  if (!blank(escalationReason) && !plain(escalationReason)) {
    unused.escalationReason = clip(escalationReason);
    escalationReason = unreadable(zh);
  }
  let extras = ownerBrief;
  if (extras === undefined) {
    const read = readOwnerBrief(escalation?.evidence);
    if (read.unusable) { unused.ownerBrief = read.unusable; extras = { recommendation: unreadable(zh) }; }
    else extras = read.brief;
  }
  if (extras !== undefined && extras !== null) {
    if (typeof extras !== 'object' || Array.isArray(extras)) {
      unused.ownerBrief = clip(extras);
      extras = { recommendation: unreadable(zh) };
    } else {
      const { kept, rejected } = sanitizeOwnerBrief(extras, zh);
      if (Object.keys(rejected).length) unused.ownerBrief = { ...unused.ownerBrief, ...rejected };
      extras = kept;
    }
  }
  const details = { runId: run.id, requestId, step: nodeId, workflow: run.graph?.id + '@' + run.graph?.version,
    ...(candidates.length && { candidates: candidates.map(refId) }), ...(documentRef && { document: documentRef }),
    ...(escalation?.id && { escalation: escalation.id }),
    ...(Object.keys(unused).length && { unusedAgentText: unused }) };
  const brief = buildDecisionBrief({
    locale, copy, mode: run.mode, graph: { id: run.graph?.id, version: run.graph?.version },
    node: synthetic ? { id: kind } : { id: nodeId, type: node?.type, role: node?.role },
    outcome: kind === 'confirmation' ? outcomes.accept : undefined,
    options: kind === 'confirmation' ? [outcomes.accept, outcomes.reject] : ids,
    declineOutcome: kind === 'confirmation' ? outcomes.reject : undefined,
    labels, effects, rules, nextByOutcome,
    escalated: !synthetic && run.pendingHuman?.kind === 'decision' && run.pendingHuman.nodeId === nodeId,
    escalationReason, projectPolicy: kind === 'confirmation',
    reason: synthetic ? unusual[kind](zh) : undefined,
    riskText: risk && !synthetic ? riskSummary(risk, locale) : undefined,
    ownerBrief: extras, details,
  });
  return { brief, ...renderApprovalBrief(brief) };
}

const workKinds = { 'resolve-human-gate': 'decision', decide: 'decision', 'resolve-rework-limit': 'rework_limit',
  'resolve-conflict': 'conflict', 'resolve-takeover': 'takeover' };

/** The run view shows the same explanation as the card. A gap is returned, never hidden. */
export function humanWorkExplanation({ run, work, options, decisions = [], locale }) {
  const kind = workKinds[work?.operation];
  if (!kind || !run) return null;
  try {
    return approvalExplanation({ run, kind, nodeId: work.nodeId ?? kind, options, locale,
      requestId: run.pendingHuman?.escalationDecisionId ?? run.pendingHuman?.decisionId ?? work.conflictId ?? run.takeover?.id,
      escalation: decisions.find((item) => item.id === run.pendingHuman?.escalationDecisionId) });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
