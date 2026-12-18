import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { assertAutomationModeCeiling, resolveAutomationMode } from '../../src/host/automation-mode.mjs';

// The same frozen samples that Portable checks. Expected values were observed at the baseline commits.
const file = new URL('../../../PolyForge-Stacks/docs/delivery-optimization/lifecycle-p0/entry-mode-samples.json', import.meta.url);
const { samples } = JSON.parse(readFileSync(file, 'utf8'));

test('Graph mode resolution matches the frozen entry samples, including the recorded divergences', async () => {
  for (const sample of samples) {
    let downgrades = 0;
    const engine = { recordAutomationDowngrade: async () => { downgrades++; } };
    const resolved = await resolveAutomationMode(engine, sample.project, 'run', 'decision');
    assert.equal(resolved, sample.expect.graphResolve, sample.id);
    assert.equal(downgrades, sample.expect.graphDowngradeRecords, sample.id);
    if (sample.requestedMode) {
      let outcome = 'ok';
      try { assertAutomationModeCeiling(sample.requestedMode, sample.project); } catch { outcome = 'THROWS'; }
      assert.equal(outcome, sample.expect.graphCeilingCheck ?? 'ok', sample.id);
    }
  }
});

test('every sample marked as a divergence differs between the hosts in a way that is written down', () => {
  const normalized = value => (value === 'full-auto' ? 'autonomous' : value);
  for (const sample of samples) {
    const same = normalized(sample.expect.graphResolve) === sample.expect.portable ||
      (sample.requestedMode && sample.expect.portable === 'THROWS' && sample.expect.graphCeilingCheck === 'THROWS');
    if (!same) assert.match(sample.note, /DIVERGENCE|ignores the requested mode|Both hosts refuse/, `${sample.id} differs without a note`);
  }
});
