import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const modules = new Map([
  ['../../../PolyForge-Stacks/runtime/delivery-policy.mjs', 'runtime/delivery-policy.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/efficiency/index.mjs', 'shared/adlc/efficiency/index.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/continuity/index.mjs', 'shared/adlc/continuity/index.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/scheduling/index.mjs', 'shared/adlc/scheduling/index.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/review-summaries.mjs', 'shared/adlc/review-summaries.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/merge-producers.mjs', 'shared/adlc/merge-producers.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/product-method-contracts.mjs', 'shared/adlc/product-method-contracts.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/runtime/technical-workflow.mjs', 'shared/adlc/runtime/technical-workflow.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/runtime/grooming.mjs', 'shared/adlc/runtime/grooming.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/decision/index.mjs', 'shared/adlc/decision/index.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/index.mjs', 'shared/adlc/index.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc-creative-team/index.mjs', 'shared/adlc-creative-team/index.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc/runtime/host-api.mjs', 'shared/adlc/runtime/host-api.mjs'],
  ['../../../PolyForge-Stacks/shared/adlc-creative-team/runtime/host-api.mjs', 'shared/adlc-creative-team/runtime/host-api.mjs'],
]);

export function compiledTrustedPackImportPlugin(modulePath) {
  return { name: 'compiled-trusted-pack-adapters', setup(build) {
    build.onResolve({ filter: /^(?:\.\/|\.\.\/plugin\/)trusted-pack-adapters\.mjs$/ }, () => ({
      path: modulePath, external: true,
    }));
  } };
}

export function trustedPackImportPlugin(packsDir, importer = fileURLToPath(new URL('../src/plugin/trusted-pack-adapters.mjs', import.meta.url))) {
  const root = realpathSync(packsDir), trustedImporter = realpathSync(importer);
  return { name: 'trusted-pack-source', setup(build) {
    build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/PolyForge-Stacks\/(?:shared|runtime)\// }, args => {
      if (resolve(args.importer) !== trustedImporter || !modules.has(args.path)) {
        throw new Error('Unrecognized trusted Pack import: ' + args.path);
      }
      return { path: resolve(root, modules.get(args.path)) };
    });
    build.onResolve({ filter: /^\.\.\/index\.mjs$/ }, args => {
      if (resolve(args.importer) !== resolve(root, 'shared/adlc/runtime/host-api.mjs')) return;
      return { path: 'adlc', namespace: 'embedded-adlc-pack' };
    });
    build.onLoad({ filter: /^adlc$/, namespace: 'embedded-adlc-pack' }, () => ({
      contents: 'export const pack = JSON.parse(__TRUSTED_ADLC_PACK__);',
    }));
  } };
}
