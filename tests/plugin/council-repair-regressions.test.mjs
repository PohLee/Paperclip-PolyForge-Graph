import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewIndependenceCheck } from '../../src/plugin/seat-independence.mjs';
import { efficiencyView } from '../../src/plugin/ui-efficiency.mjs';
import { buildReport } from '../../../PolyForge-Stacks/shared/adlc/efficiency/reports.mjs';

test('Graph uses the real kernel to require a complete independent executed team', async () => {
  const receipts = ['a','b','c'].map((seat,i) => ({seat,executed:{state:'verified',ref:`m${i}`,provider:`p${i}`,family:`f${i}`,version:'1'}}));
  const declarations = [{name:'a',minSeats:3,judgeVendorNotIn:['b']}];
  const check = createReviewIndependenceCheck({loadTeam: async context => ({receipts:context, declarations})});
  assert.equal(await check(receipts),true);
  assert.equal(await check(receipts.slice(0,2)),false);
  const duplicate=structuredClone(receipts); duplicate[1].executed=duplicate[0].executed;
  assert.equal(await check(duplicate),false);
});
test('Graph renders the real report scalars and safe coverage', () => {
  const scope={companyId:'c',projectId:'p'};
  const report=buildReport({scope,attempts:[{scope,attemptId:'a',ticketId:'t'}],tickets:[{scope,ticketId:'t',verified:true,integrated:true}],events:[{scope,type:'cost.recorded',body:{costKey:'u',attemptId:'a',unit:'tokens',amount:100,trusted:true}}]});
  const view=efficiencyView(report,scope);
  assert.equal(view.metrics.directMedian,100); assert.equal(view.denominators.completedTickets,1);
  assert.equal(efficiencyView(report,{companyId:'c',projectId:'other'}),null);
});
