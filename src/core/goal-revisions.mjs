const taskGuidance = 'Put single assignments in an Issue or Graph node.';
const string = { type: 'string', minLength: 1 };
const quarterFormat = '^\\d{4}-Q[1-4]$';
const quarterPattern = new RegExp(quarterFormat);
const keyResult = {
  type: 'object', additionalProperties: false, required: ['id', 'target', 'unit', 'source', 'window'],
  properties: { id: string, baseline: { type: 'number' }, target: { type: 'number' }, unit: string, source: string,
    window: { ...string, description: 'Measurement cadence or observation window' }, windowEnd: string },
};
const goalProperties = {
  id: string, title: string, parentGoalId: string, kind: { enum: ['long-term', 'quarterly-okr'] },
  quarter: { type: 'string', pattern: quarterFormat }, keyResults: { type: 'array', items: keyResult },
};
export const strategicGoalsSchema = {
  type: 'array', description: `The full list of standing goals and quarterly OKRs for this owner. ${taskGuidance}`,
  items: { type: 'object', additionalProperties: false, required: ['id', 'title', 'kind'], properties: goalProperties,
    oneOf: [
      { properties: { kind: { const: 'long-term' } }, not: { required: ['quarter'] } },
      { properties: { kind: { const: 'quarterly-okr' }, keyResults: { minItems: 1 } }, required: ['quarter', 'keyResults'] },
    ] },
};
const goalFields = new Set(Object.keys(goalProperties));
const resultFields = new Set(Object.keys(keyResult.properties));

// Catch explicit work-item commands even if a caller labels one as a strategic goal.
// General outcome statements can legitimately refer to tickets or task completion rates.
function describesAssignment(title) {
  const command = /^(?:(today|tomorrow)[:,]?\s+)?(?:finish|close|complete|resolve|fix|implement|merge|review|ship|submit|write|deploy)\s+(.+)$/i.exec(title);
  if (command) {
    const [, date, subject] = command;
    const deadline = /\b(?:today|tomorrow|this sprint|by (?:monday|tuesday|wednesday|thursday|friday))[.!]?$/i;
    const singleItem = /^(?:a|an|one|the|this|that)\s+(?:ticket|issue|task|graph node|PR|pull request)[.!]?$/i;
    const numberedItem = /^(?:(?:the\s+)?(?:ticket|issue|task|PR|pull request)\s+)?(?:#\d+|[a-z][a-z0-9]*-\d+)\b/i;
    return Boolean(date || deadline.test(subject) || singleItem.test(subject) || numberedItem.test(subject));
  }
  const chinese = /^(?:(今天|今日|明天|本周内|本次)[，,：:\s]*)?(?:完成|关闭|解决|修复|处理|发布|提交|合并|部署|实现)\s*(.+)$/.exec(title);
  if (!chinese) return false;
  const [, date, subject] = chinese;
  return Boolean(date || /^(?:这|那|一)[个张项条件]?\s*(?:工单|票|任务|节点)[。！!]?$/u.test(subject) ||
    /^(?:工单|任务|节点|PR)?\s*(?:#\d+|[a-z][a-z0-9]*-\d+)\b/i.test(subject));
}
const hasText = value => typeof value === 'string' && value.trim().length > 0;

function checkFields(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label}`);
  for (const key of Object.keys(value)) {
    if (!fields.has(key)) throw new Error(`Unsupported ${label} field: ${key}. ${taskGuidance}`);
  }
}

export function currentGoalRevisions(history = []) {
  const latest = new Map();
  for (const revision of history) latest.set(`${revision.scope}:${revision.subjectId}`, revision);
  return [...latest.values()];
}

export function strategicGoalRevisions(history) {
  // Only revisions written under the strategic contract can be pinned to new work.
  return currentGoalRevisions(history).filter(revision => revision.goalSchemaVersion === 2);
}

export function validateGoals(history, goals, subjectId) {
  if (!Array.isArray(goals)) throw new Error('goals must be an array');
  const ids = new Set();
  const parents = new Set(strategicGoalRevisions(history).filter(item => item.subjectId !== subjectId)
    .flatMap(item => item.goals.map(goal => goal.id)));
  const normalized = goals.map(goal => {
    checkFields(goal, goalFields, 'goal');
    if (!hasText(goal.id) || !hasText(goal.title)) throw new Error('Goal id and title are required');
    if (goal.parentGoalId !== undefined && !hasText(goal.parentGoalId)) throw new Error('Invalid parent goal id');
    if (ids.has(goal.id)) throw new Error('Duplicate goal id');
    ids.add(goal.id);
    if (!goalProperties.kind.enum.includes(goal.kind)) {
      throw new Error(`Goal kind must be long-term or quarterly-okr. ${taskGuidance}`);
    }
    if (describesAssignment(goal.title.trim())) {
      throw new Error(`Goal title describes a work item. ${taskGuidance}`);
    }
    if (goal.kind === 'quarterly-okr') {
      if (typeof goal.quarter !== 'string' || !quarterPattern.test(goal.quarter)) {
        throw new Error('Quarterly OKRs require a quarter in YYYY-Q1 through YYYY-Q4 format');
      }
      if (!goal.keyResults?.length) throw new Error('Quarterly OKRs require measurable key results');
    } else if (Object.hasOwn(goal, 'quarter')) {
      throw new Error('Only a quarterly OKR can specify a quarter');
    }
    const results = goal.keyResults === undefined ? [] : goal.keyResults;
    if (!Array.isArray(results)) throw new Error('Goal keyResults must be an array');
    for (const kr of results) {
      checkFields(kr, resultFields, 'key result');
      for (const field of ['id', 'unit', 'source', 'window']) {
        if (!hasText(kr[field])) throw new Error(`keyResult.${field} must be a nonempty string`);
      }
      if (!Number.isFinite(kr.target)) throw new Error('Key result target must be finite');
      if (kr.baseline !== undefined && !Number.isFinite(kr.baseline)) throw new Error('Invalid key result baseline');
      if (kr.windowEnd !== undefined && !Number.isFinite(Date.parse(kr.windowEnd))) throw new Error('Invalid key result windowEnd');
    }
    return { ...goal, keyResults: results };
  });
  for (const goal of goals) {
    if (goal.parentGoalId && !ids.has(goal.parentGoalId) && !parents.has(goal.parentGoalId)) {
      throw new Error(`Unknown parent goal: ${goal.parentGoalId}`);
    }
  }
  return normalized;
}
