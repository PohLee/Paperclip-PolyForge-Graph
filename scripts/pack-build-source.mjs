import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPackSnapshot, readPackSnapshot, packDigest } from '../src/plugin/pack-snapshot.mjs';

export async function readBuildPackSource(dir) {
  const root = resolve(dir);
  const load = path => import(pathToFileURL(resolve(root, path)).href);
  const { packs, verifyStackSource } = await load('index.mjs');
  const { pack: adlc } = await load('shared/adlc/index.mjs');
  const { pack: creative } = await load('shared/adlc-creative-team/index.mjs');
  if (!Array.isArray(packs)) throw new Error('Pack root index must export packs');
  if (packs.map(pack => pack?.id).sort().join('|') !== 'adlc|creative-team' ||
      adlc?.id !== 'adlc' || creative?.id !== 'creative-team') {
    throw new Error('Pack root must contain exactly the ADLC and Creative packs');
  }
  if (typeof verifyStackSource !== 'function') throw new Error('Stack source must export verifyStackSource');
  await verifyStackSource({
    coreEvidence: await readFile(new URL('../src/core/evidence-contracts.mjs', import.meta.url), 'utf8'),
    coreWorkflow: await readFile(new URL('../src/core/workflow-contracts.mjs', import.meta.url), 'utf8')
  });
  const snapshot = createPackSnapshot(packs);
  readPackSnapshot(snapshot);
  for (const pack of [adlc, creative]) {
    if (!pack || !packs.some(item => item.id === pack.id && item.version === pack.version && packDigest(item) === packDigest(pack)))
      throw new Error('Trusted adapter Pack and catalog do not match');
  }
  return { root, snapshot, adlc, creative };
}
