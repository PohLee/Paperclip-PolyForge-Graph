import { groomingKernel, modelSeatRules } from './trusted-pack-adapters.mjs';
import { AuthorizationError } from './auth-error.mjs';
import { createHostGitHubTransport } from './github-http-transport.mjs';
import { createInstallationTokenProvider, githubInspectionPermissions } from './github-installation-token.mjs';
import { validGitHubId } from './github-app-config.mjs';

// Graph's trusted observer for standalone maintenance (docs/grooming-standalone.md). The shared
// ADLC Host API (Stacks) enforces the admission; this module supplies what only a host can know:
//   - the complete product and technical contract inventory of the repository at one commit, and
//   - the actual diff, merge base and target of a pull request, with the semantic facts that
//     the operator's signed grooming-observation provider attests about it.
// Graph never accepts an inventory or a change record from an agent, a tool call or a stored file.
// A missing, stale, incomplete or disagreeing observation throws, and the standalone path holds.

const { GroomingBlocked, groomingDigest } = groomingKernel;

export const STANDALONE_CAPABILITY = 'standalone-maintenance-admission';
export const STANDALONE_OPT_IN_PATH = 'codebaseGrooming.standaloneMaintenance';
/** Core decision type under which the host keeps an inventory it showed a PE, so the PE's admission can bind its digest. */
export const INVENTORY_DECISION_TYPE = 'grooming_standalone_observation';
/** The purpose with which a PE asks to see the inventory of the baseline before admitting. It is the only purpose recorded. */
export const PREVIEW_PURPOSE = 'standalone-preview';

const sha = /^[0-9a-f]{40}$/;
const plain = value => value && typeof value === 'object' && !Array.isArray(value);

/**
 * The capability this host declares. It needs a trusted observer, the contracted maintenance admission
 * and the company's explicit opt-in; activation (a versioned operator document) is resolved on top of it.
 */
export function standaloneMaintenanceCapability({ version, observer = false, maintenance = false, optIn = false } = {}) {
  const enabled = observer && maintenance && optIn;
  return { [STANDALONE_CAPABILITY]: { enabled, version,
    ...(enabled ? {} : { reason: !optIn ? 'The operator has not enabled ' + STANDALONE_OPT_IN_PATH
      : !maintenance ? 'Standalone maintenance needs maintenance-admission, which needs downstream grooming enforcement and codebaseGrooming.maintenanceAdmission'
        : 'Standalone maintenance needs a grooming-observation evidence provider for the project' }) } };
}

/**
 * The repository's contract layout at one commit, read through the project's GitHub App with
 * inspection permissions only. `complete` is false when GitHub truncated the tree, so nothing is
 * inferred from a partial listing. Paths are those below the project's contracts root.
 */
export async function readProjectContractLayout(host, { companyId, projectId, repository, commitSha, now = () => new Date().toISOString() }) {
  const config = await host.config.get(companyId);
  const project = config?.adlcProjects?.[projectId];
  if (!project || !validGitHubId(project.githubRepositoryId) || project.repository?.toLowerCase() !== repository.toLowerCase() ||
      project.githubAccess === 'paperclip' || !config?.githubApp || !sha.test(commitSha ?? ''))
    throw new Error('The project repository cannot be inspected through its GitHub App');
  const transport = createHostGitHubTransport(host);
  const tokens = createInstallationTokenProvider({ host, companyId, app: config.githubApp, allowedPermissions: githubInspectionPermissions });
  const token = await tokens.getToken({ repositoryId: project.githubRepositoryId });
  const root = 'https://api.github.com/repositories/' + project.githubRepositoryId + '/git/';
  const get = async endpoint => {
    const response = await transport(root + endpoint, { method: 'GET', headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json' } });
    if (!response.ok) throw new Error('GitHub contract layout evidence is unavailable (HTTP ' + response.status + ')');
    return response.json();
  };
  const commit = await get('commits/' + commitSha);
  if (commit.sha !== commitSha || !/^[0-9a-f]{40}$/.test(commit.tree?.sha)) throw new Error('GitHub returned another commit');
  const tree = await get('trees/' + commit.tree.sha + '?recursive=1');
  if (tree.sha !== commit.tree.sha || !Array.isArray(tree.tree)) throw new Error('GitHub returned another tree');
  const contractsRoot = project.contracts_root ?? project.contractsRoot ?? 'knowledge/contracts';
  if (typeof modelSeatRules.foldContractPath !== 'function' || typeof modelSeatRules.isContractsRoot !== 'function' || !modelSeatRules.isContractsRoot(contractsRoot))
    throw new Error('The project contracts root is unavailable');
  const folded = modelSeatRules.foldContractPath(contractsRoot);
  const paths = tree.tree.map(row => row.path).filter(path => typeof path === 'string' && (modelSeatRules.foldContractPath(path) === folded || modelSeatRules.foldContractPath(path).startsWith(folded + '/'))).sort();
  return { complete: tree.truncated !== true, paths, observedAt: now() };
}

/**
 * The `services.groomingStandalone` object of one company. Its three operations are the interface the shared
 * host API checks against (Stacks docs/grooming-activation.md):
 *   observeContractInventory  a fresh, complete inventory of one commit. Purpose `standalone-preview` also keeps it.
 *   recallContractInventory   an inventory the host kept earlier, by digest, for the PE's admission.
 *   observeChange             a fresh observation of the actual diff and contract impact of a pull request head.
 */
export function createStandaloneObserver({ host, observer, companyId, engineFor, projectKey, inspectPull, readContractLayout = readProjectContractLayout,
  now = () => new Date().toISOString() }) {
  const systemActor = () => ({ id: host.manifest?.id ?? 'paperclip-polyforge-graph', kind: 'system', roles: [] });
  const earliest = (...times) => new Date(Math.min(...times.map(time => Date.parse(time)))).toISOString();

  // The run (or the not yet started run: { input, graph }) fixes company and project; the repository is the configured one.
  async function scope(run, { projectId, repository } = {}) {
    const input = run?.input;
    if (!plain(input) || input.paperclipCompanyId !== companyId) throw new AuthorizationError('The observed run is outside this company');
    if (projectId !== undefined && projectId !== input.projectId) throw new AuthorizationError('The observed project is not the project of this run');
    const key = await projectKey(companyId, { projectId: input.projectId, repository });
    return { ...key, runId: run.id ?? null };
  }

  // Every product and technical contract the host itself knows: published contracts in Core's audit log.
  async function recordedContracts(key) {
    const { engine } = await engineFor(companyId);
    const audit = await engine.getAudit();
    const merged = audit.filter(event => event.kind === 'contract.merged' && event.projectId === key.projectId);
    const listed = section => [...new Map(merged.filter(event => event.section === section).map(event => [event.contractId, { contractId: event.contractId, source: 'paperclip-core-audit' }])).values()];
    // A design contract is a product-side artifact; any other section means the project has contracts too.
    return { product: [...listed('product'), ...listed('design')], technical: listed('technical'),
      other: merged.filter(event => !['product', 'design', 'technical'].includes(event.section)).map(event => ({ contractId: event.contractId, source: 'paperclip-core-audit' })) };
  }

  async function observeContractInventory({ run, projectId, repository, commitSha, purpose }) {
    const key = await scope(run, { projectId, repository });
    if (!sha.test(commitSha ?? '')) throw new GroomingBlocked('standalone_maintenance_evidence_missing', 'The commit to inventory is unknown');
    const known = await recordedContracts(key);
    const layout = await readContractLayout(host, { companyId, projectId: key.projectId, repository: key.repository, commitSha, now });
    if (!plain(layout) || typeof layout.complete !== 'boolean' || !Array.isArray(layout.paths)) throw new Error('The contract layout of ' + commitSha + ' is unreadable');
    const answered = await observer.observeStandalone({ companyId, projectId: key.projectId, repository: key.repository, runId: key.runId,
      purpose: 'standalone-inventory', commitSha });
    const given = answered.inventory;
    const sections = Array.isArray(given.sections) ? given.sections : [];
    const hostFound = layout.paths.map(path => ({ contractId: 'repository:' + path, source: 'github-tree' }));
    const inventory = {
      kind: 'contract-inventory', version: 1, projectId: key.projectId, repository: key.repository, commitSha,
      observedAt: earliest(given.observedAt, layout.observedAt ?? now()),
      // Complete only when the provider's search, the contract log and the repository tree all are.
      complete: given.complete === true && layout.complete === true,
      sections: ['product', 'technical'].filter(name => sections.includes(name)),
      sources: [...new Set([...(Array.isArray(given.sources) ? given.sources : []), 'paperclip-core-audit', 'github-tree:' + commitSha])],
      product: [...(Array.isArray(given.product) ? given.product : []), ...known.product, ...known.other, ...hostFound],
      technical: [...(Array.isArray(given.technical) ? given.technical : []), ...known.technical],
      evidenceReceipt: answered.receipt };
    if (purpose === PREVIEW_PURPOSE) await keep(key, inventory);
    return inventory;
  }

  async function keep(key, inventory) {
    const digest = groomingDigest(inventory);
    const { engine } = await engineFor(companyId);
    await engine.recordDecision({ type: INVENTORY_DECISION_TYPE, status: 'recorded', outcome: 'observed', actor: systemActor(), projectId: key.projectId,
      reason: 'Host-observed contract inventory of ' + inventory.commitSha, idempotencyKey: 'standalone-inventory:' + key.projectId + ':' + digest,
      evidence: [{ kind: INVENTORY_DECISION_TYPE, repository: key.repository, commitSha: inventory.commitSha, digest, inventory }] });
  }

  async function recallContractInventory({ run, commitSha, digest }) {
    const key = await scope(run);
    const { engine } = await engineFor(companyId);
    const found = (await engine.listDecisions()).findLast(row => row.type === INVENTORY_DECISION_TYPE && row.status === 'recorded' && row.projectId === key.projectId &&
      row.evidence?.[0]?.repository === key.repository && row.evidence[0].commitSha === commitSha && row.evidence[0].digest === digest);
    const inventory = found?.evidence[0].inventory;
    // The kept document must still hash to the digest it was kept under.
    return inventory && groomingDigest(inventory) === digest ? inventory : null;
  }

  async function observeChange({ run, pr, baselineSha, purpose }) {
    const key = await scope(run, { repository: pr?.repository });
    if (!plain(pr) || !sha.test(pr.headSha ?? '') || !Number.isSafeInteger(pr.pullNumber) || pr.pullNumber < 1 || !sha.test(baselineSha ?? ''))
      throw new GroomingBlocked('standalone_maintenance_evidence_missing', 'The change to observe needs a pull request head and the admitted baseline');
    // GitHub, through the project's App: the open pull request, its head, and the main head it is current against.
    const pull = await inspectPull({ companyId, run, pr: { repository: key.repository, pullNumber: pr.pullNumber, headSha: pr.headSha } });
    if (pull?.headSha !== pr.headSha) throw new GroomingBlocked('standalone_maintenance_evidence_mismatch', 'The pull request head changed from ' + pr.headSha + ' to ' + pull?.headSha);
    if (!sha.test(pull.baseSha ?? '') || !Array.isArray(pull.changes) || !pull.changes.length)
      throw new GroomingBlocked('standalone_maintenance_evidence_missing', 'GitHub returned no complete diff for the pull request');
    // The snapshot proves the merge base equals the main head it was read against.
    const changedPaths = [...new Set(pull.changes.flatMap(change => [change.path, ...(change.previousPath ? [change.previousPath] : [])]))].sort();
    const inventory = await observeContractInventory({ run, projectId: key.projectId, repository: key.repository, commitSha: pr.headSha, purpose });
    const answered = await observer.observeStandalone({ companyId, projectId: key.projectId, repository: key.repository, runId: key.runId,
      purpose: 'standalone-change', pr: { repository: key.repository, pullNumber: pr.pullNumber, headSha: pr.headSha }, baselineSha });
    const given = answered.change;
    const reported = Array.isArray(given.changedPaths) ? [...new Set(given.changedPaths)].sort() : null;
    if (!reported || reported.length !== changedPaths.length || reported.some((path, index) => path !== changedPaths[index]))
      throw new GroomingBlocked('standalone_maintenance_evidence_mismatch', 'The provider and GitHub disagree about the changed paths. GitHub: ' + changedPaths.join(', '));
    return {
      kind: 'maintenance-change-observation', version: 1, repository: key.repository, pullNumber: pr.pullNumber, headSha: pr.headSha,
      mergeBaseSha: pull.baseSha, targetSha: pull.baseSha, changedPaths,
      // Only the provider can attest these; absence is not a claim of "none".
      visibility: given.visibility, behaviorChange: given.behaviorChange, contractImpact: given.contractImpact,
      inventory, evidenceRefs: [...(Array.isArray(given.evidenceRefs) ? given.evidenceRefs : []), 'github-pull:' + key.repository + '#' + pr.pullNumber + '@' + pr.headSha],
      observedAt: earliest(given.observedAt, inventory.observedAt), evidenceReceipt: answered.receipt };
  }

  return Object.freeze({ observeContractInventory, recallContractInventory, observeChange });
}
