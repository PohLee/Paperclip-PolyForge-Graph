import { offerHostedSync } from './sync-authorization.mjs';
import { ownerCopy } from './owner-language.mjs';
import { approvalExplanation, ownerOptions } from './approval-projection.mjs';
import { humanGateOutcomes, runValidationDigest } from '../core/index.mjs';
import { createHash } from 'node:crypto';
import { cardSlot, createDecisionHandoff } from './decision-handoff.mjs';
import { confirmationGateConfig, syncConfirmationGate } from './confirmation-gate.mjs';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hasAnswer = (card) => Boolean(card?.resolvedByUserId && card.result?.answers?.length);
const answer = (answers, id) => answers.find((item) => item.questionId === id);
const answerText = (answers, id) => answer(answers, id)?.otherText ?? answer(answers, id)?.text ?? '';
const refs = (artifacts) => artifacts.map((item) => ({ artifactId: item.id, version: item.version }));

function contractQuestions(run, node, existingEvidence, copy) {
  const prompt = (original, en, zh) => copy ? copy.text(en, zh) : original;
  const questions = [], build = (answers, outcome) => {
    const evidence = [], artifacts = [];
    for (const [index, kind] of (run.pack.decisionRules?.find((rule) => rule.type ===
      (node.decisionType ?? node.id) && rule.mode === run.mode)?.requiredEvidence ?? []).entries()) {
      if (hasComplete(kind)) continue;
      const summary = answerText(answers, `evidence-${index}`).trim();
      if (summary) evidence.push({ kind, summary, subjectRefs: refs(candidateArtifacts) });
    }
    if (node.decisionContract?.type === 'acceptance-proof' && ['accept', 'ready', 'merged'].includes(outcome)) {
      const source = run.nodeStates[node.decisionContract.sourceNode];
      const matrix = source?.artifacts?.find((item) => item.kind === 'acceptance_matrix');
      for (const [index, row] of (source?.output?.criteria ?? []).filter((item) => item.result === 'unverified').entries()) {
        evidence.push({ kind: 'acceptance_exception', criterionId: row.id,
          reason: answerText(answers, `exception-reason-${index}`).trim(),
          risk: answerText(answers, `exception-risk-${index}`).trim(),
          subjectRefs: matrix ? refs([matrix]) : [] });
      }
    }
    if (node.decisionContract?.type === 'technical-design-approval' && ['accept', 'ready', 'merged'].includes(outcome)) {
      const source = run.nodeStates[node.decisionContract.sourceNode];
      const design = run.nodeStates['draft-technical-design']?.artifacts?.find((item) => item.kind === 'technical_design');
      const audit = source?.artifacts?.find((item) => item.kind === 'design_audit');
      for (const [index, finding] of (source?.output?.findings ?? []).entries()) {
        evidence.push({ kind: 'design_finding_disposition', findingId: finding.id,
          status: answer(answers, `finding-status-${index}`)?.optionIds?.[0],
          reason: answerText(answers, `finding-reason-${index}`).trim(),
          proofRef: answerText(answers, `finding-proof-${index}`).trim(),
          subjectRefs: refs([design, audit].filter(Boolean)) });
      }
    }
    if (node.selection && outcome === 'accept') {
      const selected = answer(answers, 'selected-artifact')?.optionIds?.[0];
      const item = candidateArtifacts.find((candidate) => `${candidate.id}@${candidate.version}` === selected);
      if (item) artifacts.push(item);
    }
    return { evidence, artifacts };
  };
  const candidateArtifacts = (node.candidateNodes ?? []).flatMap((id) => run.nodeStates[id]?.artifacts ?? []);
  const hasComplete = (kind) => existingEvidence.some((item) => item.kind === kind &&
    candidateArtifacts.every((candidate) => item.subjectRefs?.some((ref) =>
      ref.artifactId === candidate.id && ref.version === candidate.version)));
  const rule = run.pack.decisionRules?.find((item) => item.type === (node.decisionType ?? node.id) && item.mode === run.mode);
  for (const [index, kind] of (rule?.requiredEvidence ?? []).entries()) {
    if (!hasComplete(kind)) questions.push({ id: `evidence-${index}`,
      prompt: prompt(`Evidence for ${kind} (refer to the pinned candidate)`, `What evidence supports this version? (${kind})`, `请说明支持这一版的依据（${kind}）`), required: true, answerMode: 'text' });
  }
  if (node.decisionContract?.type === 'acceptance-proof') {
    const source = run.nodeStates[node.decisionContract.sourceNode];
    for (const [index, row] of (source?.output?.criteria ?? []).filter((item) => item.result === 'unverified').entries()) {
      questions.push({ id: `exception-reason-${index}`, prompt: prompt(`Exception reason for ${row.id}, if accepting`, `Why accept ${row.id} without verification?`, `若接受尚未验证的 ${row.id}，请说明原因`), required: false, answerMode: 'text' },
        { id: `exception-risk-${index}`, prompt: prompt(`Known risk for ${row.id}, if accepting`, `What risks remain for ${row.id}?`, `接受 ${row.id} 后还存在哪些风险？`), required: false, answerMode: 'text' });
    }
  }
  if (node.decisionContract?.type === 'technical-design-approval') {
    const source = run.nodeStates[node.decisionContract.sourceNode];
    for (const [index, finding] of (source?.output?.findings ?? []).entries()) questions.push(
      { id: `finding-status-${index}`, prompt: prompt(`Disposition for ${finding.id}, if accepting`, `How was ${finding.id} handled?`, `如何处理 ${finding.id}？`), required: false,
        answerMode: 'single_select', options: [{ id: 'resolved', label: prompt('Resolved', 'Resolved', '已解决') }, { id: 'accepted-risk', label: prompt('Accept risk', 'Accept risk', '接受风险') }] },
      { id: `finding-reason-${index}`, prompt: prompt(`Reason for ${finding.id}`, `Why was ${finding.id} handled this way?`, `请说明这样处理 ${finding.id} 的原因`), required: false, answerMode: 'text' },
      { id: `finding-proof-${index}`, prompt: prompt(`Resolution proof for ${finding.id}, if resolved`, `What shows that ${finding.id} was resolved?`, `如已解决 ${finding.id}，请提供依据`), required: false, answerMode: 'text' });
  }
  if (node.selection) questions.push({ id: 'selected-artifact', prompt: prompt('Pinned artifact to select, if accepting', 'Which version do you accept?', '你接受哪个版本？'),
    required: false, answerMode: 'single_select', options: candidateArtifacts.map((item) =>
      ({ id: `${item.id}@${item.version}`, label: `${item.id}@${item.version}` })) });
  return { questions, build };
}

/** Mirror a paused Graph choice into Paperclip's native Decision interaction. */
export async function syncGraphDecision({ host, companyId, run, engine, control, config,
  trustedActor, dispatchReady, groomingGrantMaxAge }) {
  const handoff = createDecisionHandoff({ host, companyId, config, trustedActor: (...args) => trustedActor(...args, run) });
  const rootIssueId = run?.input?.paperclipIssueId;
  if (!rootIssueId || run.status !== 'paused') return [];
  const setup = await control.getSetup();
  const projectId = run.input?.projectId;
  const settings = await host.config?.get(companyId);
  const project = settings?.adlcProjects?.[projectId];
  const projectOwner = project?.ownerId;
  const locale = project?.ownerLocale ?? run.input.locale ?? settings?.ownerLocale;
  const copy = ownerCopy(locale);
  const addresseeUserId = projectOwner || setup.organization?.board?.id;
  if (!addresseeUserId) return [];
  const choices = [];
  if (run.pendingHuman?.kind === 'decision') {
    const node = run.graph.nodes.find((item) => item.id === run.pendingHuman.nodeId);
    const confirmation = await confirmationGateConfig(host, companyId, run, node);
    if (confirmation) {
      const result = await syncConfirmationGate({ host, companyId, run, node, engine, trustedActor, config, confirmation, locale });
      if (result.consumed) await dispatchReady(companyId, engine, run.id, config);
      return [{ ...result, kind: 'decision', requestId: run.pendingHuman.escalationDecisionId, url: '/issues/' + rootIssueId }];
    }
    const escalation = (await engine.listDecisions({ runId: run.id }))
      .find((item) => item.id === run.pendingHuman.escalationDecisionId);
    const maxAgeHours = run.input.grooming_handoff ? await groomingGrantMaxAge?.(run, project) : 24;
    const syncGrant = maxAgeHours ? offerHostedSync(run, project, escalation, Date.now(), maxAgeHours) : null;
    choices.push({ syncGrant, key: `gate:${run.pendingHuman.nodeId}:${run.pendingHuman.escalationDecisionId}`,
      kind: 'decision', requestId: run.pendingHuman.escalationDecisionId,
      nodeId: node.id, node, escalation,
      // The owner-facing wording of the scoped choice is built below, so changing it never reissues the card.
      options: [...humanGateOutcomes(run, node).map((id) => ({ id, label: id })),
        ...(syncGrant ? [{ id: 'accept-clean-sync', label: 'accept-clean-sync' }] : [])],
      candidateRefs: (node.candidateNodes ?? []).flatMap((id) => run.nodeStates[id]?.artifacts ?? []) });
  }
  if (run.pendingHuman?.kind === 'rework_limit') choices.push({
    key: `rework:${run.pendingHuman.nodeId}:${run.pendingHuman.decisionId}`,
    kind: 'rework_limit', requestId: run.pendingHuman.decisionId,
    nodeId: run.pendingHuman.nodeId,
    options: [{ id: 'continue', label: 'Continue rework' }, { id: 'stop', label: 'Stop work' }], candidateRefs: [],
  });
  for (const conflict of run.conflicts?.filter((item) => item.status === 'waiting_human') ?? []) choices.push({
    key: `conflict:${conflict.id}`, kind: 'conflict', requestId: conflict.id, conflictId: conflict.id,
    conflict,
    nodeId: conflict.nodeId,
    options: conflict.options.map((item) => ({ id: item.id, label: item.label ?? item.id })),
    candidateRefs: [],
  });
  if (run.takeover) choices.push({ key: `takeover:${run.takeover.id}`, kind: 'takeover', requestId: run.takeover.id,
    takeoverId: run.takeover.id, nodeId: run.takeover.nodeId,
    options: [{ id: 'resume', label: 'Resume agents' }, { id: 'stop', label: 'Stop work' }], candidateRefs: [],
  });
  if (!choices.length) return [];
  const interactions = await host.issues.listInteractions(rootIssueId, companyId);
  const runDigest = runValidationDigest(run);
  const result = [];
  for (const choice of choices) {
    const contract = choice.node ? contractQuestions(run, choice.node, choice.escalation?.evidence ?? []) : null;
    const versionInput = { ...(choice.syncGrant && { grant:choice.syncGrant }), key: choice.key, runDigest, candidates: choice.candidateRefs,
      contract: choice.node?.decisionContract, questions: contract?.questions };
    // A configured project owner is part of the key, so a card addressed to anyone else is never reused.
    const prefix = `polyforge-graph-decision:${run.id}:${choice.key}:${projectOwner ? `owner:${projectOwner}:` : ''}`;
    const snapshotVersion = digest(versionInput);
    const projectedVersion = choice.node ? digest({ ...versionInput, options: choice.options }) : snapshotVersion;
    const renderedOptions = (card) => card?.payload?.questionSet?.questions?.find((item) => item.id === 'choice')?.options;
    const sameOptions = (card) => {
      const options = renderedOptions(card);
      return options?.length === choice.options.length && choice.options.every((option, index) =>
        options[index].id === option.id && options[index].label === option.label);
    };
    // Legacy cards without a snapshot digest cannot establish what the owner reviewed.
    // Leave them untouched and issue a digest-bound card for the current wait.
    const generations = [...new Set([projectedVersion, snapshotVersion])].map((version) => ({
      version, card: cardSlot(interactions, `${prefix}${version}`).card,
    }));
    // Answers win, newest generation first. Reuse older pending cards only if their choices still match.
    const selected = generations.find(({ card }) => hasAnswer(card)) ??
      generations.find(({ version, card }) => card && (version === projectedVersion || sameOptions(card)));
    let version = selected?.version ?? projectedVersion;
    const reuseOlder = version !== projectedVersion;
    const subject = choice.node ? choice.nodeId : choice.kind;
    const title = copy.title(subject) ?? choice.node?.label ?? copy.text('Review this request', '请评审这项请求');
    // Labels an agent wrote for a conflict are shown only in plain language. The explanation keeps the originals.
    const named = choice.conflict ? ownerOptions(choice.options, locale).options
      : !copy.title(subject) ? choice.options : choice.options.map(item => copy.option(item, subject));
    const when = choice.syncGrant && new Date(choice.syncGrant.expiresAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const options = named.map(item => item.id === 'accept-clean-sync' && choice.syncGrant ? { ...item, label: copy.text(
      'Approve one merge, including after eligible documentation updates on main (until ' + when + ')',
      '批准合并一次，主干仅有符合条件的文档更新时仍有效（截至 ' + when + '）') } : item);
    // Keep the original questions in versionInput so language changes never reissue a decision.
    const displayed = choice.node ? contractQuestions(run, choice.node, choice.escalation?.evidence ?? [], copy) : null;
    // An owner never gets a card that lacks a plain explanation. Report the gap instead of asking.
    let explanation, explanationError;
    try {
      // Say exactly what each choice covers. The ordinary choice never carries the later merge.
      const presented = choice.syncGrant ? options.map(item => item.id === 'accept-clean-sync'
        ? { ...item, effect: copy.text(
          'Approves this exact version now. If main receives only documentation updates that do not overlap this work, the updated version may merge before ' + when + ' without another owner decision. It must remain low risk, pass fresh checks and receive independent CTO approval. This permits one merge in total.',
          '现在批准当前版本。如果主干只更新了与本次改动无关的文档，同步后的版本可在 ' + when + ' 前合并，无需你再次批准。该版本必须仍属低风险，重新通过全部检查，并由独立的技术负责人批准。此授权总共只允许合并一次。') }
        : item.id === 'accept' ? { ...item, effect: copy.text(
          'Approves only the current version. You decide again after any update from main.',
          '只批准当前版本。同步主干后需要你重新批准。') }
        : item) : options;
      // The explanation sanitizes conflict labels itself so that it can keep the originals in the details.
      explanation = approvalExplanation({ run, kind: choice.kind, nodeId: choice.nodeId, options: choice.conflict ? choice.options : presented, locale,
        escalation: choice.escalation, requestId: choice.requestId, candidates: choice.candidateRefs,
        riskBrief: choice.node ? run.pendingHuman?.riskBrief : undefined });
    } catch (error) {
      explanationError = error instanceof Error ? error.message : String(error);
    }
    // Without an explanation no new card is opened, but a card that already exists, and any answer on it, stays usable.
    const cardForVersion = (selectedVersion) => !explanation
      ? cardSlot(interactions, `${prefix}${selectedVersion}`).card
      : handoff.card(rootIssueId, { interactions, idempotencyKey: `${prefix}${selectedVersion}`,
      title,
      summary: explanation.brief.lead,
      addresseeUserId,
      payload: { version: 1, title, submitLabel: copy.text('Record decision', '提交决定'),
        questionSet: { schema: 'paperclip.question_set.v1',
          description: explanation.summary + '\n\n' + copy.text('Details', '详情') + '\n' + explanation.details,
          questions: [
            { id: 'choice', prompt: copy.text('Choose the next step', '请选择下一步'), required: true, answerMode: 'single_select',
              options },
            { id: 'reason', prompt: copy.text('Why?', '请说明理由'), required: true, answerMode: 'text' },
            ...(displayed?.questions ?? []),
          ] },
      },
    });
    let card = await cardForVersion(version);
    if (!card) {
      result.push({ kind: choice.kind, requestId: choice.requestId, runId: run.id, runDigest, nodeId: choice.nodeId,
        issueId: rootIssueId, status: 'explanation_incomplete', candidateVersion: version, replacedInteractionId: null,
        url: `/issues/${rootIssueId}`, syncError: explanationError });
      continue;
    }
    let syncError = null, replacedInteractionId = null;
    const answered = hasAnswer(card);
    if (answered) {
      try {
        const resolved = await handoff.answer(rootIssueId, card);
        const selectedChoice = resolved.choice, reason = resolved.boardReason;
        const scoped = selectedChoice === 'accept-clean-sync' && choice.syncGrant;
        const outcome = scoped ? 'accept' : selectedChoice;
        if (!choice.options.some((item) => item.id === selectedChoice) ||
            (reuseOlder && !renderedOptions(card)?.some((item) => item.id === selectedChoice))) {
          throw new Error('Paperclip Decision outcome is invalid');
        }
        const evidence = [{ ...resolved.receipt,
          reason, subjectRefs: choice.candidateRefs.map((ref) => ({ artifactId: ref.id, version: ref.version })) }];
        if (choice.kind === 'decision') {
          const extra = contract.build(resolved.answers, outcome);
          if (scoped) {
            if (resolved.actor.id !== projectOwner || !renderedOptions(card)?.some(o => o.id === selectedChoice) ||
                Date.now() >= scoped.expiresAt) throw Error('The scoped merge choice is no longer current');
            evidence.push({kind:'clean_sync_grant', grant:scoped, interactionId:card.id});
          }
          const priorEvidence = (choice.escalation?.evidence ?? []).filter((item) => item.kind !== 'clean_sync_grant' &&
            !extra.evidence.some((replacement) => replacement.kind === item.kind));
          await engine.resolveHumanGate({ runId: run.id, nodeId: choice.nodeId, actor: resolved.actor,
            outcome, reason, expectedRunDigest: runDigest, expectedDecisionId: run.pendingHuman.escalationDecisionId, evidence: [...priorEvidence, ...evidence, ...extra.evidence],
            artifacts: extra.artifacts,
            idempotencyKey: `native:${card.id}` });
        } else if (choice.kind === 'rework_limit') {
          await engine.resolveReworkLimit({ runId: run.id, actor: resolved.actor,
            outcome, reason, expectedRunDigest: runDigest, expectedDecisionId: run.pendingHuman.decisionId, idempotencyKey: `native:${card.id}` });
        } else if (choice.kind === 'conflict') {
          const sourceDecisionId = choice.conflict.positionDecisionIds?.cpo ?? choice.conflict.escalationDecisionId;
          const sourcedEvidence = [{ ...resolved.receipt, summary: reason,
            sourceRef: sourceDecisionId ? { kind: 'decision', id: sourceDecisionId } : undefined }];
          await engine.resolveConflict({ runId: run.id, conflictId: choice.conflictId,
            actor: resolved.actor, outcome, reason, evidence: sourcedEvidence,
            expectedRunDigest: runDigest,
            idempotencyKey: `native:${card.id}` });
        } else if (choice.kind === 'takeover') {
          await control.resolveTakeover({ runId: run.id, takeoverId: choice.takeoverId,
            actor: resolved.actor, outcome, reason, idempotencyKey: `native:${card.id}` });
        }
        const updated = await engine.getRun(run.id);
        if (updated.status === 'running') await dispatchReady(companyId, engine, run.id, config);
      } catch (error) {
        syncError = error instanceof Error ? error.message : String(error);
        // A rejected older response must leave the current owner a usable card.
        // A transition that already committed must not open another question.
        if (reuseOlder && runValidationDigest(await engine.getRun(run.id)) === runDigest) {
          const replacement = await cardForVersion(projectedVersion);
          if (replacement) {
            version = projectedVersion;
            replacedInteractionId = replacement.id === card.id ? null : card.id;
            card = replacement;
          }
        }
      }
    }
    result.push({ kind: choice.kind, requestId: choice.requestId, runId: run.id, runDigest,
      nodeId: choice.nodeId, issueId: rootIssueId,
      interactionId: card.id, status: card.status, candidateVersion: version, replacedInteractionId,
      url: `/issues/${rootIssueId}`, syncError: syncError ?? (answered ? null : explanationError ?? null) });
  }
  return result;
}
