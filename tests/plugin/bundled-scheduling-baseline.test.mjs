import test from 'node:test';
import assert from 'node:assert/strict';
import { schedulingKernel } from '../../dist/trusted-pack-adapters.mjs';
import { pack } from '../../../PolyForge-Stacks/shared/adlc/index.mjs';
import { spawnSync } from 'node:child_process';

test('the distributed Graph adapter carries its immutable scheduling baseline', () => {
  const graph=pack.graphs.find(g=>g.id==='implementation' && g.version==='0.2.0');
  const pin={packId:pack.id,packVersion:pack.version,graphId:graph.id,graphVersion:graph.version,graphDigest:schedulingKernel.sha256(graph)};
  const result=schedulingKernel.resolveBaseline({pin});
  assert.equal(result.status,'resolved',JSON.stringify(result));
  assert.equal(result.baseline.graphVersion,'0.1.14');
  assert.equal(result.commit,'bbffde3');
});

test('the integrity-checked worker ships private decision export factories without enabling a route', () => {
  const url=new URL('../../dist/worker.js',import.meta.url).href;
  const result=spawnSync(process.execPath,['--input-type=module','-e',
    'const component=await import(process.argv[1]); process.stdout.write(JSON.stringify([typeof component.createGraphDecisionExports,typeof component.createGraphContinuityHost])); process.exit(0);',url],
    {encoding:'utf8',timeout:15000,windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),['function','function']);
});

test('the shipped scheduling adapter enforces typed write-boundary evidence', () => {
  assert.equal(schedulingKernel.validWriteBoundaryEvidence({boundaries:{length:1},combinedCheck:'joint'}),false);
  assert.equal(schedulingKernel.validWriteBoundaryEvidence({boundaries:new Array(1),combinedCheck:'joint'}),false);
  assert.equal(schedulingKernel.validWriteBoundaryEvidence({boundaries:['approved-ref'],combinedCheck:'joint'}),true);
  assert.equal(schedulingKernel.validActiveTickets([{id:'other',writes:new Array(1)}]),false);
  assert.equal(schedulingKernel.validActiveTickets(new Array(1)),false);
  assert.equal(schedulingKernel.validActiveTickets([{id:'other',writes:[]}]),true);
});
