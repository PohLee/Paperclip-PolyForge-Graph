import { canonical } from '../core/canonical.mjs';
import { currentCandidates } from '../core/engine.mjs';
import { publicationDigest } from './contract-publication.mjs';
import { contractPublicationError } from './contract-publication-causes.mjs';

const autoDesignType = 'g3-visual-auto-approval';

function canonicalDigest(value) {
  return publicationDigest(canonical(value));
}
const gates = {
  design: { type: 'g3-visual-approval', kind: 'human', role: 'human-owner', outcome: 'approve', approver: 'ownerId' },
  technical: { type: 'technical-contract-approval', kind: 'agent', outcome: 'accept', approver: 'ctoId' },
};

// The pinned release, not a caller-provided alias, determines G4's role.
// Historic runs may have a separate CTO; current runs bind the merged role.
function technicalRole(run, node) {
  if (run.packId !== 'adlc' || run.pack?.id !== run.packId || run.pack?.version !== run.packVersion ||
      !['cto', 'cto-caio'].includes(node?.role)) return null;
  const pinned = run.pack.graphs?.find(graph => graph.id === run.graph?.id && graph.version === run.graph?.version);
  if (!pinned || canonical(pinned) !== canonical(run.graph)) return null;
  const rule = run.pack.decisionRules?.find(item => item.type === node.decisionType && item.mode === run.mode);
  if (!rule || !Array.isArray(rule.allowedRoles) || !rule.allowedRoles.includes(node.role) ||
      !Array.isArray(rule.allowedKinds) || !rule.allowedKinds.includes('agent')) return null;
  return node.role;
}

// Supplemental evidence, such as notes or conflict resolutions, may omit subject references.
const references = (evidence, artifactId, version) => evidence.some(item => Array.isArray(item?.subjectRefs)
  && item.subjectRefs.some(ref => ref?.artifactId === artifactId && ref.version === version));

export function authorizedDecision(run, decisions, project, section, decisionId, manifest, mode, auditBytes) {
  const gate = gates[section];
  const decision = decisions.find(record => record.id === decisionId);
  const node = run.graph.nodes.find(node => node.id === decision?.nodeId);
  const state = run.nodeStates[node?.id];
  const autoDesign = section === 'design' && decision?.type === autoDesignType;
  if (!gate || !decision || (!autoDesign && decision.type !== gate.type) || node?.decisionType !== decision.type
    || state?.status !== 'completed' || state.attempts.at(-1)?.decisionId !== decision.id
    || decisions.some(record => record.supersedes === decision.id)
    || decision.status !== 'decided' || decision.outcome !== gate.outcome) {
    throw contractPublicationError('publication-unauthorized');
  }
  if (!currentCandidates(run, node).some(item => item.id === manifest.id && item.version === manifest.revisionId)) {
    throw contractPublicationError('publication-unauthorized');
  }
  const approverId = project[gate.approver];
  const { actor, evidence } = decision;
  if (!Array.isArray(actor?.roles) || !Array.isArray(evidence)) {
    throw contractPublicationError('publication-unauthorized');
  }
  const requiredRole = section === 'technical' ? technicalRole(run, node) : gate.role;
  const configuredApprover = approverId && requiredRole && actor.id === approverId && actor.kind === gate.kind
    && actor.roles.includes(requiredRole);
  const designDirector = autoDesign && ['assisted', 'full-auto'].includes(mode)
    && ['assisted', 'autonomous', 'full-auto'].includes(run.mode)
    && actor.kind === 'agent' && actor.roles.includes('design-director')
    && designAuditPasses(run, evidence, manifest, auditBytes);
  if (!configuredApprover && !designDirector) throw contractPublicationError('publication-unauthorized');
  if (!references(evidence, manifest.id, manifest.revisionId)) {
    throw contractPublicationError('publication-unauthorized');
  }
}

function designAuditPasses(run, evidence, manifest, auditBytes) {
  if (!auditBytes) return false;
  const state = run.nodeStates['design-audit'];
  const attempt = state?.status === 'completed' ? state.attempts.at(-1) : null;
  const artifact = attempt?.artifacts?.findLast(item => item.kind === 'visual_audit');
  const payload = attempt?.output?.creativeArtifacts?.visual_audit;
  if (!artifact || !payload || !references(evidence, artifact.id, artifact.version)) return false;
  try {
    const visual = JSON.parse(Buffer.from(manifest.bytes).toString('utf8'));
    const audit = JSON.parse(Buffer.from(auditBytes).toString('utf8'));
    return canonicalDigest(audit) === canonicalDigest(payload)
      && visual.systemScope === 'in-system' && visual.behaviorChanged === false
      && audit.behaviorChanged === false && audit.manifestDigest === canonicalDigest(visual)
      && Array.isArray(audit.findings) && audit.findings.every(finding => ['P2', 'P3', 'nit'].includes(finding?.severity));
  } catch {
    return false;
  }
}
