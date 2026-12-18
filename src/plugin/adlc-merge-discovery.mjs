import { createHash } from 'node:crypto';
import { canonical } from '../core/canonical.mjs';
import { hasStandaloneMaintenanceAdmission } from '../core/standalone-maintenance.mjs';
import { bindCandidateArtifact, currentCandidates } from '../core/engine.mjs';
import { governedPackGraph, hasValidPackSnapshot } from './pack-host-support.mjs';
import { mergeProducers } from './trusted-pack-adapters.mjs';
import { projectGitHubAccess } from './project-github.mjs';
import { PaperclipStore, advanceMergeDiscovery, markMergeDiscoveryAttempt, pendingMergeDiscovery,
  rejectSupersededMergeRequests, revokeUntrustedMergeRequests, saveMergeRequest } from './store.mjs';

const sameRef = (binding, ref) => Boolean(binding && binding.artifactId === ref?.id && binding.version === ref?.revisionId);
const repositoryName = value => typeof value === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value) ? value.toLowerCase() : null;

export function normalizedPins(pins) {
  if (!Array.isArray(pins) || !pins.length || pins.some(pin =>
    typeof pin?.contractId !== 'string' || !pin.contractId.trim() ||
    !['product', 'design', 'technical'].includes(pin.section) ||
    typeof pin.commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pin.commit))) return null;
  const keys = new Set(pins.map(({ contractId, section }) => canonical([contractId, section])));
  if (keys.size !== pins.length) return null;
  return pins.map(({ contractId, section, commit }) => canonical([contractId, section, commit])).sort();
}

function checkAdmission({ run, row, descriptor, payload, decisions, project, companyId, repository }) {
  if (!descriptor || descriptor.packId !== run.packId || descriptor.packVersion !== run.packVersion ||
      !run.pack.graphs.some(graph => graph.id === run.graph.id && graph.version === run.graph.version &&
        canonical(graph) === canonical(run.graph))) return 'untrusted-pack-snapshot';
  if (!payload) return 'missing-validated-request';
  if (!repository || run.input.paperclipCompanyId !== companyId ||
      (project.id !== undefined && project.id !== run.input.projectId) ||
      (payload.projectId !== undefined && payload.projectId !== run.input.projectId)) return 'project-binding-mismatch';
  const pin = run.input.pr_head;
  if (payload.runId !== run.id || payload.section !== row.section || !Number.isSafeInteger(payload.pullNumber) ||
      payload.pullNumber < 1 || (payload.repository !== undefined && repositoryName(payload.repository) !== repository) ||
      (!row.section && (repositoryName(pin?.repository) !== repository || payload.pullNumber !== pin.pullNumber ||
        payload.headSha !== pin.headSha || repositoryName(payload.repository) !== repository))) return 'request-scope-mismatch';

  const gate = run.nodeStates[row.gateNodeId];
  const decision = decisions.get(gate?.attempts.at(-1)?.decisionId);
  const outcome = row.section === 'design' ? 'approve' : 'accept';
  if (gate?.status !== 'completed' || gate.outcome !== outcome || decision?.status !== 'decided' ||
      decision.outcome !== outcome || decision.id !== payload.decisionId || decision.nodeId !== row.gateNodeId ||
      decision.runId !== run.id || decision.projectId !== run.input.projectId || !decision.candidateBinding) {
    return 'missing-current-approval';
  }
  const node = run.graph.nodes.find(node => node.id === row.gateNodeId);
  let candidates;
  try {
    candidates = currentCandidates(run, node).map(ref => bindCandidateArtifact(run, ref, descriptor.candidatePayload));
  } catch {
    return 'candidate-binding-mismatch';
  }
  const { candidateBinding } = decision;
  const manifest = candidates.find(ref => ref?.kind === row.candidateKind && sameRef(ref, payload.manifest));
  if (!manifest || candidates.some(ref => !ref) || canonical(candidates) !== canonical(candidateBinding.candidates)) {
    return 'candidate-binding-mismatch';
  }
  if (row.auditKind) {
    const audit = run.nodeStates[row.auditNodeId];
    const ref = audit?.status === 'completed' && audit.artifacts.findLast(item => item.kind === row.auditKind);
    const binding = ref && bindCandidateArtifact(run, { ...ref, nodeId: row.auditNodeId }, descriptor.candidatePayload);
    if (!sameRef(binding, payload.audit) || canonical(binding) !== canonical(candidateBinding.audit)) return 'audit-binding-mismatch';
  }
  if (row.section === 'product') {
    const { actor } = decision;
    if (decision.type !== 'requirements-acceptance' || actor?.kind !== 'human'
        || actor.id !== project.ownerId || !actor.roles?.includes('human-owner')) return 'unauthorized-approver';
    if (project.contractPublication?.g2 === true && !productConfirmation(run, decision, payload)) return 'confirmation-binding-mismatch';
  }
  const firstPublication = row.section === 'product' && JSON.parse(Buffer.from(manifest.bytes, 'base64')).supersedes === null;
  if (firstPublication && (payload.contract_pins?.length ?? 0) !== 0) return 'first-publication-has-pins';
  if ((row.section === 'product' && !firstPublication) ||
      (row.kind === 'design_publication_request' && run.graph.version !== '0.1.1') ||
      ['technical_publication_request', 'implementation_merge_request'].includes(row.kind)) {
    // Standalone maintenance carries no pins by design (docs/grooming-standalone.md). Only its own
    // receipt-bound run may carry an empty list; any pin, or a missing run list, still mismatches.
    if (row.kind === 'implementation_merge_request' && run.input.standalone_maintenance_admission !== undefined) {
      if (!hasStandaloneMaintenanceAdmission(run) ||
          !(payload.contract_pins === undefined || (Array.isArray(payload.contract_pins) && payload.contract_pins.length === 0))) return 'contract-pins-mismatch';
    } else {
      const pins = normalizedPins(payload.contract_pins);
      if (!pins || canonical(pins) !== canonical(normalizedPins(run.input.contract_pins))) return 'contract-pins-mismatch';
    }
  }
  return null;
}

async function untrustedBindingReason({ companyId, run, runs, resolution, resolveAdapter, runtimeBindingError }) {
  const ancestors = new Set();
  let unavailableAncestor = false;
  for (;;) {
    if (ancestors.has(run.id) || await runtimeBindingError(companyId, run, resolution)) return 'untrusted-runtime-binding';
    if (!run.parentWorkflow) return unavailableAncestor ? 'untrusted-ancestor-binding' : null;
    ancestors.add(run.id);
    const parent = Object.hasOwn(runs, run.parentWorkflow.runId) && runs[run.parentWorkflow.runId];
    if (!parent || parent.input?.paperclipCompanyId !== companyId ||
        run.input?.paperclipCompanyId !== companyId || parent.input?.paperclipIssueId !== run.input?.paperclipIssueId) {
      return 'untrusted-runtime-binding';
    }
    run = parent;
    const validPackSnapshot = hasValidPackSnapshot(parent);
    resolution = validPackSnapshot ? resolveAdapter(parent.pack) : null;
    if (!validPackSnapshot || (!resolution && governedPackGraph(parent.pack, parent.graph?.id))) unavailableAncestor = true;
  }
}

// Discovery warnings never carry free-form error text, which can embed URLs, tokens or payloads.
// The operation code says which step failed; only an allowlisted error name and code are kept.
// Each property is read once, and a throwing accessor yields the default summary. Numeric codes,
// such as JSON-RPC host errors, carry no free text and are kept.
export function errorSummary(error) {
  let rawName, rawCode;
  try {
    rawName = error?.name;
    rawCode = error?.code;
  } catch {
    return { name: 'Error', code: null };
  }
  const name = typeof rawName === 'string' && /^[A-Za-z]{1,40}$/.test(rawName) ? rawName : 'Error';
  const code = Number.isSafeInteger(rawCode) ? rawCode
    : typeof rawCode === 'string' && /^[A-Z0-9_]{1,40}$/.test(rawCode) ? rawCode : null;
  return { name, code };
}

function productConfirmation(run, decision, payload) {
  const { issueId, key, documentId, revisionId, bodyDigest } = decision.candidateBinding.document ?? {};
  return issueId === run.input.paperclipIssueId && typeof key === 'string' && !!key && /^[a-f0-9]{64}$/.test(bodyDigest)
    && documentId === payload.manifest.id && revisionId === payload.manifest.revisionId;
}

const fingerprintOf = request => createHash('sha256').update(canonical(request)).digest('hex');

export async function resolveCurrentMergeAdmission({ companyId, run, runs, decisions, project, occurrence, resolveAdapter, runtimeBindingError }) {
  const row = mergeProducers.find(row => row.packId === run?.packId && row.graphId === run.graph.id
    && row.versions.includes(run.graph.version) && row.nodeId === occurrence.node_id && row.kind === occurrence.kind);
  if (!row) return null;
  const state = run.nodeStates[row.nodeId];
  if (state?.status !== 'completed' || state.attempts.length !== occurrence.attempt_index) return null;
  const resolution = hasValidPackSnapshot(run) ? resolveAdapter(run.pack) : null;
  if (!resolution) return { reason: 'untrusted-runtime-binding' };
  const reason = await untrustedBindingReason({ companyId, run, runs, resolution, resolveAdapter, runtimeBindingError });
  if (reason) return { reason };
  const artifactRef = state.attempts.at(-1).artifacts?.findLast(ref => ref.kind === row.kind);
  const descriptor = resolution.descriptor;
  const payload = artifactRef && descriptor.candidatePayload(run, { ...artifactRef, nodeId: row.nodeId });
  const repository = repositoryName(project?.repository);
  if (checkAdmission({ run, row, descriptor, payload, decisions, project, companyId, repository })) return null;
  const request = { kind: row.kind, payload, artifactRef, projectId: run.input.projectId, repository };
  if (fingerprintOf(request) !== occurrence.fingerprint) return null;
  const decision = decisions.get(payload.decisionId);
  if (Array.from(decisions.values()).some(other => other.supersedes === decision.id)) return null;
  if (row.section === 'product' && !productConfirmation(run, decision, payload)) return null;
  const frozen = decision.candidateBinding.candidates.find(ref => ref.kind === row.candidateKind && sameRef(ref, payload.manifest));
  const bytes = Buffer.from(frozen.bytes, 'base64');
  if (createHash('sha256').update(bytes).digest('hex') !== frozen.digest) return null;
  return { payload, decision, manifest: { ...payload.manifest, bytes } };
}

async function discoverRun({ host, companyId, revision, run, runs, config, decisions, resolveAdapter, runtimeBindingError }) {
  let operation = 'runtime-binding';
  try {
    const producers = mergeProducers.filter(row => row.packId === run.packId &&
      row.graphId === run.graph.id && row.versions.includes(run.graph.version));
    if (!producers.length) return true;
    const resolution = resolveAdapter(run.pack);
    const bindingReason = await untrustedBindingReason({ companyId, run, runs, resolution, resolveAdapter, runtimeBindingError });
    const descriptor = resolution?.descriptor;
    for (const row of producers) {
      const { nodeId, kind } = row;
      const node = run.nodeStates[nodeId];
      const currentAttempt = node?.status === 'completed' ? node.attempts.length : null;
      const scope = { runId: run.id, nodeId, kind };
      operation = 'runtime-binding';
      if (bindingReason === 'untrusted-runtime-binding') await revokeUntrustedMergeRequests(host.db, companyId, revision, scope);
      operation = 'supersede';
      await rejectSupersededMergeRequests(host.db, companyId, revision, { ...scope, currentAttempt });
      if (!currentAttempt) continue;
      operation = 'candidate-payload';
      const artifactRef = node.attempts.at(-1).artifacts?.findLast(ref => ref.kind === kind) ?? null;
      const payload = artifactRef ? descriptor?.candidatePayload(run, { ...artifactRef, nodeId }) ?? null : null;
      const projectId = run.input.projectId;
      const project = config?.adlcProjects?.[projectId] ?? {};
      const access = await projectGitHubAccess(host, companyId, projectId, config);
      const repository = repositoryName(access.mode === 'paperclip' ? access.repository : project.repository);
      const admissionReason = !bindingReason || bindingReason === 'untrusted-ancestor-binding'
        ? checkAdmission({ run, row, descriptor, payload, decisions, project, companyId, repository }) : null;
      const reason = admissionReason ?? bindingReason;
      const request = { kind, payload, artifactRef, projectId: projectId ?? null, repository };
      // A provisional observation can insert a rejection but cannot overwrite a prior admission.
      const fingerprint = payload && reason !== 'untrusted-ancestor-binding'
        ? fingerprintOf(request) : null;
      operation = 'save-request';
      await saveMergeRequest(host.db, companyId, revision, {
        ...scope, attemptIndex: currentAttempt, fingerprint, request,
        disposition: reason ? 'rejected-admission' : 'admitted', reason,
      });
    }
    return true;
  } catch (error) {
    host.logger.warn('ADLC merge discovery failed while scanning run', {
      companyId, runId: run?.id ?? null, operation, error: errorSummary(error),
    });
    return false;
  }
}

export async function discoverAdlcMerges({ host, resolveAdapter, runtimeBindingError, limit = 20 }) {
  const { db } = host;
  for (const { companyId, lastRevision } of await pendingMergeDiscovery(db, limit)) {
    try {
      const snapshot = await new PaperclipStore(db, companyId).read();
      if (!snapshot || snapshot.revision <= Number(lastRevision)) continue;
      const config = await host.config?.get(companyId);
      const decisions = new Map(snapshot.decisions.map(decision => [decision.id, decision]));
      let failed = false;
      for (const runId of Object.keys(snapshot.runs).sort()) {
        const run = snapshot.runs[runId];
        if (!await discoverRun({ host, companyId, revision: snapshot.revision, run, runs: snapshot.runs,
          config, decisions, resolveAdapter, runtimeBindingError })) failed = true;
      }
      if (failed) {
        await markMergeDiscoveryAttempt(db, companyId);
      } else if (!await advanceMergeDiscovery(db, companyId, lastRevision, snapshot.revision)) {
        host.logger.info('ADLC merge discovery checkpoint changed', { companyId });
      }
    } catch (error) {
      host.logger.warn('ADLC merge discovery failed for company', {
        companyId, runId: null, operation: 'company-scan', error: errorSummary(error),
      });
      try {
        await markMergeDiscoveryAttempt(db, companyId);
      } catch (error) {
        host.logger.warn('ADLC merge discovery failed to record attempt', {
          companyId, runId: null, operation: 'company-scan', error: errorSummary(error),
        });
      }
    }
  }
}
