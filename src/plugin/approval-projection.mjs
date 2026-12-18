import { buildDecisionBrief, renderApprovalBrief } from '../core/approval-brief.mjs';
import { riskSummary } from '../core/risk-brief.mjs';
import { ownerCopy } from './owner-language.mjs';

// One explanation for every Graph surface: native cards, confirmation prompts and the run view.
// The explanation is presentation only. Authority, outcomes and evidence rules come from the run.
const matches = (when, outcome) => Array.isArray(when) ? when.includes(outcome) : when === outcome;
// An agent can add a recommendation, alternatives and the checks it ran as one owner_brief evidence entry.
function ownerBriefFrom(evidence = []) {
  const entries = evidence.filter((item) => item?.kind === 'owner_brief');
  if (!entries.length) return undefined;
  if (entries.length > 1) throw Error('Send one owner_brief evidence entry');
  try {
    const brief = JSON.parse(entries[0].summary);
    if (brief && typeof brief === 'object' && !Array.isArray(brief)) return brief;
  } catch { /* Report the format below. */ }
  throw Error('Send owner_brief evidence as a JSON object');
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
  const ids = options.map((item) => item.id);
  // A label that only repeats the machine identifier says nothing to the owner.
  const labels = Object.fromEntries(options.filter((item) => item.label && item.label !== item.id).map((item) => [item.id, item.label]));
  // A host may state the exact effect of a choice it added, such as a scoped permission.
  const effects = Object.fromEntries(options.filter((item) => item.effect).map((item) => [item.id, item.effect]));
  const synthetic = ['rework_limit', 'takeover', 'conflict'].includes(kind);
  const { node, rules, nextByOutcome } = synthetic ? { node: undefined, rules: undefined, nextByOutcome: {} }
    : context(run, nodeId, ids);
  const risk = riskBrief ?? run.pendingHuman?.riskBrief;
  const details = { runId: run.id, requestId, step: nodeId, workflow: run.graph?.id + '@' + run.graph?.version,
    ...(candidates.length && { candidates: candidates.map(refId) }), ...(documentRef && { document: documentRef }),
    ...(escalation?.id && { escalation: escalation.id }) };
  const brief = buildDecisionBrief({
    locale, copy, mode: run.mode, graph: { id: run.graph?.id, version: run.graph?.version },
    node: synthetic ? { id: kind } : { id: nodeId, type: node?.type, role: node?.role },
    outcome: kind === 'confirmation' ? outcomes.accept : undefined,
    options: kind === 'confirmation' ? [outcomes.accept, outcomes.reject] : ids,
    declineOutcome: kind === 'confirmation' ? outcomes.reject : undefined,
    labels, effects, rules, nextByOutcome,
    escalated: !synthetic && run.pendingHuman?.kind === 'decision' && run.pendingHuman.nodeId === nodeId,
    escalationReason: escalation?.reason, projectPolicy: kind === 'confirmation',
    reason: synthetic ? unusual[kind](/^zh(?:-|_|$)/i.test(locale ?? '')) : undefined,
    riskText: risk && !synthetic ? riskSummary(risk, locale) : undefined,
    ownerBrief: ownerBrief ?? ownerBriefFrom(escalation?.evidence), details,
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
