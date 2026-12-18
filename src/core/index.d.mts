export type StrategicKeyResult = { id: string; target: number; unit: string; source: string; window: string; baseline?: number; windowEnd?: string };
export type StrategicGoal = { id: string; title: string; parentGoalId?: string } & (
  | { kind: 'long-term'; quarter?: never; keyResults?: StrategicKeyResult[] }
  | { kind: 'quarterly-okr'; quarter: string; keyResults: StrategicKeyResult[] }
);
export type ContractPin = { contractId: string; section: 'product' | 'design' | 'technical'; commit: string };
export type ContractFreeze = { project: { id: string; ownerId: string }; contractId: string; actor: Actor; reason: string; idempotencyKey: string };
export type Actor = { id: string; kind: 'human' | 'agent' | 'system'; roles: string[]; executionId?: string | null };
export type DeliveryLimits = { sliceMs: number; idleMs: number; fixRounds: number; fullRegressions: number;
  parallelAgents: number; concurrentRuns: number; noProgressRuns: number; runResets: number;
  implementationCorrections: number; testDatabases: number; sourceSnapshots: number };
export const DELIVERY_LIMITS: Readonly<DeliveryLimits>;
export const DELIVERY_LIMIT_HARD_MAX: Readonly<DeliveryLimits>;
export function normalizeDeliveryLimits(value?: Partial<DeliveryLimits>): DeliveryLimits;
export type EvidenceSubjectRef = { artifactId: string; version: string };
export type DispatchAttempt = { runId: string; nodeId: string; attempt: number; phase: 'work' | 'supervisor' };
export type SelfReviewRef = { runId: string; nodeId: string; attempt: number; round: number };
export type Evidence = { kind?: string; artifactId?: string; version?: string; subjectRefs?: EvidenceSubjectRef[]; selfReviewRef?: SelfReviewRef; [key: string]: unknown };
export type WorkflowReference = { packId: string; packVersion: string; graphId: string; graphVersion: string };
export type WorkflowMapping = { source: 'input'; path: string[] } | { source: 'node'; nodeId: string; path: string[] };
export type WorkflowContract = { version: 1; inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown>; outputMapping: Record<string, WorkflowMapping> };
export type Node = { id: string; type: 'task' | 'decision' | 'join' | 'end' | 'workflow'; workflow?: WorkflowReference; inputMapping?: Record<string, WorkflowMapping>; role?: string; mode?: 'all'; decisionType?: string; decisionTraceRequired?: boolean; deliveryMilestone?: true; deliveryCheck?: { kind: 'fix_reverify' | 'full_regression'; receiptKind: string; sourceNodeId: string; sourceKind: string; whenPresent?: boolean }; outcomeCapabilities?: Record<string, string>; shadowAllowedActions?: string[]; shadow?: { trigger: 'before-dispatch'; reviewer: 'same-agent'; required: true }; independentOf?: string[]; candidateNodes?: string[]; candidateKinds?: string[]; requiredInputs?: string[]; requiredInputAny?: string[][]; produces?: string[]; review?: { supervisorRole: string; maxSelfReviews?: 1 | 2 | 3 | 4 | 5; decisionType?: string; requiredSourceRefs?: { reportKind: string; sources: { nodeId: string; kind: string }[] } }; reworkTarget?: string; reworkOutcome?: string; maxReworks?: number; [key: string]: unknown };
export type Graph = { id: string; version: string; start: string; nodes: Node[]; edges: { from: string; to: string; when?: string | string[] }[]; workflowContract?: WorkflowContract; compatibility?: Compatibility; requiredRunInputs?: string[]; maxRunResets?: number; deliveryContract?: { goalInput: string; acceptanceInput: string; verificationPlanInput?: string }; hostAdmission?: { standardGraphId: string; reviewedNodeId: string; admissionOnlyInputs?: string[] }; [key: string]: unknown };
export function decisionOutcomes(run: { graph: Pick<Graph, 'edges'> }, node: Pick<Node, 'id' | 'reworkTarget' | 'reworkOutcome'> & { outcomes?: string[] }): string[];
/** Stable SHA-256 identity for a complete run snapshot; object key order is ignored. */
export function runValidationDigest(run: object): string;
export type Compatibility = { coreRange?: string; contracts?: Record<string, number>; requiredCapabilities?: Record<string, string> | string[]; optionalCapabilities?: Record<string, string> | string[] };
export type Pack = { id: string; version: string; graphs: Graph[]; graphStartRoles?: Record<string, string[]>; compatibility?: Compatibility; release?: { digest: string; publishedAt?: string }; handoffContracts?: { contract: string; version: number; sourceGraphId: string; requiredStatus?: string; targetPackId: string; targetGraphId: string; eventArtifactKind: string; requiredCapability?: string }[]; incomingHandoffs?: { contract: string; contractVersion: number; sourcePackId: string; sourceGraphId: string; targetGraphId: string; requiredCapability?: string }[]; decisionRules?: { type: string; mode: string; allowedKinds?: Actor['kind'][]; allowedRoles?: string[]; requiredEvidence?: string[]; requiresHuman?: boolean; allowUnresolvedSevere?: boolean }[]; [key: string]: unknown };
export type State = { revision: number; packs: Record<string, Pack>; runs: Record<string, unknown>; deliveries?: Record<string, unknown>; decisions: unknown[]; audit: unknown[]; idempotency: Record<string, unknown>; control?: { companyId: string; organization: unknown; enabledPacks: { packId: string; version: string }[]; [key: string]: unknown } };
export type SourceRef = { kind: 'run_input'; key: string } | { kind: 'product_decision' | 'decision'; id: string } | { kind: 'artifact'; id: string; version: string } | { kind: 'external'; url: string };
export type ShadowCandidateRef = { id: string; version: string; digest?: string };
export type ShadowPolicy = { enabled: boolean; allowSameAgent: boolean; allowAgentTrigger: boolean; allowGraphTrigger: boolean; maxDurationSeconds: number; allowedAdapterTypes: ('process' | 'codex_local' | 'claude_local' | 'opencode_local' | 'paperclip_runner')[] };
export type ShadowFinding = { severity: 'P0' | 'P1' | 'P2' | 'P3'; summary: string; sourceRef: ShadowCandidateRef; resolved?: boolean };
export type ShadowReviewResult = { status: 'reviewed'; schemaVersion: 1; verdict: 'accept' | 'rework'; candidateRefs: ShadowCandidateRef[]; findings: ShadowFinding[]; outputDigest: string; provenance?: { adapterType: 'process' | 'codex_local' | 'claude_local' | 'opencode_local' | 'paperclip_runner'; synthetic: boolean } } | { status: 'synthetic-fixture-reviewed'; findings: ShadowFinding[]; outputDigest: string };
export function validateShadowReviewResult(result: ShadowReviewResult, snapshot: { id: string; candidateRefs: ShadowCandidateRef[] }): ShadowReviewResult & { snapshotId: string };
export type SourcedEvidence = { kind: string; summary: string; sourceRef: SourceRef; [key: string]: unknown };
export interface Store { read(): Promise<State | null>; write(state: State, expectedRevision: number): Promise<void> }
export class RevisionConflict extends Error {}
export function recordIntervention(engine: GraphEngine, args: { runId: string; nodeId?: string | null; actor: Actor; kind: 'retry' | 'judge' | 'approve' | 'carry' | 'trigger' | 'stand-in'; reason: string; evidence: Evidence[]; outcomeSignal: string; idempotencyKey?: string }): Promise<any>;
export function proposeInterventionImprovement(engine: GraphEngine, args: { runId: string; actor: Actor; interventionIds: string[]; mechanism: string; expectedOutcome: string; evidence: Evidence[]; idempotencyKey?: string }): Promise<any>;
export function updateInterventionImprovement(engine: GraphEngine, args: { runId: string; actor: Actor; previousDecisionId: string; status: 'graduated' | 'reopened' | 'retired'; reason: string; evidence: Evidence[]; outcomeSignal: string; idempotencyKey?: string }): Promise<any>;
export function interventionReport(engine: GraphEngine, runId: string): Promise<any>;
export function readyWorkTickets(plan: { tickets: { id: string; deliverable: string; owner: string; verification: string; blockers: string[] }[] }, completedIds?: string[]): string[];
export class MemoryStore implements Store { read(): Promise<State | null>; write(state: State, expectedRevision: number): Promise<void> }
export class FileStore implements Store { constructor(path: string); path: string; read(): Promise<State | null>; write(state: State, expectedRevision: number): Promise<void> }
export const CORE_RUNTIME: { readonly version: '0.8.9'; readonly schemaVersion: 1; readonly contracts: Readonly<Record<string, number>>; readonly capabilities: Readonly<Record<string, string>> };
export function satisfies(version: string, range: string): boolean;
export function capabilityAvailable(pack: Pack | null, graph: Graph | null, name: string, options?: { runtime?: typeof CORE_RUNTIME; availableCapabilities?: Record<string, string> }): boolean;
export function compatibilityIssues(pack: Pack, graph?: Graph | null, options?: { runtime?: typeof CORE_RUNTIME; availableCapabilities?: Record<string, string> }): string[];
export function assertCompatible(pack: Pack, graph?: Graph | null, options?: { runtime?: typeof CORE_RUNTIME; availableCapabilities?: Record<string, string> }): void;
export function preflightPackChange(args: { catalog: Pack[]; enabled: { packId: string; version: string }[]; candidate?: { packId: string; version: string }; activeRuns?: any[]; runtime?: typeof CORE_RUNTIME; availableCapabilities?: Record<string, string> }): { ok: boolean; issues: string[]; unavailableGraphs: { packId: string; version: string; graphId: string; issues: string[] }[] };
export class CompanyControlPlane {
  constructor(options: { store?: Store; companyId: string; now?: () => string; availableCapabilities?: Record<string, string>; trustedProviders?: string[] });
  getSetup(): Promise<any>;
  getTemporaryAgentPolicy(): Promise<TemporaryAgentPolicy>;
  recordTemporaryAgentEvent(args: {actor:Actor;reason:string;operation:string;requestKey:string;requestDigest?:string;temporaryAgentId?:string;outcome:"requested"|"accepted"|"request-failed";error?:string}): Promise<any>;
  configureTemporaryAgentPolicy(args: { policy: Partial<TemporaryAgentPolicy>; actor: Actor; reason: string; idempotencyKey: string }): Promise<TemporaryAgentPolicy>;
  getShadowPolicy(): Promise<ShadowPolicy>;
  configureShadowPolicy(args: { policy: ShadowPolicy; actor: Actor; reason: string; idempotencyKey: string }): Promise<ShadowPolicy>;
  configureSetup(args: { organization: { board: { id: string }; ceo: { id: string }; domainHeads: { domain: string; agentId: string }[] }; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  enablePack(args: { packId: string; version: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  createIntake(args: { projectId: string; title: string; description?: string; requestedPackId?: string; assigneeId?: string; source?: { channel: string; senderId?: string; messageId?: string }; attachments?: any[]; contextRefs?: any[]; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  routeIntake(args: { intakeId: string; outcome: 'accept' | 'reject' | 'forward-ceo' | 'assign' | 'cancel'; assigneeId?: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  /** Requires a human owner, bound CEO agent, domain head agent, or system actor. */
  escalateDecision(args: { subjectType: 'intake' | 'work-plan' | 'agent-goal' | 'cross-pack' | 'strategy'; subjectId: string; question: string; options: { id: string; label: string }[]; evidence?: any[]; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  adjudicate(args: { escalationId: string; outcome: string; evidence: any[]; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  createWorkPlan(args: { projectId: string; items: { id: string; packId: string; graphId: string; priority: number; dependsOn?: string[] }[]; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  updateWorkItem(args: { planId: string; itemId: string; status?: 'pending' | 'active' | 'completed' | 'blocked'; priority?: number; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  reconcileWorkPlan(args: { planId: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<{ planId: string; version: number; changes: { itemId: string; runId: string; oldStatus: string; status: string }[] }>;
  readReconciledWorkPlans(args: { planId?: string; actor: Actor; reason: string }): Promise<State>;
  getWorkPlanItemContext(args: { planId: string; itemId: string; actor: Actor; reason: string }): Promise<{ plan: any; item: any; run: any | null }>;
  setGoals(args: { scope: 'company' | 'agent'; subjectId: string; goals: StrategicGoal[]; expectedRevisionId?: string | null; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  getGoalContext(args?: { agentId?: string; projectId?: string }): Promise<any>;
  recordKnowledge(args: { projectId: string; kind: 'product' | 'decision'; title: string; body?: string; sourceRefs: any[]; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  recordRunLesson(args: { projectId: string; runId: string; nodeId: string; attemptNumber: number; candidate: { id: string; version: string }; title: string; observation: string; suggestedChange: string; actor: Actor; reason: string; idempotencyKey: string }): Promise<any>;
  queryKnowledge(args?: { projectId?: string; kind?: string; q?: string }): Promise<any[]>;
  appendFeedback(args: { projectId: string; subjectId?: string; body: string; sourceRefs?: any[]; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  takeOver(args: { runId: string; nodeId: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  resolveTakeover(args: { runId: string; takeoverId: string; outcome: 'resume' | 'stop'; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  recordEvidenceReceipt(args: { receipt: { id: string; providerId: string; companyId: string; projectId: string; kind: 'release' | 'metric'; issuedAt: string; expiresAt: string; subjectRefs: { id: string; version: string; digest?: string }[]; data: any }; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  recordHandoff(args: { projectId: string; sourceRunId: string; targetPackId: string; targetGraphId: string; contract: string; contractVersion: number; sourceEvent: { id: string; version: string; digest: string }; artifacts: { id: string; version: string; digest: string; kind?: string }[]; evidenceReceiptId?: string; actor: Actor; reason: string; idempotencyKey?: string; [key: string]: unknown }): Promise<any>;
  recordShadowContext(args: { parentRunId: string; parentTaskId: string; candidateRefs: ShadowCandidateRef[]; payloadDigest: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  prepareShadow(args: { parentRunId: string; parentTaskId: string; role: string; sessionId: string; parentExecutionId?: string; contextRef: { sourceRunId: string; sourceNodeId: string; snapshotId: string; payloadDigest: string }; scope: { allowedActions: string[]; maxTasks: 1; maxConcurrent: 1; maxCostUsd?: number; deadlineAt: string }; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  bindShadowExecution(args: { shadowId: string; executionId: string; finishedAt?: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  openShadow(args: { parentRunId: string; parentTaskId: string; role: string; executionId: string; sessionId: string; contextRef: { sourceRunId: string; sourceNodeId: string; snapshotId: string; payloadDigest: string }; scope: { allowedActions: string[]; maxTasks: 1; maxConcurrent: 1; maxCostUsd?: number; deadlineAt: string }; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  requestShadowStop(args: { shadowId: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  closeShadow(args: { shadowId: string; outcome: string; reviewResult?: ShadowReviewResult; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  reviewOutcome(args: { projectId: string; goalId: string; goalRevisionId?: string; sourceRunId?: string; observations?: { keyResultId: string; evidenceReceiptId?: string; window?: string }[]; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  adjustStrategy(args: { reviewId: string; changes: { subjectId: string; goals: StrategicGoal[] }[]; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  setNotificationPreferences(args: { subjectId: string; channels: string[]; events: string[]; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  queueOutcomeReviewReminders(args: { actor: Actor; reason: string; idempotencyKey?: string }): Promise<{ queued: number; skipped: number }>;
  queueRunNotifications(args: { actor: Actor; reason: string; idempotencyKey?: string }): Promise<{ queued: number }>;
  listNotifications(args?: { subjectId?: string }): Promise<any[]>;
  markNotification(args: { notificationId: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  acknowledgeDelivery(args: { notificationId: string; providerRef: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  getAudit(): Promise<any[]>; getIntake(): Promise<any[]>; getPlans(): Promise<any[]>; getShadows(): Promise<any[]>; getReviews(): Promise<any[]>; getHandoffs(): Promise<any[]>; getFeedback(): Promise<any[]>; getEscalations(): Promise<any[]>;
}
export class GraphEngine {
  constructor(options?: { store?: Store; now?: () => string; availableCapabilities?: Record<string, string>;
    mergeProducers?: readonly { packId: string; graphId: string; versions: readonly string[]; gateNodeId: string;
      section?: string; candidateKind: string; auditKind?: string; auditNodeId?: string }[];
    candidatePayload?: (run: any, ref: { id: string; version: string; kind: string; nodeId?: string }) => object | null });
  registerPack(pack: Pack): Promise<{ id: string; version: string }>;
  registerPacks(packs: Pack[]): Promise<{ id: string; version: string }[]>;
  /** Idempotent retries return the current run snapshot; older saved results replay unchanged. */
  startRun(args: { packId: string; packVersion: string; graphId: string; graphVersion?: string; input?: { parentRunId?: string; deliveryId?: string; handoffId?: string; projectId?: string; paperclipCompanyId?: string; [key: string]: unknown }; actor: Actor; mode?: string; deliveryLimits?: Partial<DeliveryLimits>; idempotencyKey?: string }): Promise<any>;
  getRun(runId: string): Promise<any | null>;
  isDispatchEligible(runId: string): Promise<boolean>;
  startChildWorkflow(args: { runId: string; nodeId: string; actor: Actor; expectedRunDigest?: string; idempotencyKey?: string }): Promise<any>;
  reconcileChildWorkflow(args: { runId: string; nodeId: string; actor: Actor; expectedRunDigest?: string; idempotencyKey?: string }): Promise<any>;
  getDeliveryStatus(runId: string): Promise<any | null>;
  reconcileDeliveryLimit(runId: string): Promise<any>;
  recordDeliveryEvent(args: { runId: string; actor: Actor; event: { kind: 'fix_reverify' | 'full_regression' | 'implementation_correction' | 'resource'; rootCauseId?: string; agentId?: string; receipt?: { id: string; version: string; candidateId: string }; resourceKind?: 'testDatabase' | 'sourceSnapshot'; resourceId?: string; action?: 'acquire' | 'release' }; idempotencyKey?: string }): Promise<{ allowed: boolean; count: number; limit?: string }>;
  recordSchedulingProgress(args: { runId: string; receipt: ({ kind: 'first-check'; ticketId: string } | { kind: 'promotion'; candidateId: string } | { kind: 'verified-repair'; scopeKey: string; round: number }) & { nodeId?: string } }): Promise<{ recorded: boolean }>;
  getReadyNodes(runId: string): Promise<Node[]>;
  getWorkItems(runId: string): Promise<{ nodeId: string | null; phase: 'work' | 'supervisor' | 'decision'; kind: 'automatic' | 'agent' | 'human' | 'blocked'; operation: string; role?: string | null; outcomes?: string[]; conflictId?: string; reason?: string; requiredEvidence?: string[]; candidateRefs?: EvidenceSubjectRef[]; selfReviewRef?: SelfReviewRef | null; reportKind?: string; acceptedSourceRefs?: { nodeId: string; kind: string; ref: { kind: string; id: string; version: string } | null; decisionId: string | null }[] }[]>;
  getBlockedNodes(runId: string): Promise<(Node & { status: 'blocked'; missingInputs: string[] })[]>;
  getAutomationMetrics(window: { projectId: string; from: string; to: string }): Promise<AutomationMetrics>;
  recordCIResult(args: { runId: string; repository: string; pullNumber: number; headSha: string; executionId: string; result: 'pass' | 'fail'; actor: Actor }): Promise<any>;
  recordRevert(args: { runId: string; mergeCommitSha: string; revertSha: string; actor: Actor }): Promise<any>;
  recordAutomationDowngrade(runId: string, decisionId: string): Promise<any>;
  recordContractMerge(runId: string, receipt: {
    repository: string; pullNumber: number; section: ContractPin['section']; mode?: 'manual' | 'assisted' | 'full-auto'; auditDigest?: string; decisionId: string; contractId: string; supersedes: string | null;
    manifestId: string; revisionId: string; manifestDigest: string; baseSha: string; headSha: string; mergeCommitSha: string; lockDigest?: string; folder?: string;
  }, expectedRevision?: number): Promise<any>;
  recordImplementationMerge(runId: string, receipt: {
    repository: string; pullNumber: number; decisionId: string; manifestId: string; revisionId: string;
    manifestDigest: string; baseSha: string; headSha: string; mergeCommitSha: string;
    mode?: 'manual' | 'assisted' | 'full-auto'; riskLevel?: 'low' | 'medium' | 'high' | null;
    rules?: string[]; neverAutoMerge?: string[]; evidenceComplete?: boolean; autoMerged?: boolean;
  }): Promise<any>;
  assertCurrentContractPins(runId: string, decisionId?: string): Promise<void>;
  freezeContract(args: ContractFreeze): Promise<any>;
  unfreezeContract(args: ContractFreeze): Promise<any>;
  updateContractPins(args: { runId: string; pins: ContractPin[]; actor: Actor; reason: string; expectedRunDigest: string; idempotencyKey: string }): Promise<any>;
  listDecisions(filter?: { runId?: string; feature?: string }): Promise<any[]>;
  getAudit(filter?: { runId?: string }): Promise<any[]>;
  recordDecision(args: { type: string; status: string; outcome?: string | null; reason: string; actor: Actor; question?: string | null; options?: any[]; evidence?: Evidence[]; artifacts?: any[]; knownRisks?: any[]; unresolved?: any[]; supersedes?: string | null; runId?: string | null; nodeId?: string | null; projectId?: string | null; taskId?: string | null; issueId?: string | null; affectedRefs?: any[]; idempotencyKey?: string }): Promise<any>;
  recordReportingDecision(args: { actor: Actor; companyId: string; issueId?: string | null; pack?: { id: string; version: string }; setup: { organization?: any; enabledPacks?: { packId: string; version: string }[] }; plan: { assignments: any[]; changes: any[]; conflicts: any[] }; planDecisionId?: string; reason?: string; idempotencyKey?: string }): Promise<{ record: any; resumed: boolean }>;
  transitionImprovement(args: { runId: string; actor: Actor; previousDecisionId: string; status: 'graduated' | 'reopened' | 'retired'; reason: string; evidence: Evidence[]; idempotencyKey?: string }): Promise<any>;
  recordWorkDecision(args: { runId: string; nodeId: string; actor: Actor; expectedDispatch?: DispatchAttempt; category: 'product' | 'engineering' | 'process'; question: string; options: { id: string; label: string }[]; outcome: string; reason: string; evidence: SourcedEvidence[]; ruleRef?: string; productDecisionRefs?: string[]; behaviorImpact?: 'none' | 'changes' | 'unknown'; changeScope?: string; idempotencyKey?: string }): Promise<any>;
  submitNode(args: { runId: string; nodeId: string; actor: Actor; expectedDispatch?: DispatchAttempt; output?: unknown; artifacts?: any[]; evidence?: Evidence[]; decisionIds?: string[]; productDecisionRefs?: string[]; approvedChangeDecisionId?: string; changeScope?: string; idempotencyKey?: string }): Promise<any>;
  recordSelfReview(args: { runId: string; nodeId: string; actor: Actor; expectedDispatch?: DispatchAttempt; findings?: any[]; fixes?: any[]; artifactVersion: string; revisedArtifact?: any; evidence?: Evidence[]; idempotencyKey?: string }): Promise<any>;
  reviewWork(args: { runId: string; nodeId: string; actor: Actor; expectedDispatch?: DispatchAttempt; outcome: 'accept' | 'rework'; reason: string; evidence?: Evidence[]; knownRisks?: any[]; idempotencyKey?: string }): Promise<any>;
  decideNode(args: { runId: string; nodeId: string; actor: Actor; expectedDispatch?: DispatchAttempt; outcome: string; reason: string; evidence?: Evidence[]; artifacts?: any[]; options?: any[]; idempotencyKey?: string; grooming?: Record<string, unknown> }): Promise<any>;
  escalateNode(args: { runId: string; nodeId: string; actor: Actor; expectedDispatch?: DispatchAttempt; reason: string; evidence?: Evidence[]; options?: any[]; idempotencyKey?: string }): Promise<any>;
  resolveHumanGate(args: { runId: string; nodeId: string; expectedDecisionId: string; expectedRunDigest: string; actor: Actor; outcome: string; reason: string; evidence?: Evidence[]; artifacts?: any[]; options?: any[]; idempotencyKey?: string; grooming?: Record<string, unknown> }): Promise<any>;
  /** Requires a human owner or system actor. */
  pauseRun(args: { runId: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  /** Requires a human owner or system actor. */
  resumeRun(args: { runId: string; actor: Actor; reason: string; idempotencyKey?: string }): Promise<any>;
  recordConflictPosition(args: { runId: string; nodeId: string; actor: Actor; expectedDispatch?: DispatchAttempt; side: 'cpo' | 'cto-caio'; stance: 'go' | 'modify' | 'block'; reason: string; dimensions: Partial<Record<'scope' | 'timeline' | 'resources' | 'risk' | 'successCriteria', string>>; nonNegotiables?: string[]; evidence: SourcedEvidence[]; idempotencyKey?: string }): Promise<any>;
  openConflict(args: { runId: string; nodeId?: string; actor: Actor; expectedDispatch?: DispatchAttempt; positions?: { cpo: unknown; cto: unknown }; positionDecisionIds?: { cpo: string; cto: string }; negotiation?: { dimension: 'priority' | 'scope' | 'risk' | 'resource' | 'fundamental'; issue: string; proposal: string; cpoResponse: string; ctoResponse: string; evidence: SourcedEvidence[] }[]; options?: { id: string; label: string; disposition?: 'continue' | 'rework' | 'stop'; targetNodeId?: string }[]; unresolved: any[]; reason: string; idempotencyKey?: string }): Promise<any>;
  resolveConflict(args: { runId: string; conflictId: string; actor: Actor; outcome: string; reason: string; evidence?: Evidence[]; expectedRunDigest: string; idempotencyKey?: string }): Promise<any>;
  resolveReworkLimit(args: { runId: string; expectedDecisionId: string; expectedRunDigest: string; actor: Actor; outcome: 'continue' | 'stop'; reason: string; idempotencyKey?: string }): Promise<any>;
  /** Requires a human owner or system actor; completed runs cannot be invalidated. */
  invalidateEvidence(args: { runId: string; nodeId: string; actor: Actor; reason: string; affectedNodeIds?: string[]; idempotencyKey?: string }): Promise<any>;
  retryNode(args: { runId: string; nodeId: string; actor: Actor; reason: string; expectedRunDigest?: string; expectedLinkedRunDigests?: Record<string, string>; infrastructureDecisionId?: string; idempotencyKey?: string }): Promise<{ run: any; decision: any; nextAttempt: number | null }>;
  recordProductDecision(args: { feature: string; actor: Actor; expectedDispatch?: DispatchAttempt; status?: string; outcome: string; reason: string; evidence?: Evidence[]; supersedes?: string | null; proposalId?: string | null; changeScope?: string[]; runId?: string | null; nodeId?: string | null; idempotencyKey?: string }): Promise<any>;
  getProductMemory(feature: string): Promise<any>;
  assertProductChangeAllowed(args: { feature: string; referencedDecisionIds?: string[]; approvedDecisionId?: string; changesBehavior?: boolean; changeScope?: string }): Promise<any>;
}
export type WorkflowHandle = { runId: string; status: 'running' | 'waiting_for_human' | 'blocked' | 'paused' | 'rework_required' | 'failed' | 'stopped' | 'completed'; workflow: WorkflowReference; output?: Record<string, unknown> };
export type WorkflowRuntimeResult = { run: any; handle: WorkflowHandle; bindingError?: string; readbackError?: string; dispatchError?: string };
export function createWorkflowRuntime(options: { engine: GraphEngine; dispatch?: (run: any) => void | Promise<void> }): {
  start(args: Parameters<GraphEngine['startRun']>[0]): Promise<WorkflowRuntimeResult>;
  inspect(runId: string): Promise<WorkflowRuntimeResult>;
  reconcile(runId: string, actor: Actor): Promise<WorkflowRuntimeResult>;
};

export interface TemporaryAgentPolicy { version: 1; enabled: boolean; maxConcurrentChildren: number; maxDepth: 1; maxDurationSeconds: number; allowSharedWorkspaceWrites: boolean; allowedPurposes: Array<'review'|'research'|'analyze'|'implement'>; maxCostUsd?: number }
export interface TemporaryAgentRequest { id: string; kind: 'sub-agent'|'shadow-agent'; purpose: 'review'|'research'|'analyze'|'implement'; parent: { agentId: string; executionId: string; taskId?: string; runId?: string }; context: { mode: 'fresh'|'fork'; parentSessionRef?: string }; brief: { objective: string; scope: string; outputFormat: string; boundaries: string[]; inputRefs: Array<{kind:string;id?:string;artifactId?:string;url?:string}>; acceptanceCriteria: string[]; allowedActions: string[]; deadlineAt: string }; limits?: { maxTasks: 1; maxConcurrent: 1; maxCostUsd?: number }; workspace?: { mode: 'shared'|'isolated'; writeAccess: 'none'|'exclusive'; writerLeaseRef?: string }; depth?: 1 }
export const TEMPORARY_AGENT_DEFAULT_POLICY: Readonly<TemporaryAgentPolicy>;
export function normalizeTemporaryAgentPolicy(policy?: Partial<TemporaryAgentPolicy>): TemporaryAgentPolicy;
export function validateTemporaryAgentRequest(request: TemporaryAgentRequest, options?: { policy?: TemporaryAgentPolicy; parentAuthority?: any; now?: string; activeChildren?: any[] }): TemporaryAgentRequest;
export function validateTemporaryAgentContextReceipt(receipt: any, request: TemporaryAgentRequest): any;
export function validateTemporaryAgentResult(result: any, request: TemporaryAgentRequest): any;

export type MetricRate = { count: number; total: number; rate: number | null };
export type AutomationMetrics = {
  projectId: string; from: string; to: string;
  gateWaitTime: { count: number; averageMilliseconds: number | null };
  reworkRate: MetricRate & { byNode: (MetricRate & { graphId: string; nodeId: string; reworks: number; completions: number })[] };
  firstCIPassRate: MetricRate;
  autoMergeRevertRate: MetricRate;
};
