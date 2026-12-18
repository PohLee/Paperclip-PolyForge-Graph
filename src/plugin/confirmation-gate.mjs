import { confirmationRisk } from '../core/risk-brief.mjs';
import { ownerCopy } from './owner-language.mjs';
import { createHash } from 'node:crypto';
import { currentCandidates } from '../core/engine.mjs';
import { decisionOutcomes, runValidationDigest } from '../core/index.mjs';
import { cardSlot } from './decision-handoff.mjs';
import { approvalExplanation } from './approval-projection.mjs';

export async function confirmationGateConfig(host, companyId, run, node) {
  if (node?.type !== 'decision') return null;
  const type = node.decisionType ?? node.id;
  const g2 = run.graph.id === 'requirements-baseline' && node.candidateKinds?.includes('approval_manifest') && node.id === 'requirements-gate';
  const operator = await host.config?.get(companyId);
  const project = operator?.adlcProjects?.[run.input.projectId];
  const configured = project?.confirmationGates?.[type];
  if (!project?.ownerId || (!g2 && !configured)) return null;
  return { ...configured, ownerId: project.ownerId, requireManifestCandidate: g2 };
}

export async function syncConfirmationGate({ host, companyId, run, node, engine, trustedActor, config, confirmation, locale = run.input.locale }) {
  const copy = ownerCopy(locale);
  const issueId = run.input.paperclipIssueId;
  if (!issueId) throw new Error('Confirmation gate requires a Paperclip issue');
  const key = confirmation.documentKey ?? 'approval-manifest';
  const getDocument = () => host.issues.documents.get(issueId, key, companyId);
  const doc = await getDocument();
  const revisionId = doc?.latestRevisionId;
  if (!revisionId) return { status: 'waiting_manifest' };
  const risk = confirmationRisk(run, node, doc, locale);
  const runDigest = runValidationDigest(run);
  const generation = createHash('sha256').update(JSON.stringify([run.id, node.id, runDigest, doc.id, revisionId, confirmation])).digest('hex');
  const gateScope = createHash('sha256').update(JSON.stringify([
    run.id, node.id, run.resumeCount ?? 0, run.nodeStates[node.id]?.attempts.length ?? 0, doc.id, revisionId, confirmation,
  ])).digest('hex');
  const keyPrefix = 'polyforge-confirmation:' + gateScope + ':';
  const idempotencyKey = keyPrefix + generation;
  const target = { type: 'issue_document', issueId, documentId: doc.id, key, revisionId };
  const allowed = decisionOutcomes(run, node);
  const accept = confirmation.acceptOutcome ?? 'accept';
  const reject = confirmation.rejectOutcome ?? (allowed.includes('hold') ? 'hold' : 'rework');
  if (!allowed.includes(accept) || !allowed.includes(reject)) throw new Error('Invalid confirmation gate outcomes');
  const interactions = await host.issues.listInteractions(issueId, companyId);
  let candidates;
  try { candidates = currentCandidates(run, node); } catch { candidates = []; }
  const matchesCandidate = !confirmation.requireManifestCandidate ||
    candidates.some(item => item.kind === 'approval_manifest' && item.id === doc.id && item.version === revisionId);
  const slot = cardSlot(interactions, idempotencyKey);
  const existing = slot.card ?? interactions.find(item => item.status === 'rejected' &&
    item.idempotencyKey?.startsWith(keyPrefix) && !item.createdByAgentId && !item.createdByUserId);
  if (!matchesCandidate && existing?.status !== 'rejected') return { status: 'waiting_manifest_candidate' };
  // The owner must understand the choice, its effects and why it is theirs before a card exists.
  const prompt = () => {
    const { summary, details } = approvalExplanation({ run, kind: 'confirmation', nodeId: node.id, locale,
      options: [accept, reject].map(id => ({ id })), outcomes: { accept, reject }, requestId: slot.key,
      documentRef: key + '@' + revisionId });
    return (risk ? risk + '\n\n' : '') + summary + '\n\n' + copy.text('If you decline, explain why.', '如拒绝，请说明理由。') +
      '\n\n' + copy.text('Details', '详情') + '\n' + details;
  };
  let text;
  if (!existing) {
    try { text = prompt(); } catch (error) {
      return { status: 'explanation_incomplete', issueId, runId: run.id, runDigest, nodeId: node.id,
        syncError: error instanceof Error ? error.message : String(error) };
    }
  }
  const card = existing
    ?? await host.issues.requestConfirmation(issueId, {
      title: copy.title(node.id) ?? copy.text('Review this document version', '请核对这一版文档'), addresseeUserId: confirmation.ownerId, idempotencyKey: slot.key,
      resolverPolicy: 'human_only', continuationPolicy: 'none',
      payload: { version: 1, target, prompt: text,
        rejectRequiresReason: true, supersedeOnUserComment: false },
    }, companyId);
  const receipt = { status: card.status, interactionId: card.id, issueId, runId: run.id, runDigest, nodeId: node.id };
  const outcome = card.status === 'accepted' && card.result?.outcome === 'accepted' ? accept
    : card.status === 'rejected' && card.result?.outcome === 'rejected' ? reject : null;
  if (!outcome || card.dismissedAt || card.consumedAt || card.revokedAt) return receipt;
  const bound = card.payload?.target;
  if (card.kind !== 'request_confirmation' || card.resolvedByUserId !== confirmation.ownerId || card.resolvedByAgentId
    || bound?.type !== 'issue_document' || bound.issueId !== issueId || bound.documentId !== doc.id
    || bound.key !== key || bound.revisionId !== revisionId) return { ...receipt, status: 'unauthorized' };
  const { actor } = await trustedActor(companyId, { actorType: 'user', userId: card.resolvedByUserId }, config, run);
  if (actor.kind !== 'human' || actor.id !== confirmation.ownerId || !actor.roles.includes('human-owner')) {
    return { ...receipt, status: 'unauthorized' };
  }
  const subjectRefs = [{ artifactId: doc.id, version: revisionId }, ...candidates.map(item => ({ artifactId: item.id, version: item.version }))];
  const rule = run.pack.decisionRules?.find(item => item.type === (node.decisionType ?? node.id) && item.mode === run.mode);
  const reason = card.result.reason || 'Owner selected ' + outcome + ' for ' + key;
  const evidence = [...new Set(['paperclip_confirmation', ...(rule?.requiredEvidence ?? [])])]
    .map(kind => ({ kind, summary: reason, issueId, interactionId: card.id, subjectRefs }));
  const current = await getDocument();
  if (current?.id !== doc.id || current.latestRevisionId !== revisionId) return { ...receipt, status: 'stale_target' };
  const args = { runId: run.id, nodeId: node.id, actor, outcome, reason, evidence,
    ...(confirmation.requireManifestCandidate ? { confirmationDocument: {
      issueId, key, documentId: current.id, revisionId, body: current.body,
    } } : {}),
    expectedRunDigest: runDigest, idempotencyKey: 'confirmation:' + card.id, confirmation: true };
  if (run.pendingHuman?.kind === 'decision') {
    await engine.resolveHumanGate({ ...args, expectedDecisionId: run.pendingHuman.escalationDecisionId });
  } else {
    await engine.decideNode(args);
  }
  return { ...receipt, consumed: true };
}
