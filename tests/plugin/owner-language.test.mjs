import assert from 'node:assert/strict';
import test from 'node:test';
import { pack as product } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import { pack as creative } from '../../../PolyForge-Stacks/shared/adlc-creative-team/index.mjs';
import { decisions, labels, ownerCopy } from '../../src/plugin/owner-language.mjs';

for (const pack of [product, creative]) test(pack.id + ' decisions and actions have owner wording', () => {
  for (const graph of pack.graphs) for (const node of graph.nodes) {
    if (node.type !== 'decision') continue;
    const ref = graph.id + '@' + graph.version + '/' + node.id;
    assert.ok([0, 1].every(i => decisions.get(node.id)?.[i]?.trim()), ref);
    for (const outcome of node.outcomes) assert.ok([0, 1].every(i => labels.get(outcome)?.[i]?.trim()), ref + '/' + outcome);
  }
});

test('translated choices keep their exact machine identifiers', () => {
  const zh = ownerCopy('zh-CN');
  assert.equal(zh.title('g4'), '确认技术设计方案');
  assert.deepEqual(zh.option({ id: 'return-to-g2' }), { id: 'return-to-g2', label: '重新确认产品需求' });
  assert.equal(zh.option({ id: 'skip' }, 'spike-route').label, '无需实验，继续推进');
  assert.equal(zh.option({ id: 'custom', label: 'Original' }).label, 'Original');
  assert.match(ownerCopy('en').effect('g1'), /does not start development/);
});
