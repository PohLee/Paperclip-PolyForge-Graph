// Presentation policy only. Existing decision rules still determine authority.
export const riskGuide = [
  'Before asking anyone to accept or downgrade risk, waive a check, defer technical debt or allow an exception, prepare a risk brief in their language.',
  'Each item needs id, risk (failure scenario), impact, affected (users, data and scope), safeguards, evidence (verified references), residualRisk, approveEffect (including checks removed), declineEffect, recommendation, rationale, approver (required role), whyAsked and started (boolean).',
  'For started work also give workDone, missedApprovalImpact and retest (what to rerun or why unnecessary). Never backdate consent.',
  'Route engineering decisions to the assigned engineer. Do not substitute the owner. Explain any valid escalation.',
  'Reconcile every ID and the total against the actual plan. Show each item and allow separate decisions. Never apply a partial answer as blanket approval.',
  'If facts, scope or authority are unclear, collect evidence first. Do not ask for approval or treat silence as consent.',
].join(' ');

const fields = [
  ['id', 'Item', '事项'], ['risk', 'What could go wrong', '可能发生什么问题'],
  ['impact', 'Consequences', '可能后果'], ['affected', 'Who and what is affected', '受影响的用户、数据和范围'],
  ['safeguards', 'Protections', '防护措施'], ['evidence', 'Evidence', '验证依据'],
  ['residualRisk', 'Remaining risk', '剩余风险'], ['approveEffect', 'If approved', '批准的影响'],
  ['declineEffect', 'If declined', '拒绝的影响'], ['recommendation', 'Recommendation', '建议'],
  ['rationale', 'Why', '建议理由'], ['approver', 'Responsible reviewer', '审批责任人'],
  ['whyAsked', 'Why your decision is needed', '为什么需要你决定'],
];
const late = [
  ['workDone', 'Already done', '已执行工作'], ['missedApprovalImpact', 'Effect of missed approval', '漏批影响'],
  ['retest', 'Checks to repeat or why none', '补测要求或无需补测的理由'],
];

export function riskRequired(node, outcome) {
  return ['verification-exception', 'authorize-tech-debt', 'g5'].includes(node) ||
    outcome === 'exception';
}

export function riskSummary(item, locale) {
  if (typeof item?.started !== 'boolean') throw Error('Risk brief needs started (true or false). ' + riskGuide);
  const zh = /^zh(?:-|_|$)/i.test(locale);
  const rows = item.started ? fields.concat(late) : fields;
  const missing = rows.filter(([key]) => typeof item[key] !== 'string' ||
    !item[key].trim() || /^(?:tbd|todo|unknown|n\/a|[-?]+|待定|未知)$/i.test(item[key].trim()));
  if (missing.length) throw Error('Complete risk brief before requesting approval: ' + missing.map(([key]) => key).join(', '));
  return rows.map(([key, en, cn]) => (zh ? cn + '：' : en + ': ') + item[key].trim()).join('\n');
}

function requiresBrief(run, node) {
  const contract = node.decisionContract;
  return riskRequired(node.id) || node.outcomes?.includes('exception') ||
    (contract?.type === 'acceptance-proof' && run.nodeStates[contract.sourceNode]?.output?.criteria?.some(row => row.result === 'unverified'));
}

export function escalationRisk(run, node, evidence) {
  if (run.riskBriefVersion !== 1) return;
  const entries = evidence.filter(item => item?.kind === 'risk_brief');
  if (!entries.length && !requiresBrief(run, node)) return;
  let brief;
  try {
    if (entries.length === 1) brief = JSON.parse(entries[0].summary);
  } catch { /* Report the evidence format below. */ }
  if (!brief) throw Error('Send one risk_brief evidence entry with a JSON summary. ' + riskGuide);
  riskSummary(brief);
  return brief;
}

export function confirmationRisk(run, node, doc, locale) {
  if (run.riskBriefVersion !== 1) return '';
  let brief = run.pendingHuman?.riskBrief;
  if (!brief) {
    try { brief = JSON.parse(doc.body)?.riskBrief; } catch { /* Plain documents remain valid for ordinary gates. */ }
  }
  if (!brief && !requiresBrief(run, node)) return '';
  if (!brief) throw Error('Include riskBrief in the approval document before asking the owner. ' + riskGuide);
  return riskSummary(brief, locale);
}

// Scheduler plans name the middle tier "medium". Older risk lists name it "normal". Both hosts list both.
export const middleRiskTiers = Object.freeze(['normal', 'medium']);
const riskTiers = Object.freeze(['low', ...middleRiskTiers, 'high']);

export function normalTicketIds(plan) {
  if (!Array.isArray(plan?.tickets) || !plan.tickets.length) throw Error('A technical ticket plan is required');
  const ids = new Set();
  for (const ticket of plan.tickets) {
    if (!ticket || typeof ticket.id !== 'string' || !ticket.id.trim() || ids.has(ticket.id) ||
        !riskTiers.includes(ticket.riskLevel ?? ticket.risk))
      throw Error('Each planned ticket needs a unique ID and a risk classification');
    ids.add(ticket.id);
  }
  return plan.tickets.filter(t => middleRiskTiers.includes(t.riskLevel ?? t.risk)).map(t => t.id);
}

export function checkBatch(brief, expected, locale) {
  if (!Array.isArray(brief?.items) || !brief.items.length) throw Error('Supply individual risk items');
  const ids = brief.items.map(item => item?.id);
  const missing = expected.filter(id => !ids.includes(id));
  const extra = ids.filter(id => !expected.includes(id));
  if (brief.count !== expected.length || ids.length !== expected.length ||
      new Set(ids).size !== ids.length || missing.length || extra.length)
    throw Error('Risk scope mismatch. Expected ' + expected.length + ', received ' + ids.length +
      '. Missing: ' + missing.join(', ') + '. Unexpected: ' + extra.join(', ') + '. Check duplicates and declared count.');
  const items = brief.items.map(item => ({ id: item.id, summary: riskSummary(item, locale) }));
  // A partial reply is a draft for routing, never a workflow verdict.
  const choices = brief.choices ?? {};
  if (typeof choices !== 'object' || Array.isArray(choices) ||
      Object.entries(choices).some(([id, reply]) => !expected.includes(id) || !['accept', 'decline', 'defer'].includes(reply)))
    throw Error('Use only planned IDs and accept, decline or defer');
  return { count: items.length, items: items.map(row => ({ ...row,
    choice: Object.hasOwn(choices, row.id) ? choices[row.id] : 'pending' })), approved: false };
}
