import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { readBuildPackSource } from '../../scripts/pack-build-source.mjs';
import { compiledTrustedPackImportPlugin, trustedPackImportPlugin } from '../../scripts/trusted-pack-imports.mjs';
import { readPackSnapshot, packDigest } from '../../src/plugin/pack-snapshot.mjs';
import { ARTIFACT_FILES, createRuntimeArtifact, verifyRuntimeArtifact } from '../../scripts/runtime-artifact.mjs';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-packaging-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function write(path, data) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, data); }
async function workerHealth(path) {
  const env = { ...process.env };
  for (const name of ['POLYFORGE_PACK_ENTRIES', 'POLYFORGE_PACKS_ENTRY', 'POLYFORGE_ADLC_PACK_ENTRY']) delete env[name];
  const child = spawn(process.execPath, [path], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '', errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  try {
    return await new Promise((resolveResult, reject) => {
      const timeout = setTimeout(() => reject(new Error(`worker health timed out: ${errors}`)), 15000);
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`worker exited ${code}: ${errors}`)));
      child.stdout.on('data', chunk => {
        buffer += chunk;
        const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) {
          let message; try { message = JSON.parse(line); } catch { continue; }
          if (message.method && message.id !== undefined) {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: message.method === 'db.query' ? [] : null })}\n`);
          } else if (message.id === 1) {
            if (!message.result?.ok) { clearTimeout(timeout); reject(new Error(JSON.stringify(message))); return; }
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'health', params: {} })}\n`);
          } else if (message.id === 2) { clearTimeout(timeout); resolveResult(message.result); }
        }
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        manifest: { id: 'pohlee.polyforge-graph', tools: [{ name: 'graph-command' }, { name: 'company-command' }] },
        config: {}, databaseNamespace: 'plugin_worker_smoke',
      } })}\n`);
    });
  } finally { child.kill(); }
}
const fixturePack = (id, marker) => ({ id, version: '1.0.0', graphs: [],
  roles: { maker: { id: 'maker', name: marker, capabilityRequirements: [], skills: [], documents: { instruction: marker } } },
  skills: { skill: { id: 'skill', content: marker } } });
async function fixture(root, marker, mergeProducers = []) {
  const adlc = fixturePack('adlc', marker), creative = fixturePack('creative-team', marker);
  await write(join(root, 'runtime/delivery-policy.mjs'), 'export const paths=()=>[], reusable=()=>new Map(), captureRepair=()=>({}), metrics=()=>({});');
  await write(join(root, 'shared/adlc/marker.txt'), marker);
  await write(join(root, 'shared/adlc/runtime/technical-workflow.mjs'), `export const verificationPolicy = () => '${marker}', checkModernizeBasis = () => '${marker}', checkCompatibilityProof = () => '${marker}';`);
  await write(join(root, 'shared/adlc/product-method-contracts.mjs'), `export const marker = '${marker}';`);
  await write(join(root, 'shared/adlc/scheduling/index.mjs'), `export const marker = '${marker}';`);
  await write(join(root, 'shared/adlc/efficiency/index.mjs'), `export const marker = '${marker}';`);
  await write(join(root, 'shared/adlc/continuity/index.mjs'), `export const marker = '${marker}';`);
  await write(join(root, 'shared/adlc/runtime/grooming.mjs'), `export const marker = '${marker}';`);
  await write(join(root, 'shared/adlc/decision/index.mjs'), `export const marker = '${marker}';`);
  await write(join(root, 'shared/adlc/index.mjs'), `import { readFileSync } from 'node:fs';
    const marker = readFileSync(new URL('./marker.txt', import.meta.url), 'utf8');
    export const pack = ${JSON.stringify(adlc)};
    pack.roles.maker.name = marker;`);
  await write(join(root, 'shared/adlc-creative-team/index.mjs'), `export const pack=${JSON.stringify(creative)};`);
  await write(join(root, 'shared/adlc/merge-producers.mjs'), `export const mergeProducers=${JSON.stringify(mergeProducers)};`);
  await write(join(root, 'shared/adlc/review-summaries.mjs'), 'export const triageSummary = () => "from-B", defectCaseReview = () => "from-B";');
  await write(join(root, 'shared/adlc/runtime/host-api.mjs'), `import { pack } from '../index.mjs'; export function createAdlcHostApi(){return pack.roles.maker.name;} export function candidatePayload(){return null;}`);
  await write(join(root, 'shared/adlc-creative-team/runtime/host-api.mjs'), `export function createCreativeHostApi(){return '${marker}';} export const creativeRequiredServicesByGraph={}; export function candidatePayload(){return null;}`);
  await write(join(root, 'index.mjs'), `import {pack as a} from './shared/adlc/index.mjs'; import {pack as c} from './shared/adlc-creative-team/index.mjs'; export const packs=[a,c]; export function verifyStackSource() {}`);
}

test('selected Pack root supplies manifest, snapshot, digests and executable adapters', async t => {
  const dir = await temp(t), a = join(dir, 'A'), b = join(dir, 'B'), out = join(dir, 'package');
  const fixtureBProducers = [{ kind: 'fixture-B' }];
  await fixture(a, 'from-A'); await fixture(b, 'from-B', fixtureBProducers);
  const sourceA = await readBuildPackSource(a), source = await readBuildPackSource(b);
  assert.notEqual(source.snapshot.packs[0].digest, sourceA.snapshot.packs[0].digest);
  await assert.rejects(readBuildPackSource(join(dir, 'missing')));
  const extra = join(dir, 'extra');
  await fixture(extra, 'extra');
  await write(join(extra, 'index.mjs'), `export const packs=[${JSON.stringify(fixturePack('adlc', 'extra'))},${JSON.stringify(fixturePack('creative-team', 'extra'))},${JSON.stringify(fixturePack('marketing', 'extra'))},${JSON.stringify(fixturePack('experimental', 'extra'))}];`);
  await assert.rejects(readBuildPackSource(extra), /exactly the/);
  const drift = join(dir, 'drift');
  await fixture(drift, 'drift');
  await write(join(drift, 'index.mjs'), `import {pack as a} from './shared/adlc/index.mjs'; import {pack as c} from './shared/adlc-creative-team/index.mjs'; export const packs=[a,c]; export function verifyStackSource() { throw new Error('Unreviewed definition change'); }`);
  await assert.rejects(readBuildPackSource(drift), /Unreviewed definition change/);
  await write(join(out, 'package.json'), JSON.stringify({ name: '@pohlee/paperclip-polyforge-graph', type: 'module' }));
  const snapshotBytes = JSON.stringify(source.snapshot);
  const snapshotDigest = createHash('sha256').update(snapshotBytes).digest('hex');
  const snapshotDefine = { __POLYFORGE_BUILT__: 'true', __PACK_SNAPSHOT_SHA256__: JSON.stringify(snapshotDigest) };
  await write(join(out, 'dist/packs-catalog.json'), snapshotBytes);
  await build({ entryPoints: ['src/plugin/manifest.mjs'], outfile: join(out, 'dist/manifest.js'), bundle: true, packages: 'bundle', platform: 'node', format: 'esm', logLevel: 'silent',
    define: { ...snapshotDefine, __BUILT_PACK_CATALOG__: JSON.stringify(source.snapshot.packs.map(row => row.pack)) } });
  await build({ entryPoints: ['src/plugin/catalog.mjs'], outfile: join(out, 'dist/catalog.js'), bundle: true, packages: 'bundle', platform: 'node', format: 'esm', logLevel: 'silent', define: snapshotDefine });
  await build({ entryPoints: ['src/plugin/catalog-loader-worker.mjs'], outfile: join(out, 'dist/catalog-loader-worker.mjs'), bundle: true, packages: 'external', platform: 'node', format: 'esm', logLevel: 'silent' });
  await build({ entryPoints: ['src/plugin/trusted-pack-adapters.mjs'], outfile: join(out, 'dist/trusted-pack-adapters.mjs'), bundle: true, packages: 'bundle', platform: 'node', format: 'esm', logLevel: 'silent', plugins: [trustedPackImportPlugin(b)],
    define: { __TRUSTED_ADLC_PACK__: JSON.stringify(JSON.stringify(source.adlc)), __TRUSTED_CREATIVE_PACK__: JSON.stringify(JSON.stringify(source.creative)) } });
  await build({ entryPoints: ['src/plugin/worker.mjs'], outfile: join(out, 'dist/worker.js'), bundle: true, packages: 'bundle', platform: 'node', format: 'esm', logLevel: 'silent',
    plugins: [compiledTrustedPackImportPlugin('./trusted-pack-adapters.mjs')], define: snapshotDefine });
  const manifest = (await import(pathToFileURL(join(out, 'dist/manifest.js')).href)).default;
  const { trustedPackAdapters: adapters, mergeProducers, modelSeatRules, schedulingKernel, continuityKernel, groomingKernel, verificationPolicy, checkModernizeBasis, checkCompatibilityProof } = await import(pathToFileURL(join(out, 'dist/trusted-pack-adapters.mjs')).href);
  assert.equal(groomingKernel.marker, 'from-B');
  assert.equal(schedulingKernel.marker, 'from-B');
  assert.equal(continuityKernel.marker, 'from-B');
  assert.equal(verificationPolicy(), 'from-B');
  assert.deepEqual(mergeProducers, fixtureBProducers);
  assert.equal(checkModernizeBasis(), 'from-B');
  assert.equal(checkCompatibilityProof(), 'from-B');
  assert.equal(modelSeatRules.marker, 'from-B');
  assert.equal(manifest.agents.find(x => x.agentKey === 'adlc:maker').displayName, 'adlc · from-B');
  assert.equal(manifest.skills.find(x => x.skillKey === 'adlc:skill').markdown, 'from-B');
  assert.equal(adapters[0].createHostApi(), 'from-B');
  assert.equal(adapters[1].createHostApi(), 'from-B');
  assert.equal(adapters[0].packDigest, source.snapshot.packs[0].digest);
  assert.equal(adapters[0].packDigest, packDigest(source.adlc));
  const catalog = await import(pathToFileURL(join(out, 'dist/catalog.js')).href);
  assert.equal((await catalog.loadCatalog()).length, 2);
  const ready = await workerHealth(join(out, 'dist/worker.js'));
  assert.equal(ready.status, 'ok');
  assert.deepEqual(ready.details.catalog, ['adlc@1.0.0', 'creative-team@1.0.0']);
  const probe = join(dir, 'probe.mjs');
  async function importFromSelectedPack(name) {
    await write(probe, `import '../../../PolyForge-Stacks/shared/adlc/${name}.mjs';`);
    return build({ entryPoints: [probe], write: false, bundle: true, metafile: true, logLevel: 'silent', plugins: [trustedPackImportPlugin(b, probe)] });
  }
  const efficiencyBundle = await importFromSelectedPack('efficiency/index');
  assert.ok(Object.keys(efficiencyBundle.metafile.inputs).some(path => resolve(path) === join(b, 'shared/adlc/efficiency/index.mjs')));
  for (const path of ['efficiency/controls/fault', 'efficiency/fixtures/sample', 'efficiency/properties/check', 'efficiency/internal']) {
    await assert.rejects(importFromSelectedPack(path), /Unrecognized/);
  }
  await write(probe, `import '../../../PolyForge-Stacks/shared/adlc/efficiency/index.mjs';`);
  await assert.rejects(build({ entryPoints: [probe], write: false, bundle: true, logLevel: 'silent', plugins: [trustedPackImportPlugin(b)] }), /Unrecognized/);
  await assert.rejects(importFromSelectedPack('unlisted-module'), /Unrecognized|Unapproved|Unmapped|Unexpected|Unknown/i);
  await assert.rejects(importFromSelectedPack('scheduling/controls/fault'), /Unrecognized/);
  await assert.rejects(importFromSelectedPack('scheduling/admission'), /Unrecognized/);
  await rm(join(b, 'shared/adlc/product-method-contracts.mjs'));
  await assert.rejects(importFromSelectedPack('product-method-contracts'), /product-method-contracts/);
  const truncated = structuredClone(source.snapshot); truncated.packs.pop();
  await write(join(out, 'dist/packs-catalog.json'), JSON.stringify(truncated));
  await assert.rejects(catalog.loadCatalog({ force: true }), /build digest/);
  await assert.rejects(import(`${pathToFileURL(join(out, 'dist/manifest.js')).href}?truncated`), /build digest/);
  const degraded = await workerHealth(join(out, 'dist/worker.js'));
  assert.equal(degraded.status, 'degraded');
  assert.match(degraded.message, /build digest/);
  await write(join(out, 'dist/packs-catalog.json'), snapshotBytes);
  await write(join(out, 'polyforge.runtime.json'), JSON.stringify({ packEntries: [join(a, 'index.mjs')] }));
  assert.equal((await catalog.loadCatalog({ force: true }))[0].roles.maker.name, 'from-A');
  const overridden = (await import(`${pathToFileURL(join(out, 'dist/manifest.js')).href}?configured`)).default;
  assert.equal(overridden.agents.find(x => x.agentKey === 'adlc:maker').displayName, 'adlc · from-A');
  await assert.rejects(catalog.loadCatalog({ entries: [join(dir, 'missing.mjs')] }));
  await write(join(out, 'polyforge.runtime.json'), JSON.stringify({ packEntries: [join(dir, 'missing.mjs')] }));
  await assert.rejects(catalog.loadCatalog());
  await rm(join(out, 'polyforge.runtime.json'));
  await write(join(out, 'dist/packs-catalog.json'), '{bad json');
  await assert.rejects(catalog.loadCatalog({ force: true }), /build digest/);
  await assert.rejects(import(`${pathToFileURL(join(out, 'dist/manifest.js')).href}?invalid`), /build digest/);
  const invalid = structuredClone(source.snapshot); invalid.packs[0].pack.version = '2.0.0';
  await write(join(out, 'dist/packs-catalog.json'), JSON.stringify(invalid));
  await assert.rejects(catalog.loadCatalog({ force: true }), /build digest/);
  const duplicate = structuredClone(source.snapshot); duplicate.packs.push(duplicate.packs[0]);
  await write(join(out, 'dist/packs-catalog.json'), JSON.stringify(duplicate));
  await assert.rejects(catalog.loadCatalog(), /build digest/);
  await rm(join(out, 'dist/packs-catalog.json'));
  await assert.rejects(catalog.loadCatalog(), { code: 'ENOENT' });
});

test('snapshot rejects corruption, digest mismatch and duplicate releases', () => {
  const pack = fixturePack('adlc', 'valid'), row = { pack, digest: packDigest(pack) };
  assert.deepEqual(readPackSnapshot({ schemaVersion: 1, packs: [row] }), [pack]);
  assert.throws(() => readPackSnapshot({ schemaVersion: 1, packs: [{ ...row, digest: 'bad' }] }), /digest/);
  assert.throws(() => readPackSnapshot({ schemaVersion: 1, packs: [row, row] }), /Duplicate/);
  assert.throws(() => readPackSnapshot({ schemaVersion: 2, packs: [row] }), /Invalid/);
});

test('v5 binds catalog, workflow and contract host bundles and rejects legacy metadata', async t => {
  const root = await temp(t);
  for (const file of ARTIFACT_FILES) await write(join(root, file), file === 'package.json' ? '{"version":"0.8.7"}' : 'fixture');
  await write(join(root, 'migrations/001.sql'), 'select 1;');
  const artifact = await createRuntimeArtifact(root, { version: '0.8.7', schemaVersion: 1, contracts: {}, capabilities: {} }, '0.8.7');
  await verifyRuntimeArtifact(root);
  const old = execFileSync('git', ['show', 'e8c3e5f01c5b1cb4dfd8509e099328c2630f778f:scripts/runtime-artifact.mjs'], { encoding: 'utf8' })
    .replace("from 'semver'", `from '${pathToFileURL(resolve('node_modules/semver/index.js')).href}'`);
  const oldPath = join(root, 'old-verifier.mjs'); await writeFile(oldPath, old);
  const oldVerifier = await import(pathToFileURL(oldPath).href);
  await assert.rejects(oldVerifier.verifyRuntimeArtifact(root), /Invalid candidate runtime artifact/);
  const v2 = { ...artifact, format: 'polyforge-runtime-artifact-v2', files: { ...artifact.files } };
  delete v2.files['dist/packs-catalog.json'];
  delete v2.files['dist/host/workflow-tools.js'];
  delete v2.files['dist/host/contract-publication.js'];
  delete v2.files['dist/host/contract-merge.js'];
  await write(join(root, 'dist/runtime-artifact.json'), JSON.stringify(v2));
  await oldVerifier.verifyRuntimeArtifact(root);
  await assert.rejects(verifyRuntimeArtifact(root), /Invalid candidate runtime artifact/);
  await write(join(root, 'dist/runtime-artifact.json'), JSON.stringify({ ...artifact, format: 'polyforge-runtime-artifact-v3' }));
  await assert.rejects(verifyRuntimeArtifact(root), /Invalid candidate runtime artifact/);
  await write(join(root, 'dist/runtime-artifact.json'), JSON.stringify(artifact));
  for (const name of ['contract-publication', 'contract-merge']) {
    await write(join(root, 'dist/host', name + '.js'), 'different');
    await assert.rejects(verifyRuntimeArtifact(root), /byte mismatch/);
    await write(join(root, 'dist/host', name + '.js'), 'fixture');
  }
  await write(join(root, 'dist/host/workflow-tools.js'), 'tampered');
  await assert.rejects(verifyRuntimeArtifact(root), /byte mismatch/);
  await write(join(root, 'dist/host/workflow-tools.js'), 'fixture');
  await write(join(root, 'dist/packs-catalog.json'), 'tampered');
  await assert.rejects(verifyRuntimeArtifact(root), /byte mismatch/);
});
