import test from 'node:test';
import assert from 'node:assert/strict';
import { runValidationDigest } from '../../src/core/index.mjs';
import { createAdlcHostApi } from '../../../PolyForge-Stacks/shared/adlc/runtime/host-api.mjs';
import { groomingHarness, projectId, repository, people, digest } from '../helpers/grooming-harness.mjs';
import { startGrooming, auditToReviewedReport, minutesAgo } from '../helpers/grooming-flow.mjs';

test('inspect returns only the selected, persisted approval subjects and cannot decide a batch', async () => {
  const h = await groomingHarness();
  const run = await startGrooming(h);
  const api = createAdlcHostApi({ engine: h.engine, runValidationDigest });
  const inspect = fields => api.inspectGrooming({ runId: run.id, projectId, repository, ...fields });
  await assert.rejects(inspect({ projectId: 'different' }), /not found/);
  await assert.rejects(inspect({ repository: 'org/other' }), /not found/);
  assert.deepEqual(await inspect(), { runId: run.id, projectId, repository, reportDigest: null,
    authorizes: false, selectableBatches: [], approvalSubjects: {} });
  const { d, reviewed } = await auditToReviewedReport(h, run);
  const { reportDigest, selectableBatches } = await inspect();
  assert.equal(reportDigest, digest(reviewed));
  assert.deepEqual(selectableBatches, reviewed.selectableBatches);
  const [batchId] = selectableBatches;
  await d.decide('intent-route', people.le, 'remediate');
  await d.decide('select-remedies', people.owner, 'selected', { selection: { reportDigest, batchIds: [batchId] } });
  assert.deepEqual((await inspect()).approvalSubjects, {});
  await d.submit('revise-remedy', people.le, { remedy_revision: { batches: [{ batchId, revision: 'r1' }] } });
  const before = (await h.store.read()).revision;
  const result = await inspect({ approvalSubjects: { [batchId]: 'ignored' } });
  assert.equal((await h.store.read()).revision, before);
  assert.deepEqual(Object.keys(result.approvalSubjects), [batchId]);
  const subjectDigest = result.approvalSubjects[batchId];
  assert.match(subjectDigest, /^sha256:[a-f0-9]{64}$/);
  await d.decide('approve-remedy', people.pe, 'route', { batches: [{ batchId, decision: 'approve',
    reason: 'Reviewed the proposed revision', peRisk: 'low', membershipConfirmed: true, issuedAt: minutesAgo(1), subjectDigest }] });
});
