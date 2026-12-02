import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const modules = new Map([
  ['../../../Paperclip-PolyForge-Graph-Packs/packs/adlc/merge-producers.mjs', 'packs/adlc/merge-producers.mjs'],
  ['../../../Paperclip-PolyForge-Graph-Packs/packs/adlc/product-method-contracts.mjs', 'packs/adlc/product-method-contracts.mjs'],
  ['../../../Paperclip-PolyForge-Graph-Packs/packs/adlc/runtime/technical-workflow.mjs', 'packs/adlc/runtime/technical-workflow.mjs'],
  ['../../../Paperclip-PolyForge-Graph-Packs/packs/adlc/index.mjs', 'packs/adlc/index.mjs'],
  ['../../../Paperclip-PolyForge-Graph-Packs/packs/adlc-creative-team/index.mjs', 'packs/adlc-creative-team/index.mjs'],
  ['../../../Paperclip-PolyForge-Graph-Packs/packs/adlc/runtime/host-api.mjs', 'packs/adlc/runtime/host-api.mjs'],
  ['../../../Paperclip-PolyForge-Graph-Packs/packs/adlc-creative-team/runtime/host-api.mjs', 'packs/adlc-creative-team/runtime/host-api.mjs'],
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
    build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/Paperclip-PolyForge-Graph-Packs\/packs\// }, args => {
      if (resolve(args.importer) !== trustedImporter || !modules.has(args.path)) {
        throw new Error('Unrecognized trusted Pack import: ' + args.path);
      }
      return { path: resolve(root, modules.get(args.path)) };
    });
    build.onResolve({ filter: /^\.\.\/index\.mjs$/ }, args => {
      if (resolve(args.importer) !== resolve(root, 'packs/adlc/runtime/host-api.mjs')) return;
      return { path: 'adlc', namespace: 'embedded-adlc-pack' };
    });
    build.onLoad({ filter: /^adlc$/, namespace: 'embedded-adlc-pack' }, () => ({
      contents: 'export const pack = JSON.parse(__TRUSTED_ADLC_PACK__);',
    }));
  } };
}
