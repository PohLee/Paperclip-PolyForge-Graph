const messages = new Map([
  ["g3",["Confirm the visual design","确认界面设计","Review the proposed appearance and interactions before approving this version.","请核对这版界面外观和交互方式，再决定是否批准。"]],
  ["spike-result",["Review the experiment results","确认实验结果","Decide whether work can continue or the engineering or product team needs to revise the plan.","决定能否继续，或交给工程或产品团队修改方案。"]],
  ["spike-route",["Decide whether an experiment is needed","决定是否需要做实验"]],
  ["run-spike",["Run the approved experiment","执行已批准的实验"]],
  ["return_to_product",["Send findings to the product team","将结论交给产品团队处理"]],
  ["verification-exception",["Review an exception to the test requirements","决定是否接受测试例外"]],
  ["review-prd",["Check whether the requirements are clear","检查需求是否清楚"]],
  ["wait-human",["Waiting for your decision","等待你决定"]],
  ["wait-baseline",["Check which requirements changed","核对需求变更"]],
  ["prepare-g3",["Prepare the visual design for review","整理待确认的界面设计"]],
  [
    "requirements-gate",
    [
      "Confirm the requirements and acceptance criteria",
      "确认产品需求和验收标准",
      "Acceptance allows this version to be submitted for publication. Development does not start here.",
      "确认后可提交这一版需求供发布。这一步不会启动开发。"
    ]
  ],
  [
    "g5",
    [
      "Decide whether to request a code merge",
      "决定是否申请合并代码",
      "Approval allows a merge request for this revision. The code still needs to be merged.",
      "批准后可以申请合并这个版本，代码仍需实际合并。"
    ]
  ],
  [
    "implementation-gate",
    [
      "Review the completed implementation",
      "确认实现结果",
      "Acceptance completes the implementation review. It does not release the product.",
      "确认后完成实现评审，不会发布产品。"
    ]
  ],
  [
    "acceptance-gate",
    [
      "Review the test results",
      "确认测试结果"
    ]
  ],
  [
    "prepare-g2",
    [
      "Prepare requirements for confirmation",
      "整理待确认的需求"
    ]
  ],
  [
    "prepare-g5",
    [
      "Check the risks of merging",
      "检查合并风险"
    ]
  ],
  [
    "independent-implementation-review",
    [
      "Independent review of the implementation",
      "由另一位工程师独立检查实现结果"
    ]
  ],
  [
    "assess-spike-readiness",
    [
      "Check experiment prerequisites",
      "检查实验条件"
    ]
  ],
  [
    "return_to_pe",
    [
      "Send the findings to the lead engineer",
      "将结论交给主工程师处理"
    ]
  ],
  [
    "awaiting-confirmation",
    [
      "Waiting for your decision",
      "等待你决定"
    ]
  ],
  [
    "rework_limit",
    [
      "Decide whether to allow another revision",
      "决定是否允许再次修改"
    ]
  ],
  [
    "takeover",
    [
      "Decide whether agents should resume work",
      "决定是否让代理继续工作"
    ]
  ],
  [
    "conflict",
    [
      "Resolve the disagreement about how to proceed",
      "决定如何解决分歧"
    ]
  ],
  [
    "acceptance",
    [
      "Review the acceptance evidence",
      "核对验收证据"
    ]
  ]
]);
const labels = new Map([["pe",["Return to the lead engineer","交回主工程师"]],
  ["product",["Return to the product team","交回产品团队"]],
  ["pass",["Continue","继续"]],
  ["required",["Run the experiment","需要实验"]],
  ["skip",["Continue without an experiment","无需实验"]],
  ["accept",["Accept this version","接受这一版"]],
  ["approve",["Approve","批准"]],
  ["hold",["Put on hold","暂缓"]],
  ["rework",["Request changes","要求修改"]],
  ["stop",["Stop work","停止工作"]],
  ["continue",["Continue rework","继续修改"]],
  ["resume",["Resume agents","让代理继续"]],
  ["exception",["Review an exception","审查例外情况"]]]);
export function ownerCopy(locale) {
  const i = /^zh(?:-|_|$)/i.test(locale) ? 1 : 0;
  const text = (en, zh) => i ? zh : en;
  return {
    text,
    title: id => messages.get(id)?.[i],
    option: item => labels.has(item.id) ? { ...item, label: labels.get(item.id)[i] } : item,
    effect: id => messages.get(id)?.[i + 2] ?? text('Review the evidence and choose how to proceed.', '请核对证据，决定下一步如何处理。'),
  };
}
