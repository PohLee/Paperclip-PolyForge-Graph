export { paths, reusable, captureRepair } from '../../../PolyForge-Stacks/runtime/delivery-policy.mjs';
import * as modelSeatContracts from '../../../PolyForge-Stacks/shared/adlc/product-method-contracts.mjs';
export * as schedulingKernel from '../../../PolyForge-Stacks/shared/adlc/scheduling/index.mjs';
export * as efficiencyKernel from '../../../PolyForge-Stacks/shared/adlc/efficiency/index.mjs';
export * as continuityKernel from '../../../PolyForge-Stacks/shared/adlc/continuity/index.mjs';
// Shared lifecycle decision contract (P0-2): the same pure rules and shadow tools that Portable uses.
export * as decisionKernel from '../../../PolyForge-Stacks/shared/adlc/decision/index.mjs';
// Shared codebase-grooming contracts: ledger folding, offers, revalidation and merge paths.
export * as groomingKernel from '../../../PolyForge-Stacks/shared/adlc/runtime/grooming.mjs';
export const modelSeatRules = modelSeatContracts;
export { verificationPolicy, checkCompatibilityProof, checkModernizeBasis } from '../../../PolyForge-Stacks/shared/adlc/runtime/technical-workflow.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { packDigest } from './pack-snapshot.mjs';
import { createAdlcHostApi, candidatePayload as adlcCandidatePayload } from '../../../PolyForge-Stacks/shared/adlc/runtime/host-api.mjs';
import { createCreativeHostApi, candidatePayload as creativeCandidatePayload, creativeRequiredServicesByGraph } from '../../../PolyForge-Stacks/shared/adlc-creative-team/runtime/host-api.mjs';

export { mergeProducers } from '../../../PolyForge-Stacks/shared/adlc/merge-producers.mjs';
export { triageSummary, defectCaseReview } from '../../../PolyForge-Stacks/shared/adlc/review-summaries.mjs';

const embeddedPack = typeof __TRUSTED_ADLC_PACK__ === 'string';
export const adapterBuildMode = embeddedPack ? 'compiled-bundle' : 'source-test';
const adlcPack = embeddedPack ? JSON.parse(__TRUSTED_ADLC_PACK__)
  : (await import('../../../PolyForge-Stacks/shared/adlc/index.mjs')).pack;
const embeddedCreativePack = typeof __TRUSTED_CREATIVE_PACK__ === 'string';
const creativePack = embeddedCreativePack ? JSON.parse(__TRUSTED_CREATIVE_PACK__)
  : (await import('../../../PolyForge-Stacks/shared/adlc-creative-team/index.mjs')).pack;

const digest = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;

// This descriptor is compiled into the plugin from the known, local Pack
// installation. Pack catalog fields cannot add or replace an adapter.
export const trustedPackAdapters = Object.freeze([Object.freeze({
  adapterId: 'adlc-host-api',
  adapterVersion: '1',
  packId: adlcPack.id,
  packVersion: adlcPack.version,
  packDigest: packDigest(adlcPack),
  createHostApi: createAdlcHostApi,
  candidatePayload: adlcCandidatePayload,
}), Object.freeze({
  adapterId: 'creative-team-host-api',
  adapterVersion: '1',
  packId: creativePack.id,
  packVersion: creativePack.version,
  packDigest: packDigest(creativePack),
  graphRequirements: Object.freeze(Object.fromEntries(Object.entries(creativeRequiredServicesByGraph).map(([graphId, services]) =>
    [graphId, Object.freeze({ services, imageProvider: graphId === 'concept-sprint', imageDecoder: services.includes('decodeImage') })]))),
  createHostApi: createCreativeHostApi,
  candidatePayload: creativeCandidatePayload,
})]);

export const adapterBundleDigest = digest(await readFile(fileURLToPath(import.meta.url)));
