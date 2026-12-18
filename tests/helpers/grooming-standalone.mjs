// Isolated doubles for standalone maintenance (docs/grooming-standalone.md): the real GraphEngine with the
// adjacent Stacks ADLC Pack and the real Graph grooming host, with the three external observers replaced by
// doubles a test controls: the signed evidence provider, the repository contract layout and the pull request.
// Nothing here reaches a network or a repository, and no pin, receipt or inventory is seeded into a run.
import { createHmac } from 'node:crypto';
import { GraphEngine, MemoryStore, runValidationDigest } from '../../src/core/index.mjs';
import { canonical } from '../../src/core/canonical.mjs';
import { createPackHostAdapterRegistry } from '../../src/plugin/pack-host-support.mjs';
import { packDigest } from '../../src/plugin/pack-snapshot.mjs';
import { createGroomingHost } from '../../src/plugin/grooming-host.mjs';
import { createAdlcHostApi } from '../../../PolyForge-Stacks/shared/adlc/runtime/host-api.mjs';
import { pack } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import { standaloneMaintenanceAdmission } from '../../../PolyForge-Stacks/shared/adlc/runtime/grooming.mjs';
import { activationDocument, activatableCapabilities, evidenceProviderDouble, hostDouble, providerConfig, providerSecret,
  companyId, projectId, MAIN } from './grooming-harness.mjs';

export const standaloneCapability = 'standalone-maintenance-admission';
export const standaloneActivation = (extra = []) => activationDocument({ capabilities: [...activatableCapabilities, standaloneCapability, ...extra] });
export const standaloneConfig = (overrides = {}) => ({ codebaseGrooming: { maintenanceAdmission: true, standaloneMaintenance: true, ...overrides } });

const ago = ms => new Date(Date.now() - ms).toISOString();

/**
 * A provider that answers the standalone purposes with signed envelopes and delegates every other purpose to the ordinary
 * grooming provider double. `state.inventory` and `state.change` shape what it attests; each can be a function of the request.
 */
export function standaloneProvider(provider = evidenceProviderDouble()) {
  const state = { calls: [], inventory: {}, change: {}, unavailable: false, tamper: null, observedAgo: 1000, issuedAgo: 0 };
  const ordinary = provider.handle;
  provider.standalone = state;
  provider.handle = async (url, init) => {
    const request = JSON.parse(init.body);
    if (!String(request.purpose).startsWith('standalone-')) return ordinary(url, init);
    state.calls.push(request);
    if (state.unavailable) return new Response('unavailable', { status: 503 });
    const resolve = value => typeof value === 'function' ? value(request) : value;
    const observedAt = ago(state.observedAgo);
    const issuedAt = ago(state.issuedAgo);
    const inventory = request.purpose === 'standalone-inventory';
    const answer = inventory
      ? { commitSha: request.commitSha, inventory: { kind: 'contract-inventory', version: 1, projectId: request.projectId, repository: request.repository,
        commitSha: request.commitSha, observedAt, complete: true, sections: ['product', 'technical'], sources: ['project contract registry', 'repository contract index'],
        product: [], technical: [], ...resolve(state.inventory) } }
      : { pr: request.pr, baselineSha: request.baselineSha, change: { observedAt, changedPaths: ['src/upload/format.mjs'], visibility: 'private', behaviorChange: 'none',
        contractImpact: { product: 'none', technical: 'none' }, evidenceRefs: ['dependency and behavior review'], ...resolve(state.change) } };
    const receipt = { id: 'standalone-' + state.calls.length, providerId: provider.providerId, kind: 'grooming-observation', companyId: request.companyId,
      projectId: request.projectId, issuedAt, expiresAt: new Date(Date.parse(issuedAt) + 600_000).toISOString(),
      subjectRefs: [{ id: 'standalone:' + request.purpose, version: inventory ? request.commitSha : request.pr.headSha }],
      data: { nonce: request.nonce, repository: request.repository, runId: request.runId, purpose: request.purpose, ...answer } };
    const signature = 'sha256:' + createHmac('sha256', state.tamper ?? providerSecret).update(canonical(receipt)).digest('hex');
    return Response.json({ receipt, signature });
  };
  return provider;
}

/** The repository's contract layout as the project's GitHub App would read it. Defaults to an empty contracts root at every commit. */
export function layoutDouble() {
  const state = { complete: true, paths: [], failure: null, reads: [] };
  const read = async (_host, { commitSha }) => {
    state.reads.push(commitSha);
    if (state.failure) throw new Error(state.failure);
    return { complete: state.complete, paths: typeof state.paths === 'function' ? state.paths(commitSha) : state.paths, observedAt: new Date().toISOString() };
  };
  return Object.assign(read, { state });
}

/**
 * The grooming harness of tests/helpers/grooming-harness.mjs with one addition: the host reads the repository contract layout
 * through `layout`. `adlcServices` is the ordinary pull inspection double (pullDouble().services).
 */
export async function standaloneHarness({ adlcServices, activation = standaloneActivation(), config = standaloneConfig(), provider = standaloneProvider(),
  layout = layoutDouble(), providers = [providerConfig()], mainHead = MAIN } = {}) {
  const host = hostDouble({ provider, config, mainHead, activation });
  const store = new MemoryStore();
  const raw = new GraphEngine({ store, availableCapabilities: { 'codebase-grooming': '0.1.0', 'shadow-review-execution': '1.0.0', 'verification-report-lineage': '1.0.0',
    'maintenance-admission': '0.1.0' } });
  await raw.registerPack(pack);
  const bindings = new Map();
  let groomingHost;
  const registry = createPackHostAdapterRegistry({ trustedAdapters: [{ packId: pack.id, packVersion: pack.version, packDigest: packDigest(pack),
    adapterId: 'adlc-host-api', adapterVersion: '1', createHostApi: createAdlcHostApi }],
  runtimeStore: { get: async (_c, id) => bindings.get(id), record: async (_c, id, row) => bindings.set(id, row) },
  runValidationDigest, adapterBundleDigest: 'grooming-test-adapter', systemActorId: 'graph-system',
  hostServices: { forRun: scope => ({ ...adlcServices(scope), ...groomingHost.servicesFor(scope) }) },
  beforeDecision: async ({ companyId: company, run, nodeId, outcome, actor }) => {
    if (run.packId !== 'adlc' || nodeId !== 'g5' || outcome !== 'accept') return;
    await groomingHost.assertMergeAllowed({ companyId: company, run, state: await store.read(), stage: 'g5', actor });
  } });
  const engine = registry.withEngine(raw, companyId, [pack]);
  groomingHost = createGroomingHost({ host, engineFor: async company => { if (company !== companyId) throw new Error('Unknown company'); return { engine, store, pack }; },
    getStore: async () => store, hostApiFor: async ({ engine: e, actor }) => registry.hostApiFor({ companyId, engine: e, actor, pack }),
    evidenceProviders: async company => company === companyId ? providers : [], readMainHead: async () => host.mainHead, readContractLayout: layout,
    inspectMaintenancePull: ({ run, pr }) => adlcServices({ companyId, run }).inspectImplementationPull({ run, ...pr }),
    startRun: async () => { throw new Error('standalone maintenance does not start grooming runs'); } });
  return { host, store, raw, engine, pack, provider, layout, get groomingHost() { return groomingHost; },
    services: (actor = null, run = null) => groomingHost.servicesFor({ companyId, actor, run }),
    hostApi: (actor = null) => registry.hostApiFor({ companyId, engine, actor, pack }) };
}

/** What the PE is shown before admitting: the host's own recorded observation of the baseline inventory. */
export const previewInventory = (h, run, commitSha) => h.services(null, run).groomingStandalone
  .observeContractInventory({ run, projectId, repository: run.input.grooming_handoff.origin.repository, commitSha, purpose: 'standalone-preview' });

export { standaloneMaintenanceAdmission };
