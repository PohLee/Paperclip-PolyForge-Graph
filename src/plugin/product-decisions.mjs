import { ownerCopy } from './owner-language.mjs';
import { createDecisionHandoff } from './decision-handoff.mjs';
const finalStatus = { approve: 'approved', reject: 'rejected', defer: 'deferred' };
// A configured project owner is part of the key, so a card addressed to anyone else is never reused.
const cardKey = (proposalId, deferrals, projectOwner) => `polyforge-product-decision:${proposalId}` +
  `${projectOwner ? `:owner:${projectOwner}` : ''}${deferrals ? `:${deferrals}` : ''}`;
const baselineIsActive = (proposal, active) => proposal.supersedes
  ? active.some((item) => item.id === proposal.supersedes) : active.length === 0;
const staleWarning = 'The proposal baseline changed. Any existing question card is stale and cannot approve this proposal.';
const proposalDescription = (proposal, copy) => [
  copy.text('Proposal ', '提案 ') + `${proposal.id}`,
  copy.text('Behavior: ', '拟议行为：') + `${proposal.outcome}`,
  copy.text('Supersedes: ', '取代：') + `${proposal.supersedes ?? copy.text('no prior decision', '无历史决定')}`,
  copy.text('Scope: ', '范围：') + `${(proposal.changeScope ?? []).join(', ') || copy.text('unspecified', '未说明')}`,
  copy.text('Reason: ', '原因：') + `${proposal.reason}`,
  ...proposal.evidence.map((item) => `${item.kind}: ${item.summary ?? item.id ?? copy.text('recorded evidence', '已记录依据')}`),
].join('\n').slice(0, 4000);

async function proposalIssue(handoff, host, proposal, copy) {
  if (proposal.issueId) return proposal.issueId;
  return handoff.issue({
    originKind: `plugin:${host.manifest.id}:product-decision`, originId: proposal.id,
    title: copy.text('Review the proposed change to ', '确认产品变更：') + proposal.feature,
    description: proposalDescription(proposal, copy),
    duplicateError: `Duplicate product Decision issue for ${proposal.id}` });
}

async function questionCard(handoff, targetIssueId, proposal, recipient, interactions, deferrals) {
  const { copy } = recipient;
  const idempotencyKey = cardKey(proposal.id, deferrals, recipient.projectOwner);
  return handoff.card(targetIssueId, { interactions, idempotencyKey,
    title: copy.text('Review the proposed change to ', '确认产品变更：') + proposal.feature,
    summary: proposal.outcome,
    addresseeUserId: recipient.addresseeUserId,
    payload: { version: 1, title: copy.text('Review the proposed change to ', '确认产品变更：') + proposal.feature, submitLabel: copy.text('Record decision', '提交决定'),
      questionSet: { schema: 'paperclip.question_set.v1',
        description: proposalDescription(proposal, copy),
        questions: [
          { id: 'choice', prompt: copy.text('What should happen to this proposed behavior?', '是否采用这项变更？拒绝将保留原有行为，暂缓则留待后续决定。'), required: true,
            answerMode: 'single_select', options: [
              { id: 'approve', label: copy.text('Approve change', '批准变更') },
              { id: 'reject', label: copy.text('Reject change', '拒绝变更') },
              { id: 'defer', label: copy.text('Defer decision', '暂缓决定') },
            ] },
          { id: 'reason', prompt: copy.text('Why?', '请说明原因'), required: true, answerMode: 'text' },
        ] },
    },
  });
}

async function invalidateStale(engine, proposal, issueId, interactionId) {
  const decision = await engine.invalidateProductProposal({ proposalId: proposal.id,
    reason: 'The proposal baseline is no longer active',
    idempotencyKey: `stale-product:${proposal.id}` });
  return { kind: 'product_decision', proposalId: proposal.id, runId: proposal.runId, decisionId: decision.id,
    issueId, interactionId, status: 'stale', warning: staleWarning, syncError: null };
}

/** Materialize an unresolved product proposal as a native Paperclip human Decision. */
export async function syncProductDecisionCards({ host, companyId, engine, control, config,
  trustedActor, issueId = null }) {
  const records = await engine.listDecisions();
  const resolved = new Set(records.filter((item) => item.type === 'product' && item.proposalId &&
    ['approved', 'rejected', 'invalidated'].includes(item.status)).map((item) => item.proposalId));
  const proposals = records.filter((item) => item.type === 'product' && item.status === 'proposed' &&
    !resolved.has(item.id) && (!issueId || item.issueId === issueId));
  if (!proposals.length) return [];
  const setup = await control.getSetup();
  let boardId = setup.organization?.board?.id;
  if (!boardId) {
    const members = await host.access?.members?.list({ companyId }) ?? [];
    const owners = members.filter((item) => item.principalType === 'user' &&
      item.membershipRole === 'owner' && item.status === 'active');
    boardId = owners.length === 1 ? owners[0].principalId : null;
  }
  const settings = await host.config?.get(companyId);
  const projects = settings?.adlcProjects ?? {};
  const result = [];
  for (const proposal of proposals) {
    const active = (await engine.getProductMemory(proposal.feature)).active;
    if (!baselineIsActive(proposal, active)) {
      result.push(await invalidateStale(engine, proposal, proposal.issueId ?? null, null));
      continue;
    }
    const run = proposal.runId ? await engine.getRun(proposal.runId) : undefined;
    // Run-bound proposals go to the configured project owner, who alone may resolve them.
    const projectOwner = run?.input?.projectId ? projects[run.input.projectId]?.ownerId ?? null : null;
    const copy = ownerCopy(projects[run?.input?.projectId]?.ownerLocale ?? run?.input?.locale ?? settings?.ownerLocale);
    const recipient = { copy, projectOwner, addresseeUserId: projectOwner || boardId };
    if (!recipient.addresseeUserId) continue;
    const handoff = createDecisionHandoff({ host, companyId, config,
      trustedActor: (...args) => trustedActor(...args, run) });
    const targetIssueId = await proposalIssue(handoff, host, proposal, copy);
    const interactions = await host.issues.listInteractions(targetIssueId, companyId);
    const deferrals = records.filter((item) => item.type === 'product' && item.proposalId === proposal.id &&
      item.status === 'deferred').length;
    const card = await questionCard(handoff, targetIssueId, proposal, recipient, interactions, deferrals);
    let syncError = null, decisionId = null;
    const current = (await engine.getProductMemory(proposal.feature)).active;
    if (!baselineIsActive(proposal, current)) {
      result.push(await invalidateStale(engine, proposal, targetIssueId, card.id));
      continue;
    }
    if (card.resolvedByUserId && card.result?.answers?.length) {
      try {
        const resolved = await handoff.answer(targetIssueId, card,
          'Product Decision resolver lacks human-owner role');
        if (resolved.actor.kind !== 'human') throw new Error('Product Decision resolver lacks human-owner role');
        const outcome = resolved.choice, reason = resolved.requiredReason;
        const status = finalStatus[outcome];
        if (!status || !reason) throw new Error('Product Decision choice and reason are required');
        const decision = await engine.recordProductDecision({
          feature: proposal.feature, actor: resolved.actor, status, outcome: proposal.outcome, reason,
          supersedes: proposal.supersedes, proposalId: proposal.id,
          changeScope: proposal.changeScope ?? [], runId: proposal.runId,
          issueId: targetIssueId,
          evidence: [...proposal.evidence, { ...resolved.receipt,
            proposalId: proposal.id, choice: outcome, reason }],
          idempotencyKey: `native-product:${card.id}`,
        });
        decisionId = decision.id;
        if (status === 'deferred') {
          await questionCard(handoff, targetIssueId, proposal, recipient,
            interactions, deferrals + 1);
        }
      } catch (error) {
        syncError = error instanceof Error ? error.message : String(error);
        if (['Product proposal baseline is stale', 'Only an active product decision can be superseded']
          .includes(syncError)) {
          result.push(await invalidateStale(engine, proposal, targetIssueId, card.id));
          continue;
        }
      }
    }
    result.push({ kind: 'product_decision', proposalId: proposal.id, runId: proposal.runId, decisionId,
      issueId: targetIssueId, interactionId: card.id, status: card.status,
      url: `/issues/${targetIssueId}`, syncError });
  }
  return result;
}
