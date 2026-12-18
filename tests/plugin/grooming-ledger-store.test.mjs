import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPostgresShadowDatabase, postgresShadowAvailable } from '../helpers/postgres-shadow.mjs';
import { createGroomingLedgerStore, createGroomingReminderStore } from '../../src/plugin/grooming-ledger-store.mjs';
import { createGroomingHost } from '../../src/plugin/grooming-host.mjs';
import { postgresAuditConfig } from '../helpers/grooming-postgres-config.mjs';

const postgres = { skip: !postgresShadowAvailable && 'Set POLYFORGE_RUN_POSTGRES_TESTS=1 for PostgreSQL' };
const key = { projectId: 'project-a', repository: 'example/repo' };
const at = '2026-12-18T12:00:00.000Z';
const event = (eventId, fields = {}) => ({ eventId, at, type: 'run-link', record: { runId: eventId }, ...fields });

test('grooming ledger serializes competing writers and replays a complete batch only once', postgres, async t => {
  const { db, independentDatabase, companyId } = await createPostgresShadowDatabase(t, { full: true });
  const clients = [db, independentDatabase()].map(createGroomingLedgerStore);
  const race = await Promise.allSettled(clients.map((client, i) =>
    client.append(companyId, key, [event('start-' + i), event('finish-' + i)], 0)));
  const winner = race.findIndex(r => r.status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(race[1 - winner].reason?.code, 'ledger_revision_conflict');
  const store = clients[0];
  const snapshot = await store.read(companyId, key);
  assert.deepEqual(snapshot.events.map(e => e.eventId), ['start-' + winner, 'finish-' + winner]);
  const replay = snapshot.events.map(e => ({ ...e, at: '2026-12-19T00:00:00Z' }));
  assert.deepEqual(await store.append(companyId, key, replay, 0), { revision: 2, appended: [] });
  await assert.rejects(store.append(companyId, key, [event('partial'), { ...replay[1], record: {} }], 2),
    { code: 'ledger_event_conflict' });
  await assert.rejects(store.append(companyId, key, [replay[0], event('partial')], 0),
    { code: 'ledger_revision_conflict' });
  await assert.rejects(store.append(companyId, key, [event('partial'),
    event('missing', { type: 'handoff-receipt', workRef: 'absent', receipt: {} })]), /unknown handoff/i);
  assert.deepEqual(await clients[1].read(companyId, key), snapshot);
  await Promise.all(clients.map((client, i) => client.append(companyId, key, [event('next-' + i)])));
  const updated = await store.read(companyId, key);
  assert.deepEqual(updated.events.map(e => e.revision), [1, 2, 3, 4]);
  assert.deepEqual(updated.events.slice(2).map(e => e.eventId).sort(), ['next-0', 'next-1']);
});

test('a restored revision-zero ledger accepts exactly one first writer', postgres, async t => {
  const { db, independentDatabase, companyId, sql, namespace } = await createPostgresShadowDatabase(t, { full: true });
  const digest = 'sha256:' + createHash('sha256').update('[]').digest('hex');
  await sql.unsafe(`INSERT INTO ${namespace}.grooming_ledgers
    (company_id, project_id, repository, revision, events, events_digest) VALUES ($1,$2,$3,0,'[]',$4)`,
    [companyId, key.projectId, key.repository, digest]);
  const race = await Promise.allSettled([db, independentDatabase()].map((client, i) =>
    createGroomingLedgerStore(client).append(companyId, key, [event('first-' + i)], 0)));
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(race.find(r => r.status === 'rejected').reason.code, 'ledger_revision_conflict');
  assert.equal((await createGroomingLedgerStore(db).read(companyId, key)).revision, 1);
});

test('grooming PR provenance spans projects within one company and fails closed on damaged evidence', postgres, async t => {
  const { db, companyId, otherCompanyId, sql, namespace } = await createPostgresShadowDatabase(t, { full: true });
  const store = createGroomingLedgerStore(db);
  const other = { ...key, projectId: 'project-b' };
  const workRef = 'handoff:1';
  const binding = { repository: key.repository, pullNumber: 37, workRef, boundByRun: 'verified-run' };
  await store.append(companyId, key, [event('audit')]);
  await store.append(otherCompanyId, other, [event('other')]);
  await store.append(companyId, other, [
    event('handoff', { type: 'handoff', workRef, record: { workItem: { runId: 'source' } } }),
    event('receipt', { type: 'handoff-receipt', workRef, receipt: { runId: 'received' } }),
    event('pr', { type: 'pr-binding', record: binding }),
  ]);
  assert.deepEqual(await store.keys(companyId), [key, other]);
  assert.deepEqual(await store.keys(otherCompanyId), [other]);
  assert.deepEqual(new Set(await store.companies()), new Set([companyId, otherCompanyId]));
  const pr = { repository: 'Example/Repo', pullNumber: 37 };
  assert.deepEqual(await store.handoffReferences(otherCompanyId, pr), []);
  assert.deepEqual(await store.handoffReferences(companyId, { ...pr, pullNumber: 38 }), []);
  assert.deepEqual(await store.handoffReferences(companyId, pr), [{ ...other, eventId: 'pr', workRef, binding }]);
  const refs = await store.handoffReferences(companyId, { runIds: ['source', 'received', 'verified-run'] });
  assert.deepEqual(refs.map(r => r.eventId), ['handoff', 'receipt', 'pr']);
  await sql.unsafe(`UPDATE ${namespace}.grooming_ledgers SET events_digest=$1 WHERE company_id=$2 AND project_id=$3`,
    ['sha256:' + '0'.repeat(64), companyId, other.projectId]);
  await assert.rejects(store.read(companyId, other), /digest mismatch/);
  await assert.rejects(store.handoffReferences(companyId, pr), /digest mismatch/);
  assert.equal((await store.read(otherCompanyId, other)).revision, 1);
});

test('only one grooming reminder worker claims a due date and a failed delivery can retry after an hour', postgres, async t => {
  const { db, independentDatabase, companyId, sql, namespace } = await createPostgresShadowDatabase(t, { full: true });
  const workers = [db, independentDatabase()].map(createGroomingReminderStore);
  const due = { dueKey: 'W-01:2027-01-17', kind: 'observation' };
  const compete = () => Promise.all(workers.map(worker => worker.claim(companyId, key, due)));
  const first = await compete();
  assert.equal(first.filter(Boolean).length, 1);
  await workers[first.indexOf(true)].finish(companyId, key, due.dueKey, { state: 'unroutable' });
  assert.deepEqual(await compete(), [false, false]);
  const age = () => sql.unsafe(`UPDATE ${namespace}.grooming_reminders SET updated_at=now() - interval '61 minutes'`);
  await age();
  const retry = await compete();
  assert.equal(retry.filter(Boolean).length, 1);
  await workers[retry.indexOf(true)].finish(companyId, key, due.dueKey, { state: 'sent', issueId: 'issue-a' });
  // A late error handler cannot turn an acknowledged notification back into a retry.
  await workers[0].finish(companyId, key, due.dueKey, { state: 'unroutable' });
  await age();
  assert.deepEqual(await compete(), [false, false]);
  const [row] = await workers[0].list(companyId, key);
  assert.equal(row.state, 'sent');
  assert.equal(row.issue_id, 'issue-a');
  assert.equal(await workers[1].claim(companyId, key, { ...due, dueKey: 'W-01:2027-02-16' }), true);
});

test('concurrent Graph due jobs route architecture offers and scoped observation reminders once across restarts', postgres, async t => {
  const { db, independentDatabase, companyId } = await createPostgresShadowDatabase(t, { full: true });
  const store = createGroomingLedgerStore(db);
  const runs = {
    design: { id: 'design', graph: { id: 'architecture-improvement' }, input: { paperclipIssueId: 'architecture' } },
    audit: { id: 'audit', graph: { id: 'codebase-grooming' }, input: { paperclipIssueId: 'review', grooming_request: key } },
  };
  const offer = { offerId: 'offer-a', architectureRunId: 'design', createdAt: at, status: 'pending' };
  const nextReviewAt = '2027-01-17T12:00:00.000Z';
  await store.append(companyId, key, [
    event('offer', { type: 'architecture-offer', offer }),
    event('watch', { type: 'observation', symbolId: 'candidate', record: { status: 'observing', nextReviewAt } }),
    event('cancel', { type: 'observation', symbolId: 'active', record: { status: 'cancelled', nextReviewAt } }),
  ]);
  const comments = [];
  const issues = { createComment: async (issue, body, company) => comments.push({ issue, body, company }) };
  const job = (database, time, config = postgresAuditConfig(companyId)) => createGroomingHost({
    host: { db: database, issues, config: { get: async () => config } },
    now: () => time, getStore: () => ({ read: async () => ({ runs }) }),
  });
  await job(db, nextReviewAt, {}).tick();
  assert.deepEqual(comments, []);
  await job(db, at).remindDue(companyId);
  assert.deepEqual(comments.map(c => c.issue), ['architecture']);
  assert.match(comments[0].body, /offer-a/);
  await Promise.all([db, independentDatabase()].map(database => job(database, nextReviewAt).remindDue(companyId)));
  await job(independentDatabase(), nextReviewAt).tick();
  assert.deepEqual(comments.map(c => [c.company, c.issue]), [[companyId, 'architecture'], [companyId, 'review']]);
  assert.match(comments[1].body, /candidate/);
  assert.equal((await store.read(companyId, key)).revision, 3);
});
