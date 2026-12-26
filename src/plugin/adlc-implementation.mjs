import { checkHostedDelegation } from './sync-authorization.mjs';
import { verifyScheduledCandidate } from './scheduled-candidate.mjs';
import { nodeAttemptNumber } from '../core/node-attempt.mjs';
import { verificationPolicy } from '../host/verification-policy.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { implementationCheckSummary, assertImplementationChecks, mergeImplementation } from '../host/implementation-merge.mjs';
import { createImplementationGitHubAdapter } from '../host/implementation-github.mjs';
import { errorSummary, normalizedPins, resolveCurrentMergeAdmission } from './adlc-merge-discovery.mjs';
import { createInstallationTokenProvider, githubInspectionPermissions, githubMergePermissions, githubCouncilPermissions, githubSyncPermissions } from './github-installation-token.mjs';
import { branchSyncEnabled, refreshDuringVerification, requestBranchSync, runBranchSyncs, startSuccessorRun } from './branch-sync.mjs';
import { createBranchSyncStore } from './branch-sync-store.mjs';
import { validGitHubId } from './github-app-config.mjs';
import { createHostGitHubTransport, readGitHubBlob } from './github-http-transport.mjs';
import { PaperclipStore, table } from './store.mjs';
import { modelSeatRules, defectCaseReview } from './trusted-pack-adapters.mjs';

function checkCaseReport(check) {
  try { return JSON.parse(check.output?.summary); }
  catch { return null; }
}

export function pullPins(body) {
  const blocks = [...body.matchAll(/^\x60{3}polyforge-contract-pins\r?\n([\s\S]*?)^\x60{3}[ \t]*\r?$/gm)];
  if (blocks.length !== 1) throw new Error('Expected one polyforge-contract-pins block in PR body');
  const pins = JSON.parse(blocks[0][1]);
  if (!normalizedPins(pins)) throw new Error('Invalid PR contract pins');
  return pins;
}

// Standalone maintenance has no contract pins. A PR body may omit the block or carry an empty one; any pin is a mismatch.
export function standalonePullPins(body) {
  const blocks = [...body.matchAll(/^\x60{3}polyforge-contract-pins\r?\n([\s\S]*?)^\x60{3}[ \t]*\r?$/gm)];
  if (blocks.length > 1) throw new Error('Expected at most one polyforge-contract-pins block in PR body');
  if (!blocks.length) return [];
  const pins = JSON.parse(blocks[0][1]);
  if (!Array.isArray(pins) || pins.length) throw new Error('Standalone maintenance PR must not carry contract pins');
  return [];
}

class MergeOwnershipConflict extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

export function implementationJournal(db, companyId, repositoryId, pullNumber) {
  const name = table(db.namespace, 'adlc_implementation_receipts');
  const key = [repositoryId, pullNumber, companyId];
  let previous = null;
  async function readOwned() {
    const rows = await db.query(`SELECT owner_company_id IS NULL AS unresolved, owner_company_id=$3 AS owned,
      CASE WHEN owner_company_id=$3 THEN receipt END AS receipt FROM ${name} WHERE repository_id=$1 AND pull_number=$2`, key);
    if (rows.length && !rows[0].owned) {
      throw new MergeOwnershipConflict(rows[0].unresolved ? 'unattributed-legacy-receipt' : 'pr-owned-by-another-company');
    }
    const receipt = rows[0]?.receipt ?? null;
    return typeof receipt === 'string' ? JSON.parse(receipt) : receipt;
  }
  return {
    async get() {
      previous = await readOwned();
      return previous;
    },
    async set(_, value) {
      const result = previous === null
        ? await db.execute('INSERT INTO ' + name + ' (repository_id,pull_number,owner_company_id,receipt) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING', [...key, JSON.stringify(value)])
        : await db.execute('UPDATE ' + name + ' SET receipt=$4::jsonb WHERE repository_id=$1 AND pull_number=$2 AND owner_company_id=$3 AND receipt=$5::jsonb',
          [...key, JSON.stringify(value), JSON.stringify(previous)]);
      if (result.rowCount !== 1) {
        await readOwned();
        throw new Error('Concurrent merge receipt update');
      }
      previous = value;
    },
    async delete() {
      const result = await db.execute('DELETE FROM ' + name + ' WHERE repository_id=$1 AND pull_number=$2 AND owner_company_id=$3 AND receipt=$4::jsonb',
        [...key, JSON.stringify(previous)]);
      if (result.rowCount !== 1) throw new Error('Concurrent merge receipt update');
      previous = null;
    },
  };
}

/**
 * Read the current main commit of a configured project repository through the GitHub App
 * with inspection permissions only. Returns null when the project has no App access; the
 * caller then treats the head as unobserved instead of trusting a supplied value.
 */
export async function readProjectMainHead(host, companyId, projectId, repository) {
  const config = await host.config.get(companyId);
  const project = config?.adlcProjects?.[projectId];
  if (!project || !validGitHubId(project.githubRepositoryId) || !/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') ||
      project.repository?.toLowerCase() !== repository.toLowerCase() || project.githubAccess === 'paperclip' || !config?.githubApp) return null;
  const transport = createHostGitHubTransport(host);
  const tokens = createInstallationTokenProvider({ host, companyId, app: config.githubApp, allowedPermissions: githubInspectionPermissions });
  const prefix = 'https://api.github.com/repos/' + repository + '/';
  const github = createImplementationGitHubAdapter({
    getInstallationToken: () => tokens.getToken({ repositoryId: project.githubRepositoryId }),
    fetch: (url, options) => {
      if (!url.startsWith(prefix)) throw new Error('Unexpected repository');
      return transport('https://api.github.com/repositories/' + project.githubRepositoryId + '/' + url.slice(prefix.length), options);
    },
    installedValidator: {}, receipts: null, readBlobResponse: readGitHubBlob,
  });
  const head = await github.getRef({ repository, ref: 'refs/heads/main' });
  return /^[a-f0-9]{40}$/.test(head ?? '') ? head : null;
}

// `access` is 'read', 'merge' or 'sync'. The booleans of earlier callers still mean read and merge.
async function connection(host, companyId, run, repository, pullNumber, access = 'read') {
  const mode = access === true ? 'merge' : access === false ? 'read' : access;
  const write = mode !== 'read';
  const standalone = run.input?.standalone_maintenance_admission !== undefined;
  const config = await host.config.get(companyId);
  const project = { ...config?.adlcProjects?.[run.input.projectId], id: run.input.projectId };
  if (!validGitHubId(project.githubRepositoryId) || !Number.isSafeInteger(pullNumber) || pullNumber < 1 ||
      !/^[\w.-]+\/[\w.-]+$/.test(repository) || project.repository?.toLowerCase() !== repository.toLowerCase() ||
      run.input.paperclipCompanyId !== companyId || (write && project.implementationMergeEnabled !== true) ||
      (mode === 'sync' && !branchSyncEnabled(project))) {
    throw new Error('Project repository or merge permission is unavailable');
  }
  if (project.githubAccess === 'paperclip' || !config?.githubApp) throw new Error('Paperclip does not expose project GitHub API operations to this plugin invocation');
  const transport = createHostGitHubTransport(host);
  const tokens = createInstallationTokenProvider({ host, companyId, app: config.githubApp,
    allowedPermissions: mode === 'sync' ? githubSyncPermissions : write ? githubMergePermissions : githubInspectionPermissions });
  const prefix = 'https://api.github.com/repos/' + repository + '/';
  const github = createImplementationGitHubAdapter({
    getInstallationToken: () => tokens.getToken({ repositoryId: project.githubRepositoryId }),
    fetch: (url, options) => {
      if (!url.startsWith(prefix)) throw new Error('Unexpected repository');
      return transport('https://api.github.com/repositories/' + project.githubRepositoryId + '/' + url.slice(prefix.length), options);
    },
    installedValidator: { judgeVerificationManifest: modelSeatRules.judgeVerificationManifest,
      async readVerificationCriteria({ receipt, productReceipt }, { readFile }) {
        const folder = receipt.folder ?? productReceipt?.folder;
        if (!folder) throw new Error('Missing contract folder');
        return JSON.parse(await readFile(folder + '/product/criteria.json'));
      } },
    receipts: implementationJournal(host.db, companyId, project.githubRepositoryId, pullNumber), readBlobResponse: readGitHubBlob,
  });
  async function snapshot() {
    const baseSha = await github.getRef({ repository, ref: 'refs/heads/main' });
    return github.getPullSnapshot({ repository, pullNumber, baseSha });
  }
  async function completedCheck(head, name) {
    if (!validGitHubId(project.evidenceAppId) || !name) throw new Error('A trusted CI evidence App and check name are required');
    const matches = (await github.checkRuns(repository, head)).filter(check =>
      check.app?.id === project.evidenceAppId && check.name === name);
    if (matches.length !== 1 || matches[0].status !== 'completed') {
      throw new Error('Missing expected trusted CI result');
    }
    return matches[0];
  }
  async function trustedCheck(head, name, conclusion) {
    const check = await completedCheck(head, name);
    if (check.conclusion !== conclusion) throw new Error('Missing expected trusted CI result');
    return check;
  }
  github.assertRegressionCheck = async ({ headSha, name }) => {
    if (!name || name !== project.regressionCheck) throw new Error('Full regression check must match project configuration');
    await trustedCheck(headSha, name, 'success');
  };
  github.assertCompatibilityCheck = async (headSha, proof) => {
    const check = await trustedCheck(headSha, proof.checkName, 'success');
    if (!validGitHubId(check.id) || proof.receiptRef !== 'github-check:' + check.id) {
      throw new Error('Compatibility check receipt differs from the trusted check on this head');
    }
  };
  github.assertPullPins = (pr, pins) => {
    if (standalone) {
      if (pins?.length || standalonePullPins(pr.body).length) throw new Error('PR contract pins changed');
      return;
    }
    if (!isDeepStrictEqual(normalizedPins(pullPins(pr.body)), normalizedPins(pins))) throw new Error('PR contract pins changed');
  };
  return { project, app: config.githubApp, github, snapshot, trustedCheck, completedCheck };
}

export async function observeDeliveryChecks(host,companyId,run) {
  const pr = run.nodeStates['integrate-candidate']?.output?.adlcProductMethods?.implementation_pr;
  if (!pr?.headSha) return;
  try {
    const {project,github} = await connection(host,companyId,run,pr.repository,pr.pullNumber);
    const checks = await github.getCheckStatus({repository:pr.repository,sha:pr.headSha});
    return {headSha:pr.headSha,...implementationCheckSummary(checks,project)};
  } catch { return {headSha:pr.headSha,unavailable:true}; }
}

export async function readProjectPullSnapshot(host, companyId, run, { repository, pullNumber }) {
  const { snapshot } = await connection(host, companyId, run, repository, pullNumber);
  return snapshot();
}

export function implementationServices(host, { companyId, run }, engineFor) {
  if (run?.packId !== 'adlc') return {};
  function connect(repository, pullNumber) { return connection(host, companyId, run, repository, pullNumber); }
  return {
    async codeCouncilRequest(pr) {
      const config = await host.config.get(companyId), project = config?.adlcProjects?.[run.input.projectId];
      if (run.graph?.id !== 'implementation' || !['0.1.14', '0.1.15', '0.1.16', '0.1.17'].includes(run.graph.version) ||
          run.input.paperclipCompanyId !== companyId || !validGitHubId(project?.githubRepositoryId) ||
          !pr.repository || project.repository?.toLowerCase() !== pr.repository.toLowerCase() ||
          !Number.isSafeInteger(pr.pullNumber) || pr.pullNumber < 1 || !config.githubApp || project.githubAccess === 'paperclip')
        throw new Error('Configure the project GitHub App and repository for council publication');
      const transport = createHostGitHubTransport(host);
      const tokens = createInstallationTokenProvider({ host, companyId, app: config.githubApp, allowedPermissions: githubCouncilPermissions });
      const root = 'https://api.github.com/repositories/' + project.githubRepositoryId + '/pulls/' + pr.pullNumber;
      return async (method, suffix, body) => {
        const read = method === 'GET' && (suffix === '' || /^\/reviews(?:\?per_page=100&page=[1-9]\d*|\/[1-9]\d*)$/.test(suffix));
        const write = method === 'POST' && (suffix === '/reviews' && body?.commit_id === pr.headSha && body.event === undefined ||
          /^\/reviews\/[1-9]\d*\/events$/.test(suffix) && body?.event === 'COMMENT');
        const discardDraft = method === 'DELETE' && /^\/reviews\/[1-9]\d*$/.test(suffix);
        if (!read && !write && !discardDraft) throw new Error('Unknown council publication operation');
        const token = await tokens.getToken({ repositoryId: project.githubRepositoryId });
        const response = await transport(root + suffix, { method, headers: { authorization: 'Bearer ' + token,
          accept: 'application/vnd.github+json', 'content-type': 'application/json' }, ...(write && { body: JSON.stringify(body) }) });
        if (!response.ok) throw new Error('GitHub council review request failed: HTTP ' + response.status);
        return response.json();
      };
    },
    async confirmProductDocuments(deliverables) {
      for (const key of ['prd', 'acceptance.feature']) {
        const ref = deliverables.find(row => row.key === key);
        const doc = await host.issues.documents.get(run.input.paperclipIssueId, key, companyId);
        if (!ref || typeof doc?.body !== 'string' || doc.latestRevisionId !== ref.revisionId ||
            createHash('sha256').update(doc.body).digest('hex') !== ref.digest) {
          throw new Error('Product document changed or is missing: ' + key);
        }
      }
    },
    async verifyReadinessInventory(snapshot) {
      const config = await host.config.get(companyId);
      const project = config?.adlcProjects?.[run.input.projectId];
      if (run.input.paperclipCompanyId !== companyId || !validGitHubId(project?.githubRepositoryId) ||
          !config.githubApp || project.githubAccess === 'paperclip' || !/^[a-f0-9]{40}$/.test(snapshot.baseCommit))
        throw new Error('Pinned project repository inspection is unavailable');
      const transport = createHostGitHubTransport(host);
      const tokens = createInstallationTokenProvider({ host, companyId, app: config.githubApp, allowedPermissions: githubInspectionPermissions });
      const token = await tokens.getToken({ repositoryId: project.githubRepositoryId });
      const root = 'https://api.github.com/repositories/' + project.githubRepositoryId + '/git/';
      const get = async endpoint => {
        const response = await transport(root + endpoint, { method: 'GET', headers: { authorization: 'Bearer ' + token,
          accept: 'application/vnd.github+json' } });
        if (!response.ok) throw new Error('Project readiness Git evidence unavailable');
        return response;
      };
      const commit = await (await get('commits/' + snapshot.baseCommit)).json();
      if (commit.sha !== snapshot.baseCommit || !/^[a-f0-9]{40}$/.test(commit.tree?.sha)) throw new Error('Invalid readiness commit');
      const tree = await (await get('trees/' + commit.tree.sha + '?recursive=1')).json();
      if (tree.truncated || tree.sha !== commit.tree.sha || !Array.isArray(tree.tree)) throw new Error('Incomplete readiness tree');
      const files = new Map(tree.tree.map(row => [row.path, row]));
      const digests = new Map();
      for (const proof of [snapshot.catalog, ...snapshot.entries.flatMap(entry => entry.evidence)]) {
        const row = files.get(proof.path);
        if (row?.type !== 'blob' || !['100644','100755'].includes(row.mode) || !/^[a-f0-9]{40}$/.test(row.sha))
          throw new Error('Missing regular readiness file');
        if (!digests.has(row.sha)) {
          const bytes = await readGitHubBlob(await get('blobs/' + row.sha), row.sha);
          digests.set(row.sha, createHash('sha256').update(bytes).digest('hex'));
          if (proof === snapshot.catalog && !isDeepStrictEqual(JSON.parse(bytes).entries, snapshot.entries))
            throw new Error('Project readiness differs from the committed catalog');
        }
        if (digests.get(row.sha) !== proof.sha256) throw new Error('Project readiness evidence digest differs');
      }
    },
    async confirmCompatibilityCheck({ repository, pullNumber, headSha }, proof) {
      const { github } = await connect(repository, pullNumber);
      await github.assertCompatibilityCheck(headSha, proof);
    },
    async getCouncilExecution({ nodeId, actor }) {
      const { engine } = await engineFor(companyId);
      const state = run.nodeStates[nodeId];
      const replay = state.status === 'completed' && state.attempts.at(-1)?.actor?.executionId === actor.executionId;
      if (state.status !== 'pending' && !replay) return null;
      const attempt = nodeAttemptNumber(state);
      const decisions = await engine.listDecisions({ runId: run.id });
      const selection = decisions.findLast(row => row.nodeId === nodeId && row.type === 'model-seat-dispatch' &&
        row.actor?.kind === 'system' && row.evidence?.[0]?.attempt === attempt)?.evidence[0].selection;
      if (selection?.name !== nodeId || selection.agentId !== actor.id || !selection.vendor) return null;
      const rows = await host.db.query("SELECT h.runner_profile_json #>> '{nativeExecutionInput,provider,model}' AS model " +
        'FROM public.heartbeat_runs h JOIN ' + table(host.db.namespace, 'graph_dispatch') + ' d ON d.agent_run_id=h.id ' +
        "WHERE d.company_id=$1 AND h.company_id=$1 AND d.graph_run_id=$2 AND d.node_id=$3 AND d.phase='work' " +
        "AND d.attempt=$4 AND h.id=$5 AND h.agent_id=$6 AND d.agent_id=h.agent_id",
        [companyId, run.id, nodeId, attempt, actor.executionId, actor.id]);
      const model = rows[0]?.model;
      return model && model === selection.requested?.model ? { model, vendor: selection.vendor,
        ...(selection.identity && { identity: selection.identity }),
        ...(selection.reviewTier && { reviewTier: selection.reviewTier }),
        ...(selection.diversity && { diversity: selection.diversity }) } : null;
    },
    async confirmDeveloperExecutions({ nodeId, assignments, actor }) {
      const children = await host.db.query('SELECT h.id AS execution_id, h.agent_id, i.id AS issue_id, i.title FROM ' +
        table(host.db.namespace, 'graph_dispatch') + ' d JOIN public.issues i ON i.parent_id=d.issue_id AND i.company_id=d.company_id ' +
        "JOIN public.heartbeat_runs h ON h.agent_id=i.assignee_agent_id AND h.company_id=i.company_id AND " +
        "COALESCE(to_jsonb(h)->>'issue_id',to_jsonb(h)->>'native_issue_id',h.context_snapshot->>'issueId')=i.id::text " +
        "WHERE d.company_id=$1 AND d.graph_run_id=$2 AND d.node_id=$5 AND d.phase='work' AND d.agent_id=$3 " +
        "AND d.attempt=$6 AND h.created_at>=d.created_at AND i.project_id=$4 AND i.status='done' AND h.status='succeeded'",
        [companyId, run.id, actor.id, run.input.projectId, nodeId, nodeAttemptNumber(run.nodeStates[nodeId])]);
      const issues = new Set();
      for (const { id, executionId, assignee } of assignments) {
        const child = children.find(item => item.execution_id === executionId && item.agent_id === assignee &&
          item.agent_id !== actor.id && item.title.startsWith('[' + id + '] '));
        if (!child || issues.has(child.issue_id)) throw new Error('Completed ticket requires its assigned child issue and successful execution');
        issues.add(child.issue_id);
      }
    },
    async getExecutionModelProfile(executionId) {
      const rows = await host.db.query("SELECT h.runner_profile_json #>> '{nativeExecutionInput,provider,model}' AS model " +
        'FROM public.heartbeat_runs h JOIN ' + table(host.db.namespace, 'graph_dispatch') + ' d ON d.agent_run_id=h.id ' +
        "WHERE h.company_id=$1 AND d.company_id=$1 AND d.graph_run_id=$2 AND h.id=$3 AND d.phase='work' AND d.agent_id=h.agent_id",
      [companyId, run.id, executionId]);
      const model = rows[0]?.model;
      return model ? { id: model, model } : null;
    },
    async inspectImplementationPull({ repository, pullNumber, headSha }) {
      const { project, github, snapshot, completedCheck } = await connect(repository, pullNumber);
      let pr;
      try { pr = await snapshot(); }
      catch (error) {
        if (error?.code === 'base-drift' && run.input.branch_sync?.syncId) {
          const queued = await refreshDuringVerification({ store:createBranchSyncStore(host.db), companyId, run,
            project, repository, pullNumber, headSha, error });
          if (queued) throw Object.assign(Error('Main advanced during verification. A branch update and fresh checks are queued.'),
            { code:'branch-sync-pending' });
        }
        throw error;
      }
      if (pr.headSha !== headSha) throw new Error('PR head changed');
      const { engine } = await engineFor(companyId);
      if (verificationPolicy(run.graph).independentReview) {
        const manifest = run.nodeStates['verify-head']?.attempts.at(-1)?.output?.adlcProductMethods?.verification_manifest;
        if (!project.regressionCheck || manifest?.regressionCheck !== project.regressionCheck) throw new Error('Regression check identity changed');
        const check = await completedCheck(headSha, project.regressionCheck);
        if (validGitHubId(check.id) && ['success', 'failure'].includes(check.conclusion)) {
          await engine.recordCIResult({ runId: run.id, repository, pullNumber, headSha, executionId: 'github-check:' + check.id,
            result: check.conclusion === 'success' ? 'pass' : 'fail', actor: { id: host.manifest.id, kind: 'system', roles: [] } });
        }
        if (check.conclusion !== 'success') throw new Error('Full regression check must pass');
      }
      await assertImplementationChecks(github, project, repository, headSha);
      await engine.assertCurrentContractPins(run.id);
      const dependencyChanges = await github.getDependencyChanges({ repository, ...pr });
      const changes = pr.changes.map(({ path, previousPath, status }) => ({ path, previousPath, status }));
      const deps = dependencyChanges ?? [{ name: 'unclassified', from: null, to: null }];
      const assessment = modelSeatRules.assessDeterministicRisk({ ...project, changes, dependencyChanges: deps });
      return { headSha, baseRef: pr.baseRef, baseSha: pr.baseSha, upToDate: true, checksPassed: true, currentPins: (await engine.getRun(run.id)).contract_pins,
        prPins: run.input.standalone_maintenance_admission !== undefined ? standalonePullPins(pr.body) : pullPins(pr.body), changes, dependencyChanges: deps, changedFiles: changes.flatMap(c => [c.path, c.previousPath].filter(Boolean)),
        majorDependencyBump: assessment.rules.includes('major-dependency-bump'), neverAutoMerge: assessment.neverAutoMerge,
        authorAgentId: Object.hasOwn(project.githubAuthors ?? {}, pr.author.toLowerCase()) ? project.githubAuthors[pr.author.toLowerCase()] : null };
    },
    async inspectDefectFix({ pr, red, proof }) {
      const { repository, pullNumber, headSha } = pr;
      const { project, github, snapshot, trustedCheck } = await connect(repository, pullNumber);
      const observed = await snapshot();
      if (observed.headSha !== headSha || red.redCommit === headSha || red.redCommit === observed.baseSha) throw new Error('Defect fix head mismatch');
      await github.comparePaths(repository, observed.baseSha, red.redCommit);
      await github.assertRedPaths(repository, red.redCommit, red.testPaths);
      const changed = [...new Set(await github.comparePaths(repository, red.redCommit, headSha))].sort();
      if (!isDeepStrictEqual(changed, [...proof.changedPaths].sort()) || red.testPaths.some(path => changed.includes(path))) {
        throw new Error('Fix diff does not match the red-test proof');
      }
      if (red.checkName !== project.defectCheck) throw new Error('Red check must match the project defect check');
      const failed = await trustedCheck(red.redCommit, red.checkName, 'failure');
      const passed = await trustedCheck(headSha, red.checkName, 'success');
      if (project.defectCaseEvidence === true) {
        return defectCaseReview({ pr, red, proof }, { red: checkCaseReport(failed), green: checkCaseReport(passed) }, 'github-check');
      }
    },
    async inspectCorrectionPull({ repository, pullNumber, headSha }) {
      const { project, snapshot, trustedCheck } = await connect(repository, pullNumber);
      if ((await snapshot()).headSha !== headSha) throw new Error('Correction PR head changed');
      const check = await trustedCheck(headSha, project.correctionReplayCheck, 'success');
      const proof = JSON.parse(check.output.summary);
      if (proof.headSha !== headSha || !Array.isArray(proof.historicalChecks)) throw new Error('Invalid replay receipt');
      return { headSha, touchesGovernance: proof.touchesGovernance, historicalChecks: proof.historicalChecks };
    },
  };
}

// Scheduled runs cannot use the legacy merge path until the host can derive
// candidate-bound obligation receipts and independent review identities.
export function assertSchedulingApplyReady(run, durableScheduled = false) {
  const graph = run?.graph;
  if (durableScheduled || run?.scheduling || graph?.compatibility?.requiredCapabilities?.['delivery-scheduling'] ||
      graph?.id === 'implementation-continue' || graph?.id === 'implementation' && graph.version === '0.2.0')
    throw new Error('Scheduled candidate obligation verification is unavailable');
}
// Follow the host-persisted run lineage as well as reservations: a continuation
// cannot discard its parent's scheduling state to regain the legacy merge path.
export async function assertSchedulingLineageReady(db, companyId, run, runs, proof) {
  const seen = new Set(), lineage = [];
  let scheduled = false;
  for (let current = run; current; ) {
    if (!current.id || seen.has(current.id)) throw new Error('Scheduled candidate obligation verification is unavailable');
    seen.add(current.id);
    const capacity = await db.query('SELECT entry_id FROM ' + table(db.namespace, 'graph_capacity_entry') + " WHERE company_id=$1 AND request->>'runId'=$2 LIMIT 1", [companyId, current.id]);
    const units = await db.query('SELECT unit_id FROM ' + table(db.namespace, 'graph_unit_dispatch') + ' WHERE company_id=$1 AND graph_run_id=$2 LIMIT 1', [companyId, current.id]);
    lineage.push(current);
    try { assertSchedulingApplyReady(current, capacity.length > 0 || units.length > 0); }
    catch (error) { if (!proof) throw error; scheduled = true; }
    if (!current.parentRunId) break;
    current = runs[current.parentRunId];
    if (!current) throw new Error('Scheduled candidate obligation verification is unavailable');
  }
  if (scheduled) return verifyScheduledCandidate({ companyId, run, lineage, decisions:proof.decisions, project:await proof.project() });
}
// Without the host's ledger-aware guard, still refuse any run whose lineage is grooming work.
async function lineageGroomingGuard({ run, state }) {
  const seen = new Set(), queue = [run];
  while (queue.length) {
    const current = queue.shift();
    if (!current || seen.has(current.id)) continue;
    seen.add(current.id);
    if (['codebase-grooming', 'maintenance-change'].includes(current.graph?.id) || current.input?.grooming_handoff) {
      throw Object.assign(new Error('Grooming-origin work cannot merge without the grooming merge guard'), { code: 'grooming-merge-blocked' });
    }
    for (const id of [current.parentWorkflow?.runId, current.parentRunId, current.input?.parentRunId, current.input?.branch_sync?.grant?.sourceRun])
      if (id) queue.push(state.runs?.[id]);
  }
}

export async function executeImplementationRequests({ host, engineFor, resolveAdapter, runtimeBindingError, syncOptions = {},
  assertGroomingMerge = lineageGroomingGuard, groomingDelegation }) {
  const queue = table(host.db.namespace, 'adlc_merge_requests');
  // A concurrent refresh may have taken ownership since the initial scan.
  // Recheck on admission and on every ordinary queue write.
  const available = " AND execution_state IS DISTINCT FROM 'recorded' AND execution_state IS DISTINCT FROM 'ownership-conflict'" +
    " AND execution_state IS DISTINCT FROM 'sync-pending' AND execution_state IS DISTINCT FROM 'superseded'";
  const rows = await host.db.query('SELECT * FROM ' + queue +
    " WHERE kind='implementation_merge_request' AND disposition='admitted'" + available + ' ORDER BY updated_at LIMIT 100');
  for (const row of rows) {
    const { company_id: companyId, run_id: runId } = row;
    const filter = " WHERE company_id=$1 AND run_id=$2 AND node_id=$3 AND attempt_index=$4 AND kind=$5 AND fingerprint=$6 AND disposition='admitted'";
    const subject = [companyId, runId, row.node_id, row.attempt_index, row.kind, row.fingerprint];
    let drift;
    try {
      const { engine } = await engineFor(companyId);
      async function admission({ checkGrant = true } = {}) {
        const current = await host.db.query('SELECT 1 FROM ' + queue + filter + available, subject);
        if (!current.length) throw new Error('Implementation request is no longer admitted');
        const state = await new PaperclipStore(host.db, companyId).read();
        const run = state?.runs[runId];
        if (!run) throw new Error('Unknown run');
        await assertSchedulingLineageReady(host.db, companyId, run, state.runs, run.nodeStates?.g5?.status === 'completed' ? {
          decisions: state.decisions, project: async () => (await host.config.get(companyId))?.adlcProjects?.[run.input.projectId]
        } : undefined);
        const config = await host.config.get(companyId);
        const settings = config?.adlcProjects?.[run.input.projectId];
        if (settings?.implementationMergeEnabled !== true || settings.githubAccess === 'paperclip') return null;
        const project = { ...settings, id: run.input.projectId };
        const admitted = await resolveCurrentMergeAdmission({ companyId, run, runs: state.runs, occurrence: row,
          project, decisions: new Map(state.decisions.map(item => [item.id, item])), resolveAdapter, runtimeBindingError });
        if (!admitted?.manifest) throw new Error('Current implementation admission required');
        // Checked on admission and again inside the merge authorization, immediately before the write.
        const grooming = await assertGroomingMerge({ companyId, run, state, stage: 'merge-write',
          pr: { repository: admitted.payload?.repository, pullNumber: admitted.payload?.pullNumber,
            headSha: manifestHead(admitted.manifest) ?? admitted.payload?.headSha } });
        const exactGroomingApproval = Boolean(run.input.branch_sync?.grant && grooming?.path === 'exact');
        if (run.input.standalone_maintenance_admission !== undefined && grooming?.path !== 'exact')
          throw new Error('Standalone maintenance requires exact grooming approval before the merge write');
        const syncAuthorization = checkGrant && run.input.branch_sync?.grant && !exactGroomingApproval
          ? await checkHostedDelegation({ db:host.db, run, project, state }) : undefined;
        return { ...admitted, project, app: config.githubApp, run, syncAuthorization, exactGroomingApproval };
      }
      const approved = await admission({ checkGrant:false });
      if (approved) {
        const { payload, manifest, run } = approved;
        drift = { run, project: approved.project, repository: payload.repository, pullNumber: payload.pullNumber,
          headSha: manifestHead(manifest) ?? payload.headSha,
          requestRef: { runId, nodeId: row.node_id, attemptIndex: row.attempt_index, kind: row.kind, fingerprint: row.fingerprint } };
        const { repository, pullNumber, decisionId } = payload;
        const { project, app, github } = await connection(host, companyId, run, repository, pullNumber, true);
        const merge = github.merge;
        github.merge = (input, authorize) => merge(input, async () => {
          const fresh = await admission();
          if (!fresh || !isDeepStrictEqual(fresh.project, project) || !isDeepStrictEqual(fresh.app, app) ||
              fresh.exactGroomingApproval !== approved.exactGroomingApproval || !isDeepStrictEqual(fresh.syncAuthorization, approved.syncAuthorization)) {
            throw new Error('GitHub merge authorization changed');
          }
          return authorize();
        });
        await mergeImplementation({ engine, github, project, runId, pullNumber, decisionId, manifest,
          standaloneMaintenance: run.input.standalone_maintenance_admission !== undefined,
          exactGroomingApproval: approved.exactGroomingApproval,
          resolveSyncAuthorization: run.input.branch_sync?.grant && !approved.exactGroomingApproval ? async () => {
            const fresh = await admission();
            if (!fresh || !isDeepStrictEqual(fresh.project, project) || !isDeepStrictEqual(fresh.app, app))
              throw Error('GitHub merge authorization changed');
            approved.syncAuthorization = fresh.syncAuthorization;
            return fresh.syncAuthorization;
          } : undefined,
          resolveAuthor: login => Object.hasOwn(project.githubAuthors ?? {}, login.toLowerCase()) ? project.githubAuthors[login.toLowerCase()] : null });
      }
      await host.db.execute('UPDATE ' + queue + ' SET execution_state=$7, execution_reason=NULL, updated_at=now()' + filter + available,
        [...subject, approved ? 'recorded' : null]);
    } catch (error) {
      host.logger?.warn?.('ADLC implementation verification deferred', { companyId, runId, error: errorSummary(error) });
      const conflict = error instanceof MergeOwnershipConflict;
      let reason = conflict ? error.reason : error?.code === 'grooming-merge-blocked' ? 'grooming-merge-blocked' : 'implementation-verification-pending';
      if (error?.code === 'base-drift' && drift) {
        // Main advanced under the approved head. A project that opted in gets a durable refresh; the rest
        // keep a typed reason instead of the generic pending one.
        try {
          const queued = await requestBranchSync({ store: createBranchSyncStore(host.db), companyId, error, ...drift });
          if (queued.queued) continue;
          reason = 'base-drift-' + queued.reason;
        } catch (syncError) {
          host.logger?.warn?.('ADLC branch sync request deferred', { companyId, runId, error: errorSummary(syncError) });
          reason = 'base-drift-sync-unavailable';
        }
      }
      try {
        await host.db.execute('UPDATE ' + queue + ' SET execution_state=$7, execution_reason=$8, updated_at=now()' + filter + available,
          [...subject, conflict ? 'ownership-conflict' : 'verification-failed',
          reason]);
      } catch (writeError) {
        host.logger?.warn?.('ADLC implementation queue update deferred', { companyId, runId, error: errorSummary(writeError) });
      }
    }
  }
  try { await executeBranchSyncs({ host, engineFor, groomingDelegation, ...syncOptions }); }
  catch (error) { host.logger?.warn?.('ADLC branch sync tick deferred', { error: errorSummary(error) }); }
}

function manifestHead(manifest) {
  try {
    const head = JSON.parse(Buffer.from(manifest.bytes).toString('utf8')).checkoutSha;
    return /^[a-f0-9]{40}$/.test(head) ? head : null;
  } catch { return null; }
}

// Drive durable branch refreshes: claim, update the PR branch under the verified conditions, record the
// pure-sync proof, then start the linked verification run. Every step is fenced and resumable.
export async function executeBranchSyncs({ host, engineFor, store = createBranchSyncStore(host.db), sleep, limit, startSuccessor, connect, groomingDelegation } = {}) {
  const loadRun = async claimed => {
    const { engine } = await engineFor(claimed.companyId);
    const state = await new PaperclipStore(host.db, claimed.companyId).read();
    const run = state?.runs[claimed.sourceRunId];
    const config = await host.config.get(claimed.companyId);
    const settings = run && config?.adlcProjects?.[run.input.projectId];
    if (!run || run.input.paperclipCompanyId !== claimed.companyId || !settings) return { engine, run: null };
    let lineageError = false;
    try {
      await assertSchedulingLineageReady(host.db, claimed.companyId, run, state.runs,
        run.nodeStates?.g5?.status === 'completed' ? { decisions:state.decisions, project:async () => settings } : undefined);
    }
    catch { lineageError = true; }
    return { engine, run, project: { ...settings, id: run.input.projectId }, hold: ['paused', 'stopped'].includes(run.status), lineageError };
  };
  return runBranchSyncs({ store, loadRun, sleep, limit, logger: host.logger,
    connect: connect ?? (async (claimed, { run }) => (await connection(host, claimed.companyId, run, claimed.repository, claimed.pullNumber, 'sync')).github),
    receiptState: async claimed => {
      try { return await implementationJournal(host.db, claimed.companyId, claimed.repositoryId, claimed.pullNumber).get(); }
      catch (error) { if (error instanceof MergeOwnershipConflict) return { conflict: true }; throw error; }
    },
    startSuccessor: startSuccessor ?? (({ context, claimed, headSha, kind, reason }) => startSuccessorRun({
      engine: context.engine, host, run: context.run, project: context.project, headSha, syncId: claimed.syncId, kind, reason, groomingDelegation })) });
}
