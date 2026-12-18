// Integration harness for codebase grooming on Graph: the real GraphEngine, the adjacent
// Stacks ADLC Pack and its trusted Host API adapter, the Graph grooming host and the real
// ledger store over an in-memory SQL double. External services (GitHub, evidence
// providers) are isolated doubles; nothing here reaches a network or a real repository.
import { createHash, createHmac } from 'node:crypto';
import { GraphEngine, MemoryStore, runValidationDigest } from '../../src/core/index.mjs';
import { canonical } from '../../src/core/canonical.mjs';
import { createPackHostAdapterRegistry } from '../../src/plugin/pack-host-support.mjs';
import { packDigest } from '../../src/plugin/pack-snapshot.mjs';
import { createGroomingHost, graphExperimentalActivation, GROOMING_CAPABILITY_VERSION } from '../../src/plugin/grooming-host.mjs';
import { createAdlcHostApi } from '../../../PolyForge-Stacks/shared/adlc/runtime/host-api.mjs';
import { pack } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import { groomingDigest, protectedInputDigest, validateGroomingRequest, groomingCapabilityMatrix } from '../../../PolyForge-Stacks/shared/adlc/runtime/grooming.mjs';

export const BASE = 'a'.repeat(40);
export const MAIN = 'c'.repeat(40);
export const HEAD = 'd'.repeat(40);
export const companyId = 'company-1';
export const projectId = 'project-shop';
export const repository = 'org/shop';
export const providerSecret = 'grooming-provider-secret-0123456789';

export const people = {
  le: { id: 'agent-le', kind: 'agent', roles: ['lead-engineer'], executionId: 'exec-le' },
  pe: { id: 'agent-pe', kind: 'agent', roles: ['principal-engineer'], executionId: 'exec-pe' },
  pe2: { id: 'agent-pe2', kind: 'agent', roles: ['principal-engineer'], executionId: 'exec-pe2' },
  hpe: { id: 'user-hpe', kind: 'human', roles: ['principal-engineer'], executionId: null },
  owner: { id: 'user-owner', kind: 'human', roles: ['human-owner'], executionId: null },
  owner2: { id: 'user-owner2', kind: 'human', roles: ['human-owner'], executionId: null },
  cto: { id: 'agent-cto', kind: 'agent', roles: ['cto-caio'], executionId: 'exec-cto' },
  po: { id: 'agent-po', kind: 'agent', roles: ['product-owner'], executionId: 'exec-po' },
  member: { id: 'user-member', kind: 'human', roles: [], executionId: null },
};

/**
 * In-memory SQL double for the grooming tables of migration 042. It implements exactly the
 * statements the ledger and reminder stores issue, including the compare-and-set update.
 */
export function groomingSqlDouble(namespace = 'plugin_grooming_test') {
  const ledgers = new Map(), reminders = new Map();
  const key = (...parts) => JSON.stringify(parts);
  const statements = [];
  const db = {
    namespace, statements, ledgers, branchSyncRows: null,
    async query(sql, params = []) {
      statements.push(sql);
      if (/FROM \S+adlc_branch_syncs/.test(sql) && db.branchSyncRows) {
        if (sql.endsWith('LIMIT 0')) return [];
        const [company, repositoryId, number, head] = params;
        return db.branchSyncRows.filter(row => row.company_id === company && row.repository_id === repositoryId &&
          row.pull_number === number && row.result_head_sha === head && ['synced', 'completed'].includes(row.state) && row.mapping)
          .sort((a, b) => b.generation - a.generation).slice(0, 1);
      }
      if (/SELECT revision, events, events_digest FROM \S+grooming_ledgers/.test(sql)) {
        const row = ledgers.get(key(...params));
        return row ? [{ revision: String(row.revision), events: row.events, events_digest: row.events_digest }] : [];
      }
      if (/SELECT project_id, repository FROM \S+grooming_ledgers/.test(sql)) {
        return [...ledgers.values()].filter(r => r.company_id === params[0])
          .sort((a, b) => (a.project_id + a.repository).localeCompare(b.project_id + b.repository))
          .map(r => ({ project_id: r.project_id, repository: r.repository }));
      }
      if (/SELECT DISTINCT company_id FROM \S+grooming_ledgers/.test(sql)) return [...new Set([...ledgers.values()].map(r => r.company_id))].map(company_id => ({ company_id }));
      if (/SELECT project_id, repository, events, events_digest FROM \S+grooming_ledgers/.test(sql)) {
        return [...ledgers.values()].filter(r => r.company_id === params[0]).map(r => ({ ...r }));
      }
      if (/FROM \S+grooming_reminders/.test(sql)) {
        return [...reminders.values()].filter(r => r.company_id === params[0] && r.project_id === params[1] && r.repository === params[2])
          .map(r => ({ due_key: r.due_key, kind: r.kind, state: r.state, issue_id: r.issue_id, updated_at: r.updated_at }));
      }
      throw new Error('Unexpected query in grooming SQL double: ' + sql);
    },
    async execute(sql, params = []) {
      statements.push(sql);
      if (/INSERT INTO \S+grooming_ledgers/.test(sql)) {
        const [company_id, project_id, repo, revision, events, events_digest] = params;
        const k = key(company_id, project_id, repo);
        if (ledgers.has(k)) return { rowCount: 0 };
        ledgers.set(k, { company_id, project_id, repository: repo, revision, events: JSON.parse(events), events_digest });
        return { rowCount: 1 };
      }
      if (/UPDATE \S+grooming_ledgers/.test(sql)) {
        const [company_id, project_id, repo, revision, events, events_digest, expected] = params;
        const row = ledgers.get(key(company_id, project_id, repo));
        if (!row || Number(row.revision) !== Number(expected)) return { rowCount: 0 };
        Object.assign(row, { revision, events: JSON.parse(events), events_digest });
        return { rowCount: 1 };
      }
      if (/INSERT INTO \S+grooming_reminders/.test(sql)) {
        const [company_id, project_id, repo, due_key, kind] = params;
        const k = key(company_id, project_id, repo, due_key);
        const row = reminders.get(k);
        if (!row) { reminders.set(k, { company_id, project_id, repository: repo, due_key, kind, state: 'claimed', issue_id: null, updated_at: Date.now() }); return { rowCount: 1 }; }
        if (row.state === 'unroutable' && row.updated_at < Date.now() - 3_600_000) { row.state = 'claimed'; row.updated_at = Date.now(); return { rowCount: 1 }; }
        return { rowCount: 0 };
      }
      if (/UPDATE \S+grooming_reminders/.test(sql)) {
        const [company_id, project_id, repo, due_key, state, issue_id] = params;
        const row = reminders.get(key(company_id, project_id, repo, due_key));
        if (row) Object.assign(row, { state, issue_id, updated_at: Date.now() });
        return { rowCount: row ? 1 : 0 };
      }
      throw new Error('Unexpected statement in grooming SQL double: ' + sql);
    },
  };
  return db;
}

/**
 * Isolated external evidence provider. It signs one observation per request with the
 * configured secret, binding the request nonce, so the host can authenticate fresh facts.
 */
export function evidenceProviderDouble({ secret = providerSecret, providerId = 'flags-and-prs' } = {}) {
  const calls = [];
  const provider = {
    calls, providerId,
    facts: () => ({ externalEvidence: { observedAt: provider.now(), complete: true, source: providerId,
      openPullRequests: [], newCallers: [], flagChanged: false, protectionRestored: false },
      // main moved since the baseline: the provider repeats the decisive checks on the new head.
      comparisons: [{ id: 'callers-of-upload', result: 'unchanged' }, { id: 'replay', result: 'pass' }], equivalenceProven: true,
      ...provider.extraFacts }),
    extraFacts: {},
    now: () => new Date().toISOString(),
    tamper: null, unavailable: false, wrongRun: false, issuedAt: null, group: undefined,
    syncs: request => request.syncs.map(step => ({ ...step, discoveryComplete: true,
      protectedBefore: [], protectedAfter: [], changes: [{ status: 'modified', path: 'docs/guide.md' }] })),
    async handle(url, init) {
      const request = JSON.parse(init.body);
      calls.push({ url, request });
      if (provider.unavailable) return new Response('unavailable', { status: 503 });
      // Observe first, then sign: the receipt is never older than the facts it carries.
      const facts = provider.facts(request);
      const issuedAt = provider.issuedAt ?? provider.now();
      const subjectHead = request.purpose === 'protected-inputs' ? request.pr.headSha : request.currentSha;
      const receipt = { id: 'obs-' + calls.length, providerId, kind: 'grooming-observation', companyId: request.companyId,
        projectId: request.projectId, issuedAt, expiresAt: new Date(Date.parse(issuedAt) + 600_000).toISOString(),
        subjectRefs: [{ id: 'grooming-observation:' + request.runId, version: subjectHead }],
        data: { nonce: request.nonce, repository: request.repository, runId: provider.wrongRun ? 'other-run' : request.runId,
          purpose: request.purpose, ...(request.pr && { pr: request.pr }),
          ...(request.purpose === 'protected-inputs' ? { grant: request.grant, syncs: provider.syncs(request) }
            : { batchId: request.batchId, currentSha: request.currentSha, facts, ...(provider.group && { group: provider.group }) }) } };
      const signed = canonical(receipt);
      const signature = 'sha256:' + createHmac('sha256', provider.tamper ?? secret).update(signed).digest('hex');
      return Response.json({ receipt, signature });
    },
  };
  return provider;
}

// ---- Operator activation ----------------------------------------------------------------------
// Grooming is off until an operator saves an experimental activation document in the company's plugin
// configuration. Tests do the same: they build the document with the host's own builder, which pins the real
// Graph release and ADLC pack, and put it in the configuration double. No test flag, environment name or
// matrix edit enables anything.

/** The activation document never replaces host support or the separate maintenance opt-ins. */
export const activatableCapabilities = Object.keys(groomingCapabilityMatrix);
export const acknowledgedBy = 'grooming-test-fixture';

/**
 * The activation document for this company, built as an operator would obtain it.
 *   capabilities  names to turn on (default: all)
 */
export function activationDocument({ capabilities = activatableCapabilities, company = companyId, ...overrides } = {}) {
  return graphExperimentalActivation({ companyId: company, acknowledgedBy,
    capabilities: Object.fromEntries(capabilities.map(name => [name, GROOMING_CAPABILITY_VERSION])), ...overrides });
}
// `activation`: undefined or true = all capabilities, a list = those, false = none, an object = that document.
const activationFrom = activation => activation === false || activation === null ? undefined
  : Array.isArray(activation) ? activationDocument({ capabilities: activation })
    : activation && typeof activation === 'object' ? activation : activationDocument();

/** A Paperclip host double: projects, configuration, issues, secrets and outbound HTTP. */
export function hostDouble({ db = groomingSqlDouble(), provider = evidenceProviderDouble(), config = {}, mainHead = MAIN, activation } = {}) {
  const comments = [];
  const state = { activation: activationFrom(activation) };
  const host = {
    db, comments,
    projects: { get: async (id, company) => (company === companyId && [projectId, 'project-other'].includes(id)) ? { id } : null },
    config: { get: async company => {
      if (state.unreadable) throw new Error('configuration store unavailable');
      return company === companyId ? {
        adlcProjects: { [projectId]: { repository }, 'project-other': { repository: 'org/other' } }, ...config,
        codebaseGrooming: { ...config.codebaseGrooming, ...(state.activation && { activation: state.activation }) } } : {};
    } },
    /** Save, replace or (with undefined) remove the operator's activation document, as editing the plugin configuration does. */
    setActivation(next) { state.activation = activationFrom(next); },
    removeActivation() { state.activation = undefined; },
    breakConfig(broken = true) { state.unreadable = broken; },
    issues: { createComment: async (issueId, body, company) => { comments.push({ issueId, body, company }); return { id: 'comment-' + comments.length }; } },
    secrets: { resolve: async ref => ref?.secretId === 'secret-grooming' ? providerSecret : null },
    http: { fetch: async (url, init) => {
      if (url === 'https://evidence.example.test/grooming') return provider.handle(url, init);
      throw new Error('Unexpected outbound request ' + url);
    } },
    logger: { warn: (...args) => { if (process.env.GROOMING_DEBUG) console.log('WARN', JSON.stringify(args)); }, info: () => {} },
    mainHead,
  };
  return host;
}

export const providerConfig = (overrides = {}) => ({ id: 'flags-and-prs', companyId, kinds: ['grooming-observation'],
  endpoint: 'https://evidence.example.test/grooming', projectIds: [projectId], maxAgeSeconds: 900,
  secretRef: { type: 'secret_ref', secretId: 'secret-grooming' }, ...overrides });

/**
 * Real GraphEngine with the adjacent Stacks ADLC Pack, wrapped by the host adapter registry
 * that routes every ADLC mutation through createAdlcHostApi with the Graph grooming services.
 */
export async function groomingHarness({ providers = [providerConfig()], provider = evidenceProviderDouble(), config = {},
  mainHead = MAIN, db, host: suppliedHost, adlcServices = () => ({}), activation, hostVersion } = {}) {
  const host = suppliedHost ?? hostDouble({ db, provider, config, mainHead, activation });
  const store = new MemoryStore();
  let capabilities = { 'codebase-grooming': '0.1.0', 'shadow-review-execution': '1.0.0', 'verification-report-lineage': '1.0.0' };
  const raw = new GraphEngine({ store, availableCapabilities: capabilities });
  await raw.registerPack(pack);
  const bindings = new Map();
  let groomingHost;
  let currentProviders = providers;
  const registry = createPackHostAdapterRegistry({ trustedAdapters: [{
    packId: pack.id, packVersion: pack.version, packDigest: packDigest(pack),
    adapterId: 'adlc-host-api', adapterVersion: '1', createHostApi: createAdlcHostApi,
  }], runtimeStore: { get: async (_c, id) => bindings.get(id), record: async (_c, id, row) => bindings.set(id, row) },
  runValidationDigest, adapterBundleDigest: 'grooming-test-adapter', systemActorId: 'graph-system',
  // Ordinary ADLC services (pull inspection, project configuration) come from isolated doubles.
  hostServices: { forRun: scope => ({ ...adlcServices(scope), ...groomingHost.servicesFor(scope) }) },
  beforeDecision: async ({ companyId: company, run, nodeId, outcome, actor }) => {
    if (run.packId !== 'adlc' || nodeId !== 'g5' || outcome !== 'accept') return;
    await groomingHost.assertMergeAllowed({ companyId: company, run, state: await store.read(), stage: 'g5', actor });
  } });
  const engine = registry.withEngine(raw, companyId, [pack]);
  const engineFor = async company => {
    if (company !== companyId) throw new Error('Unknown company');
    return { engine, store, pack };
  };
  const starts = [];
  const control = { failStart: null };
  groomingHost = createGroomingHost({ host, engineFor, getStore: async () => store, ...(hostVersion && { hostVersion }),
    hostApiFor: async ({ engine: e, actor }) => registry.hostApiFor({ companyId, engine: e, actor, pack }),
    evidenceProviders: async company => company === companyId ? currentProviders : [],
    readMainHead: async () => host.mainHead,
    inspectMaintenancePull: ({ run, pr }) => adlcServices({ companyId, run }).inspectImplementationPull({ run, ...pr }),
    startRun: async ({ issueId, hostActor, offerToken, idempotencyKey, mode, input }) => {
      starts.push({ issueId, hostActor, idempotencyKey });
      if (control.failStart) { const message = control.failStart; control.failStart = null; throw new Error(message); }
      const full = { ...input, paperclipCompanyId: companyId, paperclipIssueId: issueId, projectId };
      await groomingHost.assertStart({ companyId, issueProjectId: projectId, graphId: 'codebase-grooming', input: full, offerToken });
      return { run: await engine.startRun({ packId: pack.id, packVersion: pack.version, graphId: 'codebase-grooming',
        actor: hostActor, mode, input: full, idempotencyKey }), dispatch: [] };
    } });
  return {
    host, store, raw, engine, pack, provider, starts, control,
    get groomingHost() { return groomingHost; },
    setProviders(next) { currentProviders = next; },
    setCapability(name, version) { capabilities = { ...capabilities, [name]: version }; raw.availableCapabilities = capabilities; },
    services: (actor = null, run = null) => groomingHost.servicesFor({ companyId, actor, run }),
    /** The trusted ADLC Host API the engine routes through, for operations the engine does not expose, such as validateRun. */
    hostApi: (actor = null) => registry.hostApiFor({ companyId, engine, actor, pack }),
  };
}

// ---- Artifact fixtures (shapes from the Stacks grooming fixture) ----------------------------

export const defaults = () => ({ deadCodeGraceDays: 30, lintOccurrenceThreshold: 3, newSymbolReviewDays: 30, findingApprovalMaxAgeDays: 30,
  remediationApprovalMaxAgeDays: 14, externalEvidenceMaxAgeHours: 24, syncGrantMaxAgeHours: 24, lintExemptionNoticeDays: 7 });

export function groomingRequest(overrides = {}) {
  return { kind: 'grooming-request', version: 1, projectId, repository, baselineSha: BASE,
    auditIntent: 'audit-and-remediate', requestedBy: 'lead-engineer', ...overrides };
}

const files = [{ path: 'package.json', digest: groomingDigest('package') }, { path: 'docs/temporary-agent-snapshot.md', digest: groomingDigest('snapshot') }];

export function auditScope(request) {
  const normalized = validateGroomingRequest(request);
  return { projectId: request.projectId, repository: request.repository, baselineSha: request.baselineSha, scope: normalized.scope,
    platforms: ['node'], buildVariants: ['default'], entryPoints: ['bin/cli.mjs'], manifests: ['package.json'], lockfiles: ['package-lock.json'],
    consumerBoundaries: [], exclusions: [], contractVersions: { style: '1' },
    plannedChecks: [{ id: 'chk-defects', category: 'defect' }], missingInputs: [],
    protectedInputs: { coverage: 'complete', discoveryRules: ['package.json files'], files, digest: protectedInputDigest(files) },
    settings: normalized.settings };
}

export function finding(id) {
  return { id, category: 'defect', claim: 'Upload ' + id + ' returns before persistence', symbols: ['upload.' + id],
    proof: { primary: { ref: 'trace:' + id, fact: 'The writer has no completion signal', kind: 'trace' },
      corroboration: { ref: 'replay:' + id, fact: 'A slow upload returns success before persistence', kind: 'replay' },
      disproof: { method: 'fast control', result: 'passes, so timing is decisive' },
      reproduction: { revision: BASE, tool: 'node', toolVersion: '24', configuration: 'default', steps: ['run replay'], expected: 'persisted', observed: 'missing' },
      evidenceRefs: ['log:' + id] } };
}

export const remedy = () => ({ rootCause: 'Fixed delay', change: 'Await the writer', compatibility: 'Response unchanged',
  alternatives: [{ kind: 'defer', cost: 'Silent data loss persists' }], acceptanceChecks: ['replay passes'], stopConditions: ['response changes'],
  rollback: { viable: true, rehearsed: true, owner: 'le', trigger: 'error rate', steps: ['revert'], recoveryTime: '5m', verification: 'replay' } });

export function report(findings, risk = 'low') {
  return { reportId: 'report-1', baselineSha: BASE, coverage: { status: 'complete', gaps: [], totals: { js: { defect: findings.length } } },
    findings: findings.map(f => ({ ...f, priority: 'P1', priorityRationale: 'Silent loss', leRisk: risk, remedy: remedy() })),
    batches: findings.map(f => ({ id: 'B-' + f.id, kind: 'remedy', members: [f.id] })),
    watchlist: [], unresolved: [], exclusions: [], nextActions: [], incidentReferrals: [] };
}

export const digest = groomingDigest;
export const hash = value => 'sha256:' + createHash('sha256').update(canonical(value)).digest('hex');
