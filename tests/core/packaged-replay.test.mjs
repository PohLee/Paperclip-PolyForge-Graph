import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

test('distributed replay runs without source checkout or sibling Stacks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'polyforge-replay-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'concurrency-replay.mjs');
  await cp(new URL('../../scripts/concurrency-replay.mjs', import.meta.url), target);
  const { selectReady } = await import(pathToFileURL(target).href);
  const jobs = [
    { id: 'a', ready: 0, deps: [], locks: [], files: ['src/shared'] },
    { id: 'b', ready: 0, deps: [], locks: [], files: ['src/shared/value.mjs'] },
    { id: 'c', ready: 0, deps: [], locks: [], files: ['src/independent.mjs'] },
  ];
  assert.deepEqual(selectReady(jobs, [], new Set(), 3, 0).map(job => job.id), ['a', 'c']);
});
