const text = (value, name) => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be nonempty text`);
};
const object = (value, name) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
};
const list = (value, name, nonempty = true) => {
  if (!Array.isArray(value) || (nonempty && !value.length)) throw new Error(`${name} must be an array${nonempty ? ' with entries' : ''}`);
};
const unique = (values, name) => {
  if (new Set(values).size !== values.length) throw new Error(`${name} must be unique`);
};
export function artifactRefs(value) {
  const items = value?.artifacts ?? (Array.isArray(value) ? value : [value]);
  list(items, 'candidate references');
  const refs = items.map(item => {
    object(item, 'candidate reference');
    const artifactId = item.artifactId ?? item.id;
    text(artifactId, 'artifactId'); text(item.version, 'artifact version');
    return { artifactId, version: item.version };
  });
  unique(refs.map(ref => JSON.stringify([ref.artifactId, ref.version])), 'candidate references');
  return refs;
}
const refKey = ref => JSON.stringify([ref.artifactId ?? ref.id, ref.version]);
const refKeys = value => artifactRefs(value).map(refKey).sort();
function sameRefs(actual, expected, description = 'candidate') {
  const a = refKeys(actual), b = refKeys(expected);
  unique(a, 'candidate references');
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`Evidence must bind to the exact current ${description}`);
}
function criteria(input) {
  list(input.acceptance_criteria, 'acceptance_criteria');
  for (const row of input.acceptance_criteria) {
    text(row.id, 'criterion id'); text(row.description, 'criterion description');
    list(row.requirementIds, 'criterion requirementIds');
    row.requirementIds.forEach(id => text(id, 'requirement id'));
    unique(row.requirementIds, 'criterion requirementIds');
  }
  unique(input.acceptance_criteria.map(row => row.id), 'criterion IDs');
  return input.acceptance_criteria;
}
const proofKinds = ['command', 'browser', 'manual', 'report'];

function observation(evidence) {
  object(evidence, 'proof');
  if (!proofKinds.includes(evidence.kind)) throw new Error('Invalid proof kind');
  text(evidence.ref, 'proof source'); text(evidence.observed, 'observed result');
}

function receiptKey(proof) {
  const receipt = proof?.receiptRef;
  return typeof receipt?.id === 'string' && receipt.id.trim() &&
    typeof receipt.version === 'string' && receipt.version.trim() ? JSON.stringify([receipt.id, receipt.version]) : null;
}

function verificationReport(run, output) {
  object(output, 'verification report');
  sameRefs(output.candidateRefs, run.input.implementation_candidate);
  list(output.evidence, 'verification report evidence', false);
  for (const evidence of output.evidence) {
    observation(evidence);
    if (!receiptKey(evidence)) throw new Error('Verification proof requires a versioned execution receipt');
  }
}

function evidenceInput(run) {
  return run.graph.evidenceInputSource === 'workflowInput' ? run.input.workflowInput : run.input;
}

function sameVerificationScope(run, other) {
  return other.packId === run.packId && other.graph.id === run.graph.id && other.input?.projectId === run.input?.projectId;
}

function includesReceipt(evidence, refs) {
  return Array.isArray(evidence) && evidence.some(item => refs.has(receiptKey(item)));
}

function hasVerificationProof(run, refs, reportKinds) {
  return run.graph.nodes.some(node => {
    const isMatrix = node.outputContract === 'acceptance-matrix';
    if (!isMatrix && !node.produces?.some(kind => reportKinds.has(kind))) return false;
    return run.nodeStates[node.id].attempts.some(attempt => {
      const outputs = [...(attempt.outputRevisions ?? []).map(revision => revision.output), attempt.output];
      return outputs.some(output => isMatrix
        ? Array.isArray(output?.criteria) && output.criteria.some(row => includesReceipt(row?.evidence, refs))
        : includesReceipt(output?.evidence, refs));
    });
  });
}

function assertFreshVerificationReceipts(state, run, output) {
  if (!output.evidence.length) return;
  const refs = new Set(output.evidence.map(receiptKey));
  const candidate = JSON.stringify(refKeys(evidenceInput(run).implementation_candidate));
  const reportKinds = new Set(run.graph.nodes.filter(node => node.outputContract === 'verification-report')
    .map(node => node.produces[0]));
  // A new report version cannot rebind a recorded receipt to a different candidate.
  for (const prior of Object.values(state.runs)) {
    if (prior.id === run.id || !sameVerificationScope(run, prior)) continue;
    const priorCandidate = evidenceInput(prior)?.implementation_candidate;
    if (!priorCandidate || !hasVerificationProof(prior, refs, reportKinds)) continue;
    if (JSON.stringify(refKeys(priorCandidate)) !== candidate) {
      throw new Error('Verification execution receipt was already recorded for a different candidate; record a check for the pinned candidate');
    }
  }
}

function currentVerificationReports(run, node) {
  const reports = new Map();
  for (const nodeId of node.verificationReportSources) {
    const source = run.nodeStates[nodeId];
    const kind = run.graph.nodes.find(item => item.id === nodeId).produces[0];
    const attempt = source.attempts.at(-1);
    const matches = attempt?.artifacts?.filter(artifact => artifact.kind === kind);
    if (source.status !== 'completed' || attempt?.supervisorReview?.outcome !== 'accept' || matches?.length !== 1) {
      throw new Error(`Current accepted verification report is missing: ${nodeId}`);
    }
    verificationReport(run, attempt.output);
    const key = refKey(matches[0]);
    if (reports.has(key)) throw new Error('Current accepted verification report identities must be distinct');
    reports.set(key, { artifact: matches[0], evidence: attempt.output.evidence, nodeId, attemptNumber: source.attempts.length });
  }
  return reports;
}

function matrix(run, node, output) {
  object(output, 'acceptance matrix');
  sameRefs(output.candidateRefs, run.input.implementation_candidate);
  const reports = node.verificationReportSources && currentVerificationReports(run, node);
  if (reports) sameRefs(output.reportRefs, [...reports.values()].map(report => report.artifact), 'accepted verification reports');
  const required = criteria(run.input);
  list(output.criteria, 'matrix criteria');
  unique(output.criteria.map(row => row.id), 'matrix criterion IDs');
  if (output.criteria.length !== required.length || required.some(row => !output.criteria.some(result => result.id === row.id))) {
    throw new Error('Acceptance matrix must cover every criterion exactly once');
  }
  for (const row of output.criteria) {
    if (!['pass', 'fail', 'unverified'].includes(row.result)) throw new Error('Invalid criterion result');
    list(row.evidence, 'criterion evidence', row.result !== 'unverified');
    for (const evidence of row.evidence) {
      observation(evidence);
      if (reports) {
        object(evidence.sourceRef, 'criterion report source');
        const source = reports.get(refKey(evidence.sourceRef));
        if (!source || evidence.sourceRef.runId !== run.id || evidence.sourceRef.nodeId !== source.nodeId ||
            evidence.sourceRef.attemptNumber !== source.attemptNumber) {
          throw new Error('Criterion proof must cite the exact current accepted verification report attempt');
        }
        if (!source.evidence.some(item => item.ref === evidence.ref && item.kind === evidence.kind &&
            item.observed === evidence.observed && receiptKey(item) === receiptKey(evidence))) {
          throw new Error('Criterion proof is missing from its current accepted verification report');
        }
      }
    }
    if (row.result !== 'pass') text(row.gap, 'criterion gap');
  }
}

function sourceRequest(state, input) {
  artifactRefs(input.source_request);
  if (input.previous_triage) {
    const [previousRef] = artifactRefs(input.previous_triage);
    artifactRefs(input.reporter_update);
    const previous = Object.values(state.runs).find(run => run.graph.id === 'request-triage' &&
      run.nodeStates['assess-request']?.artifacts?.some(item => item.id === previousRef.artifactId && item.version === previousRef.version));
    if (!previous || previous.status !== 'completed' || previous.nodeStates['assess-request'].output?.disposition !== 'needs-info' ||
        previous.nodeStates['triage-disposition']?.outcome !== 'needs-info' ||
        artifactRefs(previous.input.source_request)[0].artifactId !== artifactRefs(input.source_request)[0].artifactId) {
      throw new Error('Triage follow-up must reference a prior needs-info report for the same request');
    }
  }
}

function triageHandoff(state, graph, input) {
  if (input.triage_handoff === undefined) return;
  const [ref] = artifactRefs(input.triage_handoff);
  const source = Object.values(state.runs).find(run => run.graph.id === 'request-triage' &&
    run.nodeStates['assess-request']?.artifacts?.some(item => item.id === ref.artifactId && item.version === ref.version));
  if (!source || source.status !== 'completed' || source.nodeStates['triage-disposition']?.outcome !== 'ready' ||
      source.nodeStates['triage-ready']?.status !== 'completed' || source.nodeStates.g1?.outcome === 'hold' ||
      source.nodeStates['assess-request'].output?.brief?.nextGraph !== graph.id) {
    throw new Error('Triage handoff needs a ready report routed to this Graph');
  }
}

function triage(run, output) {
  object(output, 'triage report');
  sameRefs(output.requestRefs, run.input.source_request);
  if (!['bug', 'enhancement'].includes(output.category)) throw new Error('Triage category must be bug or enhancement');
  if (!['issue', 'external-pr', 'feedback'].includes(output.surface)) throw new Error('Invalid triage surface');
  if (!['ready', 'needs-info', 'closed'].includes(output.disposition)) throw new Error('Invalid triage disposition');
  for (const name of ['duplicateCheck', 'priorDecisionCheck']) {
    object(output[name], name);
    text(output[name].result, `${name} result`);
    text(output[name].sourceRef, `${name} source`);
  }
  if (!['none', 'duplicate', 'already-implemented'].includes(output.duplicateCheck.result) ||
      !['none', 'rejected'].includes(output.priorDecisionCheck.result)) throw new Error('Invalid triage search result');
  object(output.claimCheck, 'claimCheck');
  if (!['confirmed', 'unverified', 'not-applicable'].includes(output.claimCheck.result)) throw new Error('Invalid claimCheck result');
  text(output.claimCheck.sourceRef, 'claimCheck source');
  if (output.disposition === 'ready') {
    object(output.brief, 'agent-ready brief');
    for (const field of ['problem', 'acceptanceBoundary', 'evidenceRef', 'owner']) text(output.brief[field], `brief ${field}`);
    if (!['product-discovery', 'implementation'].includes(output.brief.nextGraph)) throw new Error('Ready brief needs a valid next Graph');
    if (output.category === 'bug' && output.claimCheck.result !== 'confirmed') throw new Error('A ready bug needs confirmed reproduction');
    if (output.duplicateCheck.result !== 'none' || output.priorDecisionCheck.result === 'rejected') {
      throw new Error('Duplicate or previously rejected work is not ready');
    }
  }
  if (output.disposition === 'needs-info') {
    list(output.questions, 'triage questions'); output.questions.forEach((question, index) => text(question, `question ${index}`));
  }
  if (output.disposition === 'closed') text(output.reason, 'triage closure reason');
}

function workPlan(output) {
  object(output, 'work plan'); list(output.tickets, 'work tickets');
  output.tickets.forEach(ticket => object(ticket, 'work ticket'));
  unique(output.tickets.map(ticket => ticket.id), 'work ticket IDs');
  const ids = new Set(output.tickets.map(ticket => ticket.id));
  for (const ticket of output.tickets) {
    for (const field of ['id', 'deliverable', 'owner', 'verification']) text(ticket[field], `ticket ${field}`);
    list(ticket.blockers, 'ticket blockers', false);
    unique(ticket.blockers, 'ticket blockers');
    for (const blocker of ticket.blockers) {
      if (!ids.has(blocker) || blocker === ticket.id) throw new Error('Ticket blocker must name another ticket in the plan');
    }
  }
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error('Work ticket blockers contain a cycle');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const blocker of output.tickets.find(ticket => ticket.id === id).blockers) visit(blocker);
    visiting.delete(id); visited.add(id);
  }
  for (const id of ids) visit(id);
}

export function readyWorkTickets(plan, completedIds = []) {
  workPlan(plan);
  list(completedIds, 'completed ticket IDs', false);
  unique(completedIds, 'completed ticket IDs');
  const ids = new Set(plan.tickets.map(ticket => ticket.id));
  if (completedIds.some(id => !ids.has(id))) throw new Error('Completed ticket is outside the work plan');
  const completed = new Set(completedIds);
  return plan.tickets.filter(ticket => !completed.has(ticket.id) && ticket.blockers.every(id => completed.has(id))).map(ticket => ticket.id);
}

function workCompletion(run, output, artifacts) {
  object(output, 'work completion');
  const plan = run.nodeStates['implementation-plan']?.output;
  workPlan(plan);
  const candidate = artifacts?.filter(item => item.kind === 'implementation_candidate') ?? [];
  if (candidate.length !== 1) throw new Error('Work completion needs one integrated candidate');
  sameRefs(output.candidateRefs, candidate);
  list(output.tickets, 'ticket completion');
  output.tickets.forEach(row => object(row, 'ticket completion'));
  unique(output.tickets.map(row => row.id), 'ticket completion IDs');
  if (output.tickets.length !== plan.tickets.length || plan.tickets.some(ticket => !output.tickets.some(row => row.id === ticket.id))) {
    throw new Error('Work completion must cover every planned ticket exactly once');
  }
  for (const row of output.tickets) {
    if (row.result !== 'complete') throw new Error(`Ticket ${row.id} is not complete`);
    text(row.evidenceRef, 'ticket completion evidence');
    text(row.observed, 'ticket observed result');
  }
}

function verificationProfile(input) {
  const profile = input.project_verification;
  if (profile === undefined) return;
  object(profile, 'project_verification');
  artifactRefs(profile.identity);
  for (const field of ['surface', 'launchRef', 'doctorRef', 'driveRef', 'evidenceRef', 'cleanupRef']) {
    text(profile[field], `project_verification ${field}`);
  }
  list(profile.features, 'verification features');
  profile.features.forEach(feature => object(feature, 'verification feature'));
  unique(profile.features.map(feature => feature.id), 'verification feature IDs');
  for (const feature of profile.features) {
    text(feature.id, 'verification feature id'); text(feature.path, 'verification feature path');
    text(feature.proof, 'verification feature proof');
  }
  object(profile.proofRun, 'verification profile proof run');
  if (!profile.features.some(feature => feature.id === profile.proofRun.featureId)) throw new Error('Profile proof run needs a mapped feature');
  text(profile.proofRun.evidenceRef, 'profile proof evidence');
  if (profile.proofRun.cleanupPreservedEvidence !== true) throw new Error('Profile proof must preserve evidence after cleanup');
}
function acceptedArchitecture(state, context) {
  object(context, 'architecture context'); text(context.systemId, 'architecture systemId');
  const refs = artifactRefs(context.baseline);
  if (refs.length !== 1) throw new Error('Exactly one architecture baseline is required');
  text(context.decisionId, 'architecture decisionId');
  const decision = state.decisions.find(item => item.id === context.decisionId);
  const source = state.runs[decision?.runId];
  const gate = source?.graph.nodes.find(node => node.id === decision?.nodeId);
  if (decision?.outcome !== 'accept' || gate?.decisionContract?.type !== 'architecture-approval' ||
    !source.nodeStates[gate.id].attempts.some(attempt => attempt.decisionId === decision.id) ||
    source.input.system_id !== context.systemId) throw new Error('Architecture reference needs a recorded acceptance for this system');
  const attempt = source.nodeStates[gate.decisionContract.sourceNode].attempts.find(item =>
    item.artifacts?.some(artifact => artifact.id === refs[0].artifactId && artifact.version === refs[0].version));
  if (!attempt || !decision.evidence.some(item => item.subjectRefs?.some(ref => refKey(ref) === refKey(refs[0])))) {
    throw new Error('Architecture acceptance does not cover this baseline version');
  }
  return attempt.output;
}
function architectureContext(state, input) {
  const context = input.architecture_context;
  object(context, 'architecture_context');
  if (context.disposition === 'not-applicable') text(context.rationale, 'architecture non-applicability rationale');
  else if (context.disposition === 'baseline') acceptedArchitecture(state, context);
  else throw new Error('Architecture context must select baseline or not-applicable');
}
function architecture(state, run, output) {
  object(output, 'architecture baseline');
  text(run.input.system_id, 'system_id');
  if (output.systemId !== run.input.system_id) throw new Error('Architecture system must match the run');
  text(output.summary, 'architecture summary'); text(output.diagram, 'architecture/data-flow diagram');
  if (!['proposed', 'partial', 'implemented'].includes(output.implementationStatus)) throw new Error('Architecture implementation status is required');
  list(output.invariants, 'architecture invariants');
  unique(output.invariants.map(row => row.id), 'invariant IDs');
  for (const row of output.invariants) {
    if (!/^INV-[A-Za-z0-9-]+$/.test(row.id)) throw new Error('Invariant IDs must start with INV-');
    for (const field of ['rule', 'enforcement', 'proof']) text(row[field], `invariant ${field}`);
    if (!['active', 'retired'].includes(row.status)) throw new Error('Invariant status is required');
  }
  if (run.input.previous_architecture) {
    const previous = acceptedArchitecture(state, run.input.previous_architecture);
    if (previous.systemId !== output.systemId) throw new Error('Previous architecture belongs to another system');
    for (const old of previous.invariants) {
      const row = output.invariants.find(item => item.id === old.id);
      if (!row) throw new Error(`Preserve invariant ${old.id}, using retired status when appropriate`);
      if (row.rule !== old.rule || row.status !== old.status) text(row.changeReason, `changeReason for ${old.id}`);
    }
  }
}
const sha = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
function deliveryInput(input) {
  const target = input.delivery_target;
  object(target, 'delivery_target'); text(target.repository, 'repository'); text(target.prUrl, 'prUrl');
  if (!sha(target.headSha)) throw new Error('Delivery target needs a full head SHA');
  list(input.required_checks, 'required_checks'); input.required_checks.forEach(id => text(id, 'check name')); unique(input.required_checks, 'required checks');
  if (!Number.isInteger(input.required_approvals) || input.required_approvals < 0) throw new Error('required_approvals must be a nonnegative integer');
}
function delivery(run, output) {
  object(output, 'delivery report');
  sameRefs(output.candidateRefs, run.input.implementation_candidate);
  const target = run.input.delivery_target;
  if (output.headSha !== target.headSha || output.prUrl !== target.prUrl) throw new Error('Delivery report must match the pinned PR and head SHA');
  if (!['open', 'merged'].includes(output.state)) throw new Error('Delivery state must be open or merged');
  list(output.checks, 'delivery checks', false); unique(output.checks.map(row => row.name), 'check names');
  for (const check of output.checks) {
    text(check.name, 'check name'); text(check.sourceRef, 'check source');
    if (check.headSha !== target.headSha) throw new Error('Check is stale for the PR head');
    if (!['pass', 'fail', 'pending', 'unverified'].includes(check.result)) throw new Error('Invalid delivery check result');
  }
  list(output.approvals, 'approvals', false); unique(output.approvals.map(row => row.actorId), 'approval actors');
  for (const approval of output.approvals) {
    text(approval.actorId, 'approval actor'); text(approval.sourceRef, 'approval source');
    if (approval.headSha !== target.headSha) throw new Error('Approval is stale for the PR head');
  }
  object(output.review, 'independent review'); text(output.review.sourceRef, 'review source');
  if (output.review.headSha !== target.headSha) throw new Error('Independent review is stale for the PR head');
  if (!['approve', 'request-changes', 'blocked'].includes(output.review.verdict)) throw new Error('Invalid review verdict');
  if (!Number.isInteger(output.unresolvedFindings) || output.unresolvedFindings < 0 || typeof output.mergeable !== 'boolean') throw new Error('Delivery findings and mergeability are required');
  if (output.state === 'merged') {
    object(output.mergeEvent, 'merge event'); text(output.mergeEvent.sourceRef, 'merge event source');
    if (output.mergeEvent.headSha !== target.headSha || !sha(output.mergeEvent.mergeSha)) throw new Error('Merge event must identify the accepted head and merge commit');
  }
}

function singleArtifact(run, nodeId, kind) {
  const artifacts = run.nodeStates[nodeId]?.artifacts?.filter(item => item.kind === kind) ?? [];
  if (artifacts.length !== 1) throw new Error(`Expected one current ${kind} artifact from ${nodeId}`);
  return artifacts[0];
}
function technicalDesign(run, output) {
  object(output, 'technical design');
  sameRefs(output.requirementRefs, run.input.versioned_requirement);
  for (const field of ['problem', 'scope', 'approach', 'rollback']) text(output[field], `technical design ${field}`);
  for (const [key, fields] of Object.entries({
    alternatives: ['name', 'reason'], boundaries: ['path', 'responsibility'],
    failureModes: ['scenario', 'handling'], verification: ['claim', 'check'], contextIndex: ['path', 'purpose']
  })) {
    list(output[key], `technical design ${key}`);
    for (const row of output[key]) { object(row, key); for (const field of fields) text(row[field], `${key} ${field}`); }
  }
  unique(output.contextIndex.map(row => row.path), 'context index paths');
}
function designComprehension(run, output) {
  object(output, 'design comprehension');
  sameRefs(output.designRefs, [singleArtifact(run, 'draft-technical-design', 'technical_design')]);
  text(output.paraphrase, 'design paraphrase'); text(output.sessionRef, 'fresh session reference');
  list(output.readPaths, 'readPaths'); output.readPaths.forEach(path => text(path, 'read path'));
  unique(output.readPaths, 'readPaths');
  const design = run.nodeStates['draft-technical-design'].output;
  for (const row of design.contextIndex) if (!output.readPaths.includes(row.path)) throw new Error(`Comprehension omitted ${row.path}`);
  list(output.gaps, 'comprehension gaps', false);
  for (const gap of output.gaps) { object(gap, 'comprehension gap'); text(gap.id, 'gap id'); text(gap.summary, 'gap summary'); }
  unique(output.gaps.map(gap => gap.id), 'comprehension gap IDs');
}
const designAxes = ['zoom-out-reuse', 'comprehension', 'failure-modes', 'implementation-feasibility'];
function designAudit(run, output) {
  object(output, 'design audit');
  sameRefs(output.designRefs, [singleArtifact(run, 'draft-technical-design', 'technical_design')]);
  list(output.axes, 'design audit axes'); unique(output.axes.map(row => row.axis), 'design audit axes');
  if (output.axes.length !== designAxes.length || designAxes.some(axis => !output.axes.some(row => row.axis === axis))) {
    throw new Error('Design audit must cover every axis once');
  }
  for (const row of output.axes) {
    if (!['pass', 'concern', 'block'].includes(row.verdict)) throw new Error('Invalid design audit verdict');
    text(row.evidenceRef, 'design audit evidence');
  }
  list(output.findings, 'design findings', false); unique(output.findings.map(row => row.id), 'design finding IDs');
  for (const row of output.findings) {
    text(row.id, 'design finding id'); text(row.summary, 'design finding summary'); text(row.evidenceRef, 'design finding evidence');
    if (!designAxes.includes(row.axis) || !['P0', 'P1', 'P2', 'P3'].includes(row.severity)) throw new Error('Invalid design finding');
  }
  for (const row of output.axes) {
    if (row.verdict !== 'pass' && !output.findings.some(finding => finding.axis === row.axis)) {
      throw new Error(`Nonpassing axis ${row.axis} needs a finding`);
    }
  }
}
function acceptedDesign(state, context) {
  object(context, 'technical design context');
  const refs = artifactRefs(context.design);
  if (refs.length !== 1) throw new Error('Exactly one accepted technical design is required');
  text(context.decisionId, 'technical design decisionId');
  const decision = state.decisions.find(item => item.id === context.decisionId);
  const source = state.runs[decision?.runId];
  const gate = source?.graph.nodes.find(node => node.id === decision?.nodeId);
  if (decision?.outcome !== 'accept' || gate?.decisionContract?.type !== 'technical-design-approval' ||
      !source.nodeStates[gate.id].attempts.some(attempt => attempt.decisionId === decision.id)) {
    throw new Error('Technical design reference needs a recorded acceptance');
  }
  const artifact = singleArtifact(source, 'draft-technical-design', 'technical_design');
  sameRefs(refs, [artifact]);
  if (!decision.evidence.some(item => item.subjectRefs?.some(ref => refKey(ref) === refKey(refs[0])))) {
    throw new Error('Technical design acceptance does not cover this version');
  }
  return source;
}
function technicalDesignContext(state, input) {
  const source = acceptedDesign(state, input.technical_design_context);
  if (source.input.feature !== input.feature) throw new Error('Technical design belongs to another feature');
  if (input.versioned_requirement) sameRefs(source.input.versioned_requirement, input.versioned_requirement);
}
function designDrift(run, output) {
  object(output, 'design drift report');
  sameRefs(output.designRefs, run.input.technical_design_context.design);
  if (output.codeSha !== run.input.code_sha || !sha(output.codeSha)) throw new Error('Design drift must match the pinned code SHA');
  list(output.rows, 'design drift rows'); unique(output.rows.map(row => row.id), 'design drift row IDs');
  for (const row of output.rows) {
    for (const field of ['id', 'designClaim', 'codeRef', 'observed', 'evidenceRef']) text(row[field], `design drift ${field}`);
    if (!['matched', 'doc-stale', 'code-diverged', 'unverified'].includes(row.status)) throw new Error('Invalid design drift status');
  }
}

// Nodes that can still run when `skipped` never does. An ALL join needs every
// predecessor, so a skipped parallel branch also stops the join.
function reachableWithout(graph, skipped) {
  const reached = new Set(graph.start === skipped ? [] : [graph.start]);
  const types = new Map(graph.nodes.map(item => [item.id, item.type]));
  for (let changed = true; changed;) {
    changed = false;
    for (const item of graph.nodes) {
      if (item.id === skipped || reached.has(item.id)) continue;
      const incoming = graph.edges.filter(edge => edge.to === item.id);
      const ready = types.get(item.id) === 'join'
        ? incoming.length && incoming.every(edge => reached.has(edge.from))
        : incoming.some(edge => reached.has(edge.from));
      if (ready) { reached.add(item.id); changed = true; }
    }
  }
  return reached;
}

const outputTypes = ['acceptance-matrix', 'verification-report', 'architecture-baseline', 'delivery-report', 'triage-report', 'work-plan', 'work-completion', 'technical-design', 'design-comprehension', 'design-audit', 'design-drift-report'];
const decisionTypes = ['acceptance-proof', 'architecture-approval', 'delivery-readiness', 'triage-routing', 'technical-design-approval', 'design-drift-disposition'];
const inputTypes = ['acceptance-criteria', 'architecture-context', 'delivery-target', 'source-request', 'triage-handoff-optional', 'project-verification-optional', 'technical-design-context-optional', 'design-drift-target'];
export function validateContractConfiguration(graph) {
  if (graph.evidenceInputSource !== undefined &&
      (graph.evidenceInputSource !== 'workflowInput' || !graph.workflowContract)) {
    throw new Error('Evidence input source requires a contracted workflowInput');
  }
  if (graph.inputContracts !== undefined) list(graph.inputContracts, 'inputContracts', false);
  for (const type of graph.inputContracts ?? []) if (!inputTypes.includes(type)) throw new Error(`Unknown input contract: ${type}`);
  for (const node of graph.nodes) {
    if (node.outputContract && (node.type !== 'task' || !outputTypes.includes(node.outputContract))) throw new Error('Invalid output contract');
    if (node.outputContract === 'verification-report' && (node.produces?.length !== 1 || !node.review)) {
      throw new Error('Verification report contract requires exactly one artifact kind and supervisor review');
    }
    if (node.verificationReportSources !== undefined) {
      if (node.outputContract !== 'acceptance-matrix') throw new Error('Verification report sources require an acceptance matrix');
      list(node.verificationReportSources, 'verification report sources');
      unique(node.verificationReportSources, 'verification report sources');
      const upstream = new Set([node.id]);
      for (const id of upstream) for (const edge of graph.edges.filter(edge => edge.to === id)) upstream.add(edge.from);
      const sources = node.verificationReportSources.map(id => graph.nodes.find(source => source.id === id && upstream.has(id)));
      if (sources.some(source => source?.outputContract !== 'verification-report')) {
        throw new Error('Acceptance matrix report sources must be upstream verification reports');
      }
      unique(sources.map(source => source.produces[0]), 'verification report source kinds');
      for (const source of sources) {
        if (reachableWithout(graph, source.id).has(node.id)) {
          throw new Error(`Acceptance matrix report source ${source.id} must run on every path to ${node.id}`);
        }
      }
    }
    if (node.decisionContract) {
      const contract = node.decisionContract;
      const source = graph.nodes.find(item => item.id === contract.sourceNode);
      if (node.type !== 'decision' || !decisionTypes.includes(contract.type) || !source?.outputContract) throw new Error('Invalid decision contract');
      const expected = { 'acceptance-proof': 'acceptance-matrix', 'architecture-approval': 'architecture-baseline', 'delivery-readiness': 'delivery-report', 'triage-routing': 'triage-report', 'technical-design-approval': 'design-audit', 'design-drift-disposition': 'design-drift-report' }[contract.type];
      if (source.outputContract !== expected) throw new Error('Decision contract source has the wrong output contract');
      const pending = [node.id], ancestors = new Set();
      while (pending.length) {
        const id = pending.pop();
        for (const edge of graph.edges.filter(edge => edge.to === id)) {
          if (!ancestors.has(edge.from)) { ancestors.add(edge.from); pending.push(edge.from); }
        }
      }
      if (!ancestors.has(source.id)) throw new Error('Contract source must precede its decision');
    }
  }
}
export function validateRunContracts(state, graph, input) {
  if (graph.evidenceInputSource === 'workflowInput') input = input.workflowInput;
  for (const type of graph.inputContracts ?? []) {
    if (type === 'acceptance-criteria') { criteria(input); artifactRefs(input.implementation_candidate); }
    if (type === 'architecture-context') architectureContext(state, input);
    if (type === 'delivery-target') { deliveryInput(input); artifactRefs(input.implementation_candidate); }
    if (type === 'source-request') sourceRequest(state, input);
    if (type === 'triage-handoff-optional') triageHandoff(state, graph, input);
    if (type === 'project-verification-optional') verificationProfile(input);
    if (type === 'technical-design-context-optional' && input.technical_design_context !== undefined) technicalDesignContext(state, input);
    if (type === 'design-drift-target') {
      technicalDesignContext(state, input);
      if (!sha(input.code_sha)) throw new Error('Design drift target needs a full code SHA');
    }
  }
}
export function validateOutputContract(state, run, node, output, artifacts) {
  const originalRun = run;
  if (run.graph?.evidenceInputSource === 'workflowInput') run = { ...run, input: run.input.workflowInput };
  if (node.outputContract && artifacts) {
    const isVerificationReport = node.outputContract === 'verification-report';
    const kind = isVerificationReport ? node.produces[0] : { 'acceptance-matrix': 'acceptance_matrix', 'architecture-baseline': 'architecture_baseline', 'delivery-report': 'delivery_report', 'triage-report': 'triage_report', 'work-plan': 'implementation_plan', 'work-completion': 'integration_test_report', 'technical-design': 'technical_design', 'design-comprehension': 'design_comprehension', 'design-audit': 'design_audit', 'design-drift-report': 'design_drift_report' }[node.outputContract];
    const identities = artifacts.filter(item => item.kind === kind);
    if (identities.length !== 1) throw new Error(`Contract requires exactly one ${kind} artifact`);
    artifactRefs(identities);
    for (const priorRun of Object.values(state.runs)) {
      if (isVerificationReport && !sameVerificationScope(originalRun, priorRun)) continue;
      for (const prior of Object.values(priorRun.nodeStates).flatMap(ns => ns.attempts)) {
        if (prior.artifacts?.some(item => item.id === identities[0].id && item.version === identities[0].version)) {
          throw new Error('Contract artifact identity/version was already submitted; publish a new version');
        }
      }
    }
  }
  if (node.outputContract === 'verification-report') {
    verificationReport(run, output);
    assertFreshVerificationReceipts(state, originalRun, output);
  }
  if (node.outputContract === 'acceptance-matrix') matrix(run, node, output);
  if (node.outputContract === 'architecture-baseline') architecture(state, run, output);
  if (node.outputContract === 'delivery-report') delivery(run, output);
  if (node.outputContract === 'triage-report') triage(run, output);
  if (node.outputContract === 'work-plan') workPlan(output);
  if (node.outputContract === 'work-completion') workCompletion(run, output, artifacts);
  if (node.outputContract === 'technical-design') technicalDesign(run, output);
  if (node.outputContract === 'design-comprehension') designComprehension(run, output);
  if (node.outputContract === 'design-audit') designAudit(run, output);
  if (node.outputContract === 'design-drift-report') designDrift(run, output);
}
export function validateDecisionContract(state, run, node, actor, outcome, evidence) {
  const originalRun = run;
  if (run.graph?.evidenceInputSource === 'workflowInput') run = { ...run, input: run.input.workflowInput };
  const contract = node.decisionContract;
  if (contract?.type === 'triage-routing') {
    const source = run.nodeStates[contract.sourceNode];
    if (source?.status !== 'completed') throw new Error('Triage report is not completed');
    triage(run, source.output);
    if (outcome !== source.output.disposition) throw new Error('Triage decision must match the report disposition');
  }
  if (!contract || !['accept', 'ready', 'merged'].includes(outcome)) return;
  const source = run.nodeStates[contract.sourceNode];
  if (source?.status !== 'completed') throw new Error('Contract evidence is not completed');
  const sourceNode = run.graph.nodes.find(item => item.id === contract.sourceNode);
  validateOutputContract(state, originalRun, sourceNode, source.output);
  if (contract.type === 'acceptance-proof') {
    const matrixArtifact = source.artifacts.find(artifact => artifact.kind === 'acceptance_matrix');
    if (!matrixArtifact) throw new Error('Acceptance matrix artifact is missing');
    for (const row of source.output.criteria) {
      if (row.result === 'fail') throw new Error(`Failed criterion ${row.id} blocks acceptance`);
      if (row.result === 'unverified') {
        if (actor.kind !== 'human' || !actor.roles.includes('human-owner')) throw new Error('Unverified criteria require a human exception');
        const exception = evidence.find(item => item.kind === 'acceptance_exception' && item.criterionId === row.id);
        text(exception?.reason, `exception reason for ${row.id}`); text(exception?.risk, `exception risk for ${row.id}`);
        sameRefs(exception.subjectRefs, [matrixArtifact]);
      }
    }
  }
  if (contract.type === 'delivery-readiness') {
    const report = source.output;
    if (run.input.required_checks.some(name => !report.checks.some(check => check.name === name && check.result === 'pass')) ||
      report.review.verdict !== 'approve' || report.approvals.length < run.input.required_approvals || report.unresolvedFindings !== 0 || !report.mergeable && report.state !== 'merged') {
      throw new Error('Delivery gates have not passed on the pinned head');
    }
    if ((outcome === 'merged') !== (report.state === 'merged')) throw new Error('Delivery outcome must match the observed merge state');
  }
  if (contract.type === 'technical-design-approval') {
    const comprehension = run.nodeStates['comprehension-review'];
    if (comprehension?.status !== 'completed') throw new Error('Design comprehension is not completed');
    designComprehension(run, comprehension.output);
    if (comprehension.output.gaps.length || source.output.axes.some(row => row.verdict === 'block')) {
      throw new Error('Design comprehension gaps or blocked audit axes prevent acceptance');
    }
    const design = singleArtifact(run, 'draft-technical-design', 'technical_design');
    const audit = singleArtifact(run, contract.sourceNode, 'design_audit');
    const dispositions = evidence.filter(item => item.kind === 'design_finding_disposition');
    unique(dispositions.map(item => item.findingId), 'design finding dispositions');
    if (dispositions.some(item => !source.output.findings.some(finding => finding.id === item.findingId))) {
      throw new Error('Design disposition references an unknown finding');
    }
    for (const finding of source.output.findings) {
      const disposition = dispositions.find(item => item.findingId === finding.id);
      if (!disposition || !['resolved', 'accepted-risk'].includes(disposition.status)) throw new Error(`Finding ${finding.id} needs a disposition`);
      text(disposition.reason, `finding ${finding.id} disposition reason`);
      sameRefs(disposition.subjectRefs, [design, audit]);
      if (disposition.status === 'accepted-risk' && (actor.kind !== 'human' || !actor.roles.includes('human-owner'))) {
        throw new Error('Accepted design risk requires a human-owner');
      }
      if (disposition.status === 'resolved') text(disposition.proofRef, `finding ${finding.id} resolution proof`);
    }
  }
  if (contract.type === 'design-drift-disposition' && source.output.rows.some(row => row.status !== 'matched')) {
    throw new Error('Design drift remains; reconcile and run again on a pinned code SHA');
  }
}

export function validateVerificationDecision(payload) {
  object(payload, 'verification_decision');
  text(payload.id, 'verification_decision.id');
  text(payload.version, 'verification_decision.version');
  text(payload.decisionId, 'verification_decision.decisionId');
  artifactRefs(payload.candidateRefs);
  if (!['accept', 'hold', 'rework'].includes(payload.outcome)) {
    throw new Error('verification_decision.outcome must be accept, hold, or rework');
  }
  text(payload.decidedAt, 'verification_decision.decidedAt');
  text(payload.decidedBy, 'verification_decision.decidedBy');
  if (payload.manifestRef !== undefined) {
    artifactRefs([payload.manifestRef]);
  }
  if (payload.prHead !== undefined) {
    object(payload.prHead, 'verification_decision.prHead');
    text(payload.prHead.repository, 'verification_decision.prHead.repository');
    if (!Number.isSafeInteger(payload.prHead.pullNumber) || payload.prHead.pullNumber < 1) {
      throw new Error('verification_decision.prHead.pullNumber must be a positive integer');
    }
    if (!sha(payload.prHead.headSha)) {
      throw new Error('verification_decision.prHead.headSha must be a full commit SHA');
    }
  }
  if (payload.riskLevel !== undefined && !['low', 'medium', 'high'].includes(payload.riskLevel)) {
    throw new Error('verification_decision.riskLevel must be low, medium, or high');
  }
  if (payload.neverAutoMerge !== undefined) {
    list(payload.neverAutoMerge, 'verification_decision.neverAutoMerge', false);
    payload.neverAutoMerge.forEach(item => text(item, 'verification_decision.neverAutoMerge entry'));
  }
  return payload;
}

export function validateIncidentBrief(payload) {
  object(payload, 'incident_brief');
  text(payload.id, 'incident_brief.id');
  text(payload.version, 'incident_brief.version');
  if (!['release-observation', 'production-monitoring'].includes(payload.sourceGraph)) {
    throw new Error('incident_brief.sourceGraph must be release-observation or production-monitoring');
  }
  text(payload.sourceRunId, 'incident_brief.sourceRunId');
  text(payload.symptom, 'incident_brief.symptom');
  text(payload.affectedUsers, 'incident_brief.affectedUsers');
  object(payload.timeWindow, 'incident_brief.timeWindow');
  text(payload.timeWindow.start, 'incident_brief.timeWindow.start');
  text(payload.timeWindow.end, 'incident_brief.timeWindow.end');
  if (payload.candidateRefs !== undefined) {
    artifactRefs(payload.candidateRefs);
  }
  list(payload.evidenceRefs, 'incident_brief.evidenceRefs');
  payload.evidenceRefs.forEach(ref => text(ref, 'incident_brief.evidenceRefs entry'));
  text(payload.owner, 'incident_brief.owner');
  if (payload.severity !== undefined && !['P0', 'P1', 'P2', 'P3'].includes(payload.severity)) {
    throw new Error('incident_brief.severity must be P0, P1, P2, or P3');
  }
  if (payload.firstFailingSignal !== undefined) {
    text(payload.firstFailingSignal, 'incident_brief.firstFailingSignal');
  }
  return payload;
}
