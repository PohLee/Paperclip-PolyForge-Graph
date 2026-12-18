// Owner-facing approval explanations. This is presentation policy only: decision rules, authority,
// signed bytes and receipts are unchanged. Keep this file byte-identical in both PolyForge hosts.
export const approvalBriefVersion = 1;

const isChinese = (locale) => /^zh(?:-|_|$)/i.test(locale ?? '');
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const humanize = (id) => String(id).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim();

// An owner is never asked to vouch for a hash, a code or a bare yes-or-no fact.
// These shapes belong in the supporting record.
const machineText = [
  /\b[0-9a-f]{12,}\b/i,
  /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,11}\b/i,
  /\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+\b/,
  /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/,
  /(?:=|:)\s*(?:true|false)\b/i,
];
export const isOwnerText = (value) => typeof value === 'string' && !machineText.some((pattern) => pattern.test(value));

function field(name, value) {
  const clean = text(value);
  if (!clean) throw Error('Approval explanation is incomplete: ' + name + ' is missing');
  if (!isOwnerText(clean))
    throw Error('Approval explanation for ' + name + ' must use plain language. Put codes, hashes and field names in the supporting details');
  return clean;
}
function optional(name, value) {
  return value === undefined || value === null || text(value) === '' ? undefined : field(name, value);
}
function optionalList(name, value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw Error('Approval explanation for ' + name + ' must be a list');
  const rows = value.map((item) => field(name, item));
  return rows.length ? rows : undefined;
}

// Consequences that go beyond "the workflow moves on". Each entry is [English, Chinese].
const stakes = {
  g1: {
    outcomes: {
      approve: ['Lets the system add this item to the backlog. Nobody starts development because of this.', '\u5141\u8bb8\u7cfb\u7edf\u628a\u8fd9\u9879\u9700\u6c42\u5217\u5165\u5f85\u529e\u6e05\u5355\u3002\u8fd9\u4e0d\u4f1a\u542f\u52a8\u5f00\u53d1\u3002'],
      hold: ['Keeps the item out of the backlog. It can be raised again later.', '\u4e0d\u628a\u8fd9\u9879\u9700\u6c42\u5217\u5165\u5f85\u529e\u6e05\u5355\uff0c\u4ee5\u540e\u53ef\u4ee5\u518d\u63d0\u3002'],
    },
    limits: [['It does not start development or commit any engineering time.', '\u5b83\u4e0d\u4f1a\u542f\u52a8\u5f00\u53d1\uff0c\u4e5f\u4e0d\u4f1a\u5360\u7528\u5de5\u7a0b\u4eba\u529b\u3002']],
  },
  g5: {
    outcomes: {
      accept: ['Lets the system request a merge of exactly this version. The code is not merged until the merge itself is confirmed.', '\u5141\u8bb8\u7cfb\u7edf\u4e3a\u8fd9\u4e00\u7248\u7533\u8bf7\u5408\u5e76\u3002\u5728\u5408\u5e76\u771f\u6b63\u5b8c\u6210\u524d\uff0c\u4ee3\u7801\u4e0d\u4f1a\u8fdb\u5165\u4e3b\u5206\u652f\u3002'],
      hold: ['Stops here. Nothing is merged and the pull request stays open.', '\u5230\u6b64\u4e3a\u6b62\u3002\u4e0d\u4f1a\u5408\u5e76\uff0c\u62c9\u53d6\u8bf7\u6c42\u4fdd\u6301\u6253\u5f00\u3002'],
    },
    limits: [
      ['It does not authorize a release, a deployment or any change to production.', '\u5b83\u4e0d\u6388\u6743\u53d1\u5e03\u3001\u90e8\u7f72\uff0c\u4e5f\u4e0d\u6388\u6743\u4efb\u4f55\u751f\u4ea7\u73af\u5883\u53d8\u66f4\u3002'],
      ['It covers only the version and checks you were shown. A new commit or a new test run needs a fresh decision.', '\u5b83\u53ea\u6db5\u76d6\u4f60\u770b\u5230\u7684\u8fd9\u4e00\u7248\u548c\u8fd9\u4e9b\u68c0\u67e5\u3002\u51fa\u73b0\u65b0\u7684\u63d0\u4ea4\u6216\u65b0\u7684\u6d4b\u8bd5\u7ed3\u679c\u65f6\u9700\u8981\u91cd\u65b0\u51b3\u5b9a\u3002'],
    ],
  },
  'implementation-gate': {
    outcomes: {
      accept: ['Completes the review of this implementation. The product is not released.', '\u5b8c\u6210\u5bf9\u8fd9\u6b21\u5b9e\u73b0\u7684\u8bc4\u5ba1\u3002\u4ea7\u54c1\u4e0d\u4f1a\u56e0\u6b64\u53d1\u5e03\u3002'],
      rework: ['Sends the implementation back to the engineers for changes.', '\u628a\u5b9e\u73b0\u9000\u56de\u7ed9\u5de5\u7a0b\u5e08\u4fee\u6539\u3002'],
    },
    limits: [['It does not release the product or merge the code.', '\u5b83\u4e0d\u4f1a\u53d1\u5e03\u4ea7\u54c1\uff0c\u4e5f\u4e0d\u4f1a\u5408\u5e76\u4ee3\u7801\u3002']],
  },
  'acceptance-gate': {
    limits: [['It accepts the test results you were shown. It does not approve a merge or a release.', '\u5b83\u53ea\u63a5\u53d7\u4f60\u770b\u5230\u7684\u6d4b\u8bd5\u7ed3\u679c\uff0c\u4e0d\u6279\u51c6\u5408\u5e76\u6216\u53d1\u5e03\u3002']],
  },
  'verification-exception': {
    outcomes: {
      accept: ['Accepts the exception: the check named below is waived for this version, with the risk described.', '\u63a5\u53d7\u8fd9\u9879\u4f8b\u5916\uff1a\u8fd9\u4e00\u7248\u53ef\u4ee5\u8df3\u8fc7\u4e0b\u8ff0\u68c0\u67e5\uff0c\u5e76\u627f\u62c5\u6240\u8ff0\u98ce\u9669\u3002'],
      hold: ['Keeps the check required. The work waits until it passes.', '\u4fdd\u7559\u8fd9\u9879\u68c0\u67e5\u3002\u5de5\u4f5c\u4f1a\u7b49\u5f85\u5b83\u901a\u8fc7\u3002'],
    },
    limits: [['The waiver covers this version only and no other check.', '\u8c41\u514d\u53ea\u9002\u7528\u4e8e\u8fd9\u4e00\u7248\uff0c\u4e0d\u6d89\u53ca\u5176\u4ed6\u68c0\u67e5\u3002']],
  },
  'authorize-tech-debt': {
    outcomes: {
      accept: ['Accepts the known technical issue for now and authorizes the described deferral.', '\u6682\u65f6\u63a5\u53d7\u8fd9\u9879\u5df2\u77e5\u6280\u672f\u95ee\u9898\uff0c\u5e76\u6279\u51c6\u6240\u8ff0\u7684\u63a8\u8fdf\u5904\u7406\u3002'],
      hold: ['Does not authorize the deferral. The issue must be handled first.', '\u4e0d\u6279\u51c6\u63a8\u8fdf\u3002\u8fd9\u9879\u95ee\u9898\u9700\u8981\u5148\u5904\u7406\u3002'],
    },
    limits: [['It covers only this issue and the period described.', '\u5b83\u53ea\u6db5\u76d6\u8fd9\u4e00\u9879\u95ee\u9898\u548c\u6240\u8ff0\u671f\u9650\u3002']],
  },
  'requirements-gate': {
    outcomes: {
      accept: ['Confirms these requirements and acceptance criteria so this version can be submitted for publication.', '\u786e\u8ba4\u8fd9\u4e9b\u9700\u6c42\u548c\u9a8c\u6536\u6807\u51c6\uff0c\u8fd9\u4e00\u7248\u53ef\u4ee5\u63d0\u4ea4\u53d1\u5e03\u3002'],
      rework: ['Sends the requirements back for changes.', '\u628a\u9700\u6c42\u9000\u56de\u4fee\u6539\u3002'],
      hold: ['Pauses this version. Nothing is published.', '\u6682\u505c\u8fd9\u4e00\u7248\u3002\u4e0d\u4f1a\u53d1\u5e03\u4efb\u4f55\u5185\u5bb9\u3002'],
    },
    limits: [['It does not start development.', '\u5b83\u4e0d\u4f1a\u542f\u52a8\u5f00\u53d1\u3002']],
  },
  g4: {
    outcomes: {
      accept: ['Confirms this technical design so it can be submitted for publication.', '\u786e\u8ba4\u8fd9\u4efd\u6280\u672f\u65b9\u6848\uff0c\u53ef\u4ee5\u63d0\u4ea4\u53d1\u5e03\u3002'],
      rework: ['Returns the design for revision.', '\u628a\u65b9\u6848\u9000\u56de\u4fee\u8ba2\u3002'],
    },
    limits: [['It does not start implementation or approve any merge.', '\u5b83\u4e0d\u4f1a\u542f\u52a8\u5b9e\u73b0\uff0c\u4e5f\u4e0d\u6279\u51c6\u4efb\u4f55\u5408\u5e76\u3002']],
  },
  g3: {
    outcomes: {
      approve: ['Confirms this visual design so it can be published.', '\u786e\u8ba4\u8fd9\u4efd\u754c\u9762\u8bbe\u8ba1\uff0c\u53ef\u4ee5\u53d1\u5e03\u3002'],
      'return-to-g2': ['Sends the design back because it changes product behavior. The requirements must be confirmed again first.', '\u56e0\u4e3a\u8bbe\u8ba1\u6539\u53d8\u4e86\u4ea7\u54c1\u884c\u4e3a\uff0c\u9000\u56de\u3002\u9700\u8981\u5148\u91cd\u65b0\u786e\u8ba4\u9700\u6c42\u3002'],
      hold: ['Pauses the design. Nothing is published.', '\u6682\u505c\u8bbe\u8ba1\u3002\u4e0d\u4f1a\u53d1\u5e03\u4efb\u4f55\u5185\u5bb9\u3002'],
    },
    limits: [['It does not change product behavior or start development.', '\u5b83\u4e0d\u4f1a\u6539\u53d8\u4ea7\u54c1\u884c\u4e3a\uff0c\u4e5f\u4e0d\u4f1a\u542f\u52a8\u5f00\u53d1\u3002']],
  },
  'release-start': {
    outcomes: {
      start: ['Starts the release of this exact artifact with the plan you were shown.', '\u6309\u4f60\u770b\u5230\u7684\u8ba1\u5212\u5f00\u59cb\u53d1\u5e03\u8fd9\u4e2a\u5177\u4f53\u7248\u672c\u3002'],
      hold: ['Does not release. Production stays as it is.', '\u4e0d\u53d1\u5e03\uff0c\u751f\u4ea7\u73af\u5883\u4fdd\u6301\u539f\u6837\u3002'],
    },
    limits: [['It covers this artifact only. A different version needs its own release decision.', '\u5b83\u53ea\u6db5\u76d6\u8fd9\u4e2a\u7248\u672c\u3002\u5176\u4ed6\u7248\u672c\u9700\u8981\u5355\u72ec\u7684\u53d1\u5e03\u51b3\u5b9a\u3002']],
  },
  'release-outcome': {
    limits: [['It records what happened to this release. It does not start another release.', '\u5b83\u53ea\u8bb0\u5f55\u8fd9\u6b21\u53d1\u5e03\u7684\u7ed3\u679c\uff0c\u4e0d\u4f1a\u5f00\u59cb\u65b0\u7684\u53d1\u5e03\u3002']],
  },
  'schedule-gate': {
    limits: [['It approves this schedule only. It does not approve a merge or a release.', '\u5b83\u53ea\u6279\u51c6\u8fd9\u4efd\u6392\u671f\uff0c\u4e0d\u6279\u51c6\u5408\u5e76\u6216\u53d1\u5e03\u3002']],
  },
  'adopt-brand-assets': {
    outcomes: {
      adopt: ['Adopts exactly this brand kit and replaces the baseline it names.', '\u91c7\u7528\u8fd9\u5957\u54c1\u724c\u7d20\u6750\uff0c\u5e76\u66ff\u6362\u5b83\u6240\u6307\u7684\u73b0\u6709\u57fa\u7ebf\u3002'],
      'changes-requested': ['Keeps the current brand. The kit goes back for changes.', '\u4fdd\u6301\u73b0\u6709\u54c1\u724c\uff0c\u8fd9\u5957\u7d20\u6750\u9000\u56de\u4fee\u6539\u3002'],
      decline: ['Keeps the current brand and drops this kit.', '\u4fdd\u6301\u73b0\u6709\u54c1\u724c\uff0c\u653e\u5f03\u8fd9\u5957\u7d20\u6750\u3002'],
    },
    limits: [['It covers this kit only. Another version needs its own decision.', '\u5b83\u53ea\u6db5\u76d6\u8fd9\u5957\u7d20\u6750\u3002\u5176\u4ed6\u7248\u672c\u9700\u8981\u5355\u72ec\u51b3\u5b9a\u3002']],
  },
  'retro-governance': {
    limits: [['It decides how the proposed process change is handled. It does not change any permission by itself.', '\u5b83\u53ea\u51b3\u5b9a\u5982\u4f55\u5904\u7406\u8fd9\u9879\u6d41\u7a0b\u8c03\u6574\uff0c\u672c\u8eab\u4e0d\u4f1a\u6539\u53d8\u4efb\u4f55\u6743\u9650\u3002']],
  },
  rework_limit: {
    outcomes: {
      continue: ['Allows one more round of changes beyond the usual limit.', '\u5728\u5e38\u89c4\u6b21\u6570\u4e4b\u5916\u518d\u5141\u8bb8\u4e00\u8f6e\u4fee\u6539\u3002'],
      stop: ['Stops this work. No further changes are attempted.', '\u505c\u6b62\u8fd9\u9879\u5de5\u4f5c\uff0c\u4e0d\u518d\u7ee7\u7eed\u4fee\u6539\u3002'],
    },
    limits: [['It does not approve the work itself.', '\u5b83\u4e0d\u4f1a\u6279\u51c6\u5de5\u4f5c\u672c\u8eab\u3002']],
  },
  takeover: {
    outcomes: {
      resume: ['Lets the agents continue the work from where it stopped.', '\u8ba9\u4ee3\u7406\u4ece\u4e2d\u65ad\u7684\u5730\u65b9\u7ee7\u7eed\u5de5\u4f5c\u3002'],
      stop: ['Stops the work. Agents do not continue.', '\u505c\u6b62\u5de5\u4f5c\uff0c\u4ee3\u7406\u4e0d\u518d\u7ee7\u7eed\u3002'],
    },
    limits: [['It does not approve any result the agents produced earlier.', '\u5b83\u4e0d\u4f1a\u6279\u51c6\u4ee3\u7406\u6b64\u524d\u4ea7\u51fa\u7684\u4efb\u4f55\u7ed3\u679c\u3002']],
  },
};

const genericLimit = [
  'This records only the choice above and moves the workflow to its next step. It does not by itself approve a merge, a release, a deployment or a waived check.',
  '\u8fd9\u53ea\u4f1a\u8bb0\u5f55\u4e0a\u8ff0\u9009\u62e9\u5e76\u8ba9\u5de5\u4f5c\u6d41\u8fdb\u5165\u4e0b\u4e00\u6b65\uff0c\u672c\u8eab\u4e0d\u6279\u51c6\u5408\u5e76\u3001\u53d1\u5e03\u3001\u90e8\u7f72\u6216\u8c41\u514d\u68c0\u67e5\u3002',
];

const modeName = (zh, mode) => zh
  ? { manual: '\u624b\u52a8', assisted: '\u534f\u52a9', autonomous: '\u81ea\u4e3b' }[mode] ?? mode
  : mode;

const stepName = (copy, id) => copy.title(id) ?? humanize(id);
const labelFor = (copy, id, subject, labels) => text(labels?.[id]) || text(copy.option({ id }, subject).label) || humanize(id);

function effectFor({ zh, copy, nodeId, outcome, next }) {
  const known = stakes[nodeId]?.outcomes?.[outcome];
  if (known) return known[zh ? 1 : 0];
  const label = labelFor(copy, outcome, nodeId);
  // A missing next step means the definition was unavailable. Only null means the path ends.
  if (zh) return '\u5c06\u201c' + label + '\u201d\u8bb0\u4e3a\u4f60\u7684\u51b3\u5b9a\u3002' + (next === undefined ? '' :
    next ? '\u968f\u540e\u5de5\u4f5c\u6d41\u8fdb\u5165\uff1a' + stepName(copy, next) + '\u3002' : '\u8fd9\u6761\u5de5\u4f5c\u6d41\u5206\u652f\u968f\u540e\u7ed3\u675f\u3002');
  return 'Records \u201c' + label + '\u201d as your decision.' + (next === undefined ? '' :
    next ? ' The workflow then moves on to: ' + stepName(copy, next) + '.' : ' This path of the workflow then ends.');
}

function whyYou({ zh, copy, mode, node, rules, rulesKnown, escalated, escalationReason, projectPolicy, riskInvolved }) {
  const roleLabel = node.role ? copy.title(node.role) : undefined;
  const role = roleLabel ?? (zh ? '\u8d1f\u8d23\u7684\u89d2\u8272' : 'responsible role');
  const modeText = modeName(zh, mode);
  const needsPerson = rules.some((rule) => rule.requiresHuman);
  const agentsBlocked = rules.length > 0 && rules.every((rule) => rule.allowedKinds && !rule.allowedKinds.includes('agent'));
  const roleBlocked = Boolean(node.role) && rules.some((rule) => rule.allowedRoles && !rule.allowedRoles.includes(node.role));
  const parts = [];
  if (needsPerson || agentsBlocked) {
    parts.push(zh ? '\u5728' + modeText + '\u6a21\u5f0f\u4e0b\uff0c\u8fd9\u9879\u51b3\u5b9a\u7684\u89c4\u5219\u8981\u6c42\u7531\u771f\u4eba\u4f5c\u51fa\uff0c\u4ee3\u7406\u4e0d\u80fd\u4ee3\u66ff\uff0c\u6240\u4ee5\u65e0\u6cd5\u81ea\u52a8\u5904\u7406\u3002'
      : 'In ' + modeText + ' mode the rule for this decision requires a person. An agent may not decide it, so it cannot be handled automatically.');
  } else if (roleBlocked) {
    parts.push(zh ? '\u5728' + modeText + '\u6a21\u5f0f\u4e0b\uff0c\u89c4\u5219\u4e0d\u5141\u8bb8' + role + '\u4f5c\u51fa\u8fd9\u9879\u51b3\u5b9a\uff0c\u6240\u4ee5\u4ea4\u7ed9\u4f60\u3002'
      : 'In ' + modeText + ' mode the rule does not allow the ' + role + ' to decide this, so it comes to you.');
  }
  if (projectPolicy) parts.push(zh ? '\u4f60\u7684\u9879\u76ee\u8bbe\u7f6e\u4e86\u8fd9\u4e00\u6b65\u5fc5\u987b\u7531\u9879\u76ee\u8d1f\u8d23\u4eba\u786e\u8ba4\u3002'
    : 'Your project is set up so that the project owner confirms this step.');
  if (escalated) {
    const raw = text(escalationReason);
    const said = raw && (/[.!?\u3002\uff01\uff1f]$/.test(raw) ? raw : raw + (zh ? '\u3002' : '.'));
    parts.push(zh ? role + '\u5df2\u628a\u8fd9\u9879\u51b3\u5b9a\u4e0a\u4ea4\u7ed9\u4f60' + (said ? '\uff1a' + said : '\u3002')
      : 'The ' + role + ' escalated this decision to you' + (said ? ': ' + said : '.'));
  }
  if (!parts.length) parts.push(rulesKnown && !node.role
    ? (zh ? '\u4f60\u7684\u4e2a\u4eba\u5de5\u4f5c\u6d41\u6ca1\u6709\u7ed9\u8fd9\u4e00\u6b65\u5206\u914d\u4ee3\u7406\u89d2\u8272\uff0c\u6240\u4ee5\u7531\u4f60\u51b3\u5b9a\u3002' : 'No agent role is assigned to this step in your personal workflow, so the choice comes to you.')
    : (zh ? '\u4f60\u7684\u4e2a\u4eba\u5de5\u4f5c\u6d41\u628a\u8fd9\u9879\u9009\u62e9\u4fdd\u7559\u7ed9\u4f60\uff0c\u4e5f\u5c31\u662f\u9879\u76ee\u8d1f\u8d23\u4eba\u3002' : 'Your personal workflow keeps this choice with you, the project owner.'));
  if (riskInvolved) parts.push(zh
    ? '\u8fd9\u6d89\u53ca\u63a5\u53d7\u98ce\u9669\u6216\u4f8b\u5916\uff0c\u53ea\u6709\u5177\u5907\u76f8\u5e94\u6743\u9650\u7684\u4eba\u624d\u80fd\u63a5\u53d7\u3002'
    : 'It involves accepting a risk or an exception, which only a person with this authority can accept.');
  return parts.join(' ');
}

const missingPermission = (zh, kind) => kind === 'attestation'
  ? (zh ? '\u7f3a\u5c11\u7684\u662f\u4f60\u5bf9\u7cfb\u7edf\u65e0\u6cd5\u81ea\u884c\u6838\u5bf9\u7684\u4e8b\u5b9e\u7684\u786e\u8ba4\u3002' : 'What is missing: your confirmation of facts the system cannot check by itself.')
  : (zh ? '\u7f3a\u5c11\u7684\u662f\u4f60\u4f5c\u4e3a\u9879\u76ee\u8d1f\u8d23\u4eba\u5bf9\u8fd9\u4e00\u7248\u5de5\u4f5c\u7684\u6279\u51c6\u3002\u4ee5\u524d\u7684\u6279\u51c6\u4e0d\u6db5\u76d6\u5b83\u3002'
    : 'What is missing: your approval, as project owner, for exactly this version of the work. Earlier approvals do not cover it.');

const declineEffect = (zh, kind) => kind === 'attestation'
  ? (zh ? '\u4e0d\u8bb0\u5f55\u4efb\u4f55\u5185\u5bb9\uff0c\u5de5\u4f5c\u6d41\u4e0d\u4f1a\u7ee7\u7eed\u3002\u9700\u8981\u5148\u66f4\u6b63\u8fd9\u4e9b\u4e8b\u5b9e\uff0c\u6216\u7528\u5176\u4ed6\u65b9\u5f0f\u6838\u5bf9\u3002'
    : 'Nothing is recorded and the workflow does not continue. The facts must be corrected or checked another way first.')
  : (zh ? '\u4e0d\u8bb0\u5f55\u4efb\u4f55\u51b3\u5b9a\uff0c\u5de5\u4f5c\u6d41\u505c\u5728\u8fd9\u4e00\u6b65\u3002\u8d1f\u8d23\u7684\u4eba\u9700\u8981\u4fee\u6539\u65b9\u6848\u6216\u91cd\u65b0\u8bf7\u6c42\u3002'
    : 'Nothing is recorded and the workflow stays at this step. The person responsible must revise the proposal or ask again.');

const noAnswer = (zh) => zh
  ? '\u5728\u4f60\u51b3\u5b9a\u4e4b\u524d\uff0c\u5de5\u4f5c\u6d41\u4fdd\u6301\u6682\u505c\uff0c\u4e0d\u4f1a\u81ea\u52a8\u91c7\u7528\u4efb\u4f55\u9009\u9879\u3002'
  : 'Until you decide, the workflow stays paused. No option is applied automatically.';

function ownerExtras(ownerBrief) {
  if (ownerBrief === undefined || ownerBrief === null) return {};
  if (typeof ownerBrief !== 'object' || Array.isArray(ownerBrief)) throw Error('Approval explanation extras must be an object');
  const extras = {
    recommendation: optional('recommendation', ownerBrief.recommendation),
    alternatives: optionalList('alternatives', ownerBrief.alternatives),
    changeSinceLastDecision: optional('changeSinceLastDecision', ownerBrief.changeSinceLastDecision),
    checksDone: optionalList('checksDone', ownerBrief.checksDone),
    checksMissing: optionalList('checksMissing', ownerBrief.checksMissing),
    affected: optional('affected', ownerBrief.affected),
    residualRisk: optional('residualRisk', ownerBrief.residualRisk),
    recovery: optional('recovery', ownerBrief.recovery),
  };
  return Object.fromEntries(Object.entries(extras).filter(([, value]) => value !== undefined));
}

function plainDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details) || !Object.keys(details).length)
    throw Error('Approval explanation is incomplete: supporting details are missing');
  return JSON.parse(JSON.stringify(details));
}

function finish(brief) {
  assertApprovalBrief(brief);
  return brief;
}

// A personal harness choice has one proposed answer, so the owner confirms or declines that exact answer.
// Graph offers every outcome, so the owner selects one. `outcome` selects the first form.
export function buildDecisionBrief(input) {
  const { locale, copy, node, outcome, options = [], mode = 'manual', escalated = false, escalationReason,
    riskText, ownerBrief, claims, nextByOutcome = {}, details, graph, labels, effects, reason, declineOutcome, projectPolicy } = input;
  if (!node?.id) throw Error('Approval explanation is incomplete: the decision step is missing');
  // Without the pinned definition the rule behind this request is unknown. Say less rather than guess.
  const rulesKnown = Array.isArray(input.rules);
  const rules = input.rules ?? [];
  const zh = isChinese(locale);
  const t = (en, cn) => (zh ? cn : en);
  const ids = outcome === undefined ? options : [outcome];
  if (!ids.length) throw Error('Approval explanation is incomplete: no available choices');
  if (outcome !== undefined && options.length && !options.includes(outcome))
    throw Error('Approval explanation is incomplete: the proposed choice is not available at this step');
  const known = copy.title(node.id);
  const title = known ?? (node.type === 'task'
    ? t('Review the submitted work: ' + humanize(node.id), '\u8bf7\u8bc4\u5ba1\u63d0\u4ea4\u7684\u5de5\u4f5c\uff1a' + humanize(node.id))
    : t('Review this request: ' + humanize(node.id), '\u8bf7\u8bc4\u5ba1\u8fd9\u9879\u8bf7\u6c42\uff1a' + humanize(node.id)));
  const effectOf = (id) => text(effects?.[id]) || effectFor({ zh, copy, nodeId: node.id, outcome: id, next: nextByOutcome[id] });
  const choices = ids.map((id) => ({ id, label: labelFor(copy, id, node.id, labels), effect: effectOf(id) }));
  // Some gates record the declined answer as a real outcome. Name it instead of saying nothing is recorded.
  const ifDeclined = outcome === undefined ? noAnswer(zh) : declineOutcome !== undefined
    ? effectOf(declineOutcome) : declineEffect(zh, 'decision');
  const stake = stakes[node.id];
  const limits = stake?.limits?.map((row) => row[zh ? 1 : 0]) ?? [genericLimit[zh ? 1 : 0]];
  if (node.id === 'g5' && (details?.syncGrant || ids.includes('accept-clean-sync'))) {
    limits[1] = t('No permission to change behavior, skip checks, repair code or increase risk.',
      '\u4e0d\u6388\u6743\u6539\u53d8\u884c\u4e3a\u3001\u8df3\u8fc7\u68c0\u67e5\u3001\u4fee\u590d\u4ee3\u7801\u6216\u63d0\u9ad8\u98ce\u9669\u3002');
  }
  const attested = claims && typeof claims === 'object' ? claimStatements(claims, zh) : undefined;
  const brief = {
    version: approvalBriefVersion, kind: 'decision', locale: zh ? 'zh' : 'en', wording: known ? 'catalog' : 'generic',
    form: outcome === undefined ? 'choose' : 'confirm',
    title: field('title', title),
    lead: field('lead', outcome === undefined
      ? t('Waiting for you: ' + title + '.', '\u5728\u7b49\u4f60\u51b3\u5b9a\uff1a' + title + '\u3002')
      : t('Waiting for you: ' + title + '. Proposed answer: \u201c' + choices[0].label + '\u201d.',
        '\u5728\u7b49\u4f60\u51b3\u5b9a\uff1a' + title + '\u3002\u5efa\u8bae\u7684\u7b54\u6848\uff1a\u201c' + choices[0].label + '\u201d\u3002')),
    choices: choices.map((row) => ({ id: row.id, label: field('choice label', row.label), effect: field('choice effect', row.effect) })),
    ifConfirmed: outcome === undefined ? undefined : field('consequence of confirming', choices[0].effect),
    ifDeclined: field(outcome === undefined ? 'consequence of waiting' : 'consequence of declining', ifDeclined),
    notAuthorized: limits.map((row) => field('limits', row)),
    why: field('reason', text(reason) || whyYou({ zh, copy, mode, node, rules, rulesKnown, escalated, escalationReason,
      projectPolicy, riskInvolved: Boolean(riskText) })),
    missing: field('missing permission', missingPermission(zh, 'decision')),
    ...(riskText && { risk: text(riskText) }),
    ...(attested && { statements: attested.statements, unverified: attested.unverified }),
    ...ownerExtras(ownerBrief),
    details: { ...plainDetails(details), graph, node: node.id },
  };
  return finish(brief);
}

// The statements an owner is asked to stand behind. Raw values stay in the supporting record.
const knownClaims = {
  currentContracts: ['The product and technical contracts this work relies on are the current ones.', '\u8fd9\u9879\u5de5\u4f5c\u4f9d\u636e\u7684\u4ea7\u54c1\u548c\u6280\u672f\u5408\u7ea6\u662f\u5f53\u524d\u6709\u6548\u7684\u7248\u672c\u3002'],
  initialBaselineReviewed: ['You reviewed the starting baseline of those contracts.', '\u4f60\u5df2\u5ba1\u9605\u8fd9\u4e9b\u5408\u7ea6\u7684\u8d77\u59cb\u57fa\u7ebf\u3002'],
  localRevisionReviewed: ['You reviewed the local revision of the contract.', '\u4f60\u5df2\u5ba1\u9605\u5408\u7ea6\u5728\u672c\u5730\u7684\u4fee\u8ba2\u3002'],
  reviewedScope: ['The scope of the baseline you reviewed (listed in the supporting record).', '\u4f60\u5ba1\u9605\u8fc7\u7684\u57fa\u7ebf\u8303\u56f4\uff08\u89c1\u9644\u5e26\u8bb0\u5f55\uff09\u3002'],
  contractId: ['The contract this work is bound to (listed in the supporting record).', '\u8fd9\u9879\u5de5\u4f5c\u7ed1\u5b9a\u7684\u5408\u7ea6\uff08\u89c1\u9644\u5e26\u8bb0\u5f55\uff09\u3002'],
  reviewedRevision: ['The exact revision you reviewed (listed in the supporting record).', '\u4f60\u5ba1\u9605\u8fc7\u7684\u5177\u4f53\u4fee\u8ba2\uff08\u89c1\u9644\u5e26\u8bb0\u5f55\uff09\u3002'],
  approvedPullRequest: ['The pull request that was approved and the exact change that was reviewed (listed in the supporting record).', '\u5df2\u6279\u51c6\u7684\u62c9\u53d6\u8bf7\u6c42\u4ee5\u53ca\u88ab\u5ba1\u9605\u7684\u5177\u4f53\u6539\u52a8\uff08\u89c1\u9644\u5e26\u8bb0\u5f55\uff09\u3002'],
  checkout: ['The state of the project checkout that was inspected.', '\u5df2\u68c0\u67e5\u7684\u9879\u76ee\u4ee3\u7801\u72b6\u6001\u3002'],
};

function claimStatements(claims, zh) {
  const statements = [];
  const unverified = [];
  for (const [name, value] of Object.entries(claims)) {
    const known = knownClaims[name]?.[zh ? 1 : 0];
    const label = humanize(name).toLowerCase();
    if (value === false) {
      statements.push(zh ? '\u4e0d\u6210\u7acb\uff1a' + (known ?? label) : 'Not satisfied: ' + (known ?? label));
      continue;
    }
    const statement = known ?? (zh ? '\u5df2\u8bb0\u5f55\u7684\u8bf4\u660e\uff1a' + label + '\uff08\u89c1\u9644\u5e26\u8bb0\u5f55\uff09\u3002' : 'A recorded statement about ' + label + ' (see the supporting record).');
    statements.push(statement);
    unverified.push({ statement, howToCheck: zh
      ? '\u5728\u4e2a\u4eba\u5de5\u4f5c\u6d41\u91cc\u6ca1\u6709\u53ef\u4fe1\u7684\u89c2\u5bdf\u8005\u3002\u8bf7\u4f60\u81ea\u5df1\u6838\u5bf9\u9644\u5e26\u8bb0\u5f55\u4e2d\u7684\u7248\u672c\uff0c\u6216\u8ba9\u7ba1\u7406\u5458\u914d\u7f6e\u7b7e\u540d\u9a8c\u8bc1\uff0c\u4e4b\u540e\u7cfb\u7edf\u53ef\u4ee5\u81ea\u884c\u6838\u5bf9\u3002'
      : 'A personal workflow has no trusted observer. Check the version in the supporting record yourself, or ask an operator to configure signed verification so the system can check it.' });
  }
  if (!statements.length) throw Error('Approval explanation is incomplete: the claims to confirm are missing');
  return { statements, unverified };
}

// A harness attestation: the owner confirms facts the personal harness cannot observe.
export function buildAttestationBrief(input) {
  const { locale, copy, node, claims, outcome, ownerBrief, details, graph } = input;
  if (!node?.id) throw Error('Approval explanation is incomplete: the step is missing');
  const zh = isChinese(locale);
  const t = (en, cn) => (zh ? cn : en);
  const starting = node.id === 'start';
  const step = starting ? undefined : stepName(copy, node.id);
  const { statements, unverified } = claimStatements(claims ?? {}, zh);
  const title = starting
    ? t('Start this workflow on the contracts you reviewed?', '\u6309\u4f60\u5ba1\u9605\u8fc7\u7684\u5408\u7ea6\u5f00\u59cb\u8fd9\u9879\u5de5\u4f5c\u6d41\uff1f')
    : t('Continue \u201c' + step + '\u201d on facts the system could not check itself?', '\u4f9d\u636e\u7cfb\u7edf\u65e0\u6cd5\u81ea\u884c\u6838\u5bf9\u7684\u4e8b\u5b9e\uff0c\u7ee7\u7eed\u201c' + step + '\u201d\u5417\uff1f');
  const accept = starting
    ? t('The workflow starts and treats the contracts below as reviewed by you.', '\u5de5\u4f5c\u6d41\u5f00\u59cb\uff0c\u5e76\u628a\u4e0b\u8ff0\u5408\u7ea6\u89c6\u4e3a\u4f60\u5df2\u5ba1\u9605\u3002')
    : t('The submitted work moves on to its next step. You are not approving the work itself.', '\u63d0\u4ea4\u7684\u5de5\u4f5c\u8fdb\u5165\u4e0b\u4e00\u6b65\u3002\u4f60\u5e76\u6ca1\u6709\u6279\u51c6\u8fd9\u9879\u5de5\u4f5c\u672c\u8eab\u3002');
  const brief = {
    version: approvalBriefVersion, kind: 'attestation', locale: zh ? 'zh' : 'en', wording: 'catalog', form: 'confirm',
    title: field('title', title),
    lead: field('lead', t('Waiting for you: confirm the statements below. The system cannot check them in a personal workflow.',
      '\u5728\u7b49\u4f60\u786e\u8ba4\uff1a\u8bf7\u786e\u8ba4\u4e0b\u5217\u8bf4\u660e\u3002\u5728\u4e2a\u4eba\u5de5\u4f5c\u6d41\u91cc\uff0c\u7cfb\u7edf\u65e0\u6cd5\u81ea\u884c\u6838\u5bf9\u5b83\u4eec\u3002')),
    choices: [{ id: outcome ?? 'confirm', label: t('Confirm', '\u786e\u8ba4'), effect: field('choice effect', accept) }],
    ifConfirmed: field('consequence of confirming', accept),
    ifDeclined: field('consequence of declining', declineEffect(zh, 'attestation')),
    notAuthorized: [field('limits', t('This confirms facts only. It does not approve a merge, a release, a deployment or a waived check.',
      '\u8fd9\u53ea\u662f\u786e\u8ba4\u4e8b\u5b9e\uff0c\u4e0d\u6279\u51c6\u5408\u5e76\u3001\u53d1\u5e03\u3001\u90e8\u7f72\u6216\u8c41\u514d\u68c0\u67e5\u3002'))],
    why: field('reason', t('A personal workflow has no trusted observer that could check these facts, so the system asks you to stand behind them.',
      '\u4e2a\u4eba\u5de5\u4f5c\u6d41\u91cc\u6ca1\u6709\u53ef\u4fe1\u7684\u89c2\u5bdf\u8005\u53ef\u4ee5\u6838\u5bf9\u8fd9\u4e9b\u4e8b\u5b9e\uff0c\u6240\u4ee5\u7cfb\u7edf\u8bf7\u4f60\u81ea\u5df1\u786e\u8ba4\u3002')),
    missing: field('missing permission', missingPermission(zh, 'attestation')),
    statements, unverified,
    ...ownerExtras(ownerBrief),
    details: { ...plainDetails(details), graph, node: node.id },
  };
  return finish(brief);
}

// A pure status update carries no choices and no approval buttons.
export function buildStatusNotice({ locale, headline, happened, next, details }) {
  const notice = { version: approvalBriefVersion, kind: 'status', locale: isChinese(locale) ? 'zh' : 'en',
    title: field('headline', headline), lead: field('what happened', happened), ...(next && { next: field('next step', next) }),
    choices: [], notAuthorized: [], details: details ? plainDetails(details) : undefined };
  assertApprovalBrief(notice);
  return notice;
}

// Reject an explanation that leaves out what an owner needs before it reaches them.
export function assertApprovalBrief(brief) {
  if (!brief || typeof brief !== 'object' || brief.version !== approvalBriefVersion)
    throw Error('Approval explanation is incomplete: unknown format');
  for (const name of ['title', 'lead']) field(name, brief[name]);
  if (brief.kind === 'status') {
    if (brief.choices?.length) throw Error('A status update must not offer choices');
    return brief;
  }
  if (!['decision', 'attestation'].includes(brief.kind)) throw Error('Approval explanation is incomplete: unknown kind');
  if (!Array.isArray(brief.choices) || !brief.choices.length) throw Error('Approval explanation is incomplete: choices are missing');
  for (const choice of brief.choices) { field('choice label', choice?.label); field('choice effect', choice?.effect); }
  for (const name of ['ifDeclined', 'why', 'missing']) field(name, brief[name]);
  if (brief.form === 'confirm') field('consequence of confirming', brief.ifConfirmed);
  if (!Array.isArray(brief.notAuthorized) || !brief.notAuthorized.length)
    throw Error('Approval explanation is incomplete: what this does not authorize is missing');
  brief.notAuthorized.forEach((row) => field('limits', row));
  if (brief.kind === 'attestation' && !brief.unverified?.length)
    throw Error('Approval explanation is incomplete: the unverified facts are not disclosed');
  plainDetails(brief.details);
  return brief;
}

// Plain text for chat, hooks and card bodies. Supporting details are rendered separately.
export function renderApprovalBrief(brief) {
  assertApprovalBrief(brief);
  const zh = brief.locale === 'zh';
  const colon = zh ? '\uff1a' : ': ';
  const bullets = (rows) => rows.map((row) => '- ' + row);
  const lines = [brief.title, brief.lead];
  if (brief.kind === 'status') {
    if (brief.next) lines.push((zh ? '\u63a5\u4e0b\u6765' : 'Next') + colon + brief.next);
    return { title: brief.title, summary: lines.join('\n'), details: renderDetails(brief) };
  }
  lines.push((zh ? '\u4e3a\u4ec0\u4e48\u9700\u8981\u4f60' : 'Why this needs you') + colon + brief.why + ' ' + brief.missing);
  if (brief.statements) lines.push((zh ? '\u4f60\u786e\u8ba4\u7684\u8bf4\u660e' : 'What you would confirm') + colon, ...bullets(brief.statements));
  if (brief.unverified) lines.push((zh ? '\u7cfb\u7edf\u65e0\u6cd5\u6838\u5bf9' : 'Not verified by the system') + colon,
    ...bullets(brief.unverified.map((row) => row.statement + ' ' + (zh ? '\u5982\u4f55\u6838\u5bf9\uff1a' : 'How to check: ') + row.howToCheck)));
  if (brief.form === 'confirm') {
    lines.push((zh ? '\u5982\u679c\u4f60\u786e\u8ba4' : 'If you confirm') + colon + brief.ifConfirmed);
    lines.push((zh ? '\u5982\u679c\u4f60\u62d2\u7edd' : 'If you decline') + colon + brief.ifDeclined);
  } else {
    lines.push((zh ? '\u4f60\u7684\u9009\u62e9' : 'Your choices') + colon, ...bullets(brief.choices.map((row) => row.label + colon + row.effect)));
    lines.push(brief.ifDeclined);
  }
  lines.push((zh ? '\u8fd9\u4e0d\u4f1a\u6388\u6743' : 'This does not authorize') + colon, ...bullets(brief.notAuthorized));
  if (brief.risk) lines.push((zh ? '\u98ce\u9669\u8bf4\u660e' : 'Risk and safeguards') + colon, brief.risk);
  const extras = [['affected', 'Who and what is affected', '\u53d7\u5f71\u54cd\u7684\u7528\u6237\u548c\u8303\u56f4'],
    ['changeSinceLastDecision', 'What changed since your last decision', '\u81ea\u4e0a\u6b21\u51b3\u5b9a\u4ee5\u6765\u7684\u53d8\u5316'],
    ['residualRisk', 'Remaining risk', '\u5269\u4f59\u98ce\u9669'], ['recovery', 'How to recover', '\u5982\u4f55\u6062\u590d'],
    ['recommendation', 'Recommendation', '\u5efa\u8bae']];
  for (const [key, en, cn] of extras) if (brief[key]) lines.push((zh ? cn : en) + colon + brief[key]);
  for (const [key, en, cn] of [['checksDone', 'Checks completed', '\u5df2\u5b8c\u6210\u7684\u68c0\u67e5'],
    ['checksMissing', 'Checks still missing', '\u5c1a\u672a\u5b8c\u6210\u7684\u68c0\u67e5'], ['alternatives', 'Alternatives', '\u5176\u4ed6\u9009\u62e9']])
    if (brief[key]) lines.push((zh ? cn : en) + colon, ...bullets(brief[key]));
  return { title: brief.title, summary: lines.join('\n'), details: renderDetails(brief) };
}

export function renderDetails(brief) {
  return Object.entries(brief.details ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => key + ' = ' + (typeof value === 'string' ? value : JSON.stringify(value))).join('\n');
}
