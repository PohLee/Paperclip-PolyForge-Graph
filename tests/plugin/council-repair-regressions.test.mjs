import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewIndependenceCheck } from '../../src/plugin/seat-independence.mjs';
import { efficiencyView } from '../../src/plugin/ui-efficiency.mjs';
import { buildReport } from '../../../PolyForge-Stacks/shared/adlc/efficiency/reports.mjs';

test('Graph requires distinct trusted agents, executions and isolated sessions for the current reviewer', async () => {
  const receipts = ['a','b','c'].map((seat,i) => ({ seat, agentId:`agent${i}`, executionId:`run${i}`, sessionId:`session${i}`, isolationEvidence:'host-evidence', executed:{state:'verified',source:'harness-receipt',ref:`m${i}`,provider:`p${i}`,family:`f${i}`,version:'1'} }));
  const declarations = [{name:'a',minSeats:3,judgeVendorNotIn:['b']}];
  const capabilities = { executedModelReceipt: true };
  const verification = { executionReceiptsVerified: true, currentExecution: { agentId:'agent0', executionId:'run0' } };
  let team = { receipts, declarations, capabilities, ...verification, authorAgentId:'author' };
  const check = createReviewIndependenceCheck({loadTeam: async () => team});
  const context = { verifiedExecution: { agentId:'agent0', executionId:'run0' } };
  assert.equal(await check({agentId:'agent0', executionId:'run0'}), false);
  team.executionReceiptsVerified = false;
  assert.equal(await check(context), false);
  team.executionReceiptsVerified = true;
  assert.equal(await check(context), true);
  assert.equal(await check({verifiedExecution:{agentId:'unrelated', executionId:'elsewhere'}}), false);
  team = structuredClone({ receipts, declarations, capabilities, ...verification, authorAgentId:'author' });
  for (const receipt of team.receipts) Object.assign(receipt, { agentId:'same', executionId:'same', sessionId:'same' });
  assert.equal(await check({verifiedExecution:{agentId:'unrelated', executionId:'elsewhere'}}), false);
  team = structuredClone({ receipts, declarations, capabilities, ...verification, authorAgentId:'author' });
  team.capabilities.executedModelReceipt = false;
  assert.equal(await check(context), false);
  for (const key of ['agentId','executionId','sessionId']) {
    team = structuredClone({ receipts, declarations, capabilities, ...verification, authorAgentId:'author' });
    team.receipts[1][key] = team.receipts[0][key];
    assert.equal(await check(context), false, key);
  }
  team = structuredClone({ receipts, declarations, capabilities, ...verification, authorAgentId:'agent1' });
  assert.equal(await check(context), false);
  team = structuredClone({ receipts, declarations, capabilities, ...verification, authorAgentId:'author' });
  delete team.receipts[1].isolationEvidence;
  assert.equal(await check(context), false);
  team = structuredClone({ receipts, declarations, capabilities, ...verification, authorAgentId:'author' });
  team.receipts[1].executed = team.receipts[0].executed;
  assert.equal(await check(context), false);
});
test('Graph renders the real report scalars and safe coverage', () => {
  const scope={companyId:'c',projectId:'p'};
  const report=buildReport({scope,attempts:[{scope,attemptId:'a',ticketId:'t'}],tickets:[{scope,ticketId:'t',verified:true,integrated:true}],events:[{scope,type:'cost.recorded',body:{costKey:'u',attemptId:'a',unit:'tokens',amount:100,trusted:true}}]});
  const view=efficiencyView(report,scope);
  assert.equal(view.metrics.directMedian,100); assert.equal(view.denominators.completedTickets,1);
  assert.equal(efficiencyView(report,{companyId:'c',projectId:'other'}),null);
});
