import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { dispatchExecutionFinished } from '../../src/plugin/store.mjs';
import { implementationServices } from '../../src/plugin/adlc-implementation.mjs';
import { createPostgresShadowDatabase, postgresShadowAvailable } from '../helpers/postgres-shadow.mjs';
import { validatePluginRuntimeQuery, graphCoreReadTables } from '../helpers/paperclip-sql-validator.mjs';
import { githubInspectionPermissions } from '../../src/plugin/github-installation-token.mjs';

const base = 'a'.repeat(40), red = 'b'.repeat(40), head = 'c'.repeat(40);
const testPath = 'test/issue.test.js', fixPath = 'src/issue.js';
const pr = { repository: 'example/test', pullNumber: 7, headSha: head };
const companyId = 'company';
const run = { id: 'run', packId: 'adlc', input: { projectId: 'p', paperclipCompanyId: companyId } };
const project = { repository: pr.repository, githubRepositoryId: 42, evidenceAppId: 18,
  defectCheck: 'defect', correctionReplayCheck: 'replay' };
const app = { appId: 11, installationId: 12,
  privateKeyRef: { type: 'secret_ref', secretId: '12345678-1234-1234-1234-123456789abc' } };

test('council publication transport scopes its write token and operations to the configured project PR', async () => {
  const { privateKey } = generateKeyPairSync('rsa', {modulusLength:2048});
  const requests = [];
  const host = { config:{get:async()=>({adlcProjects:{p:project},githubApp:app})},
    secrets:{resolve:async()=>privateKey.export({format:'pem',type:'pkcs8'})},http:{fetch:async(url,request)=>{
      const body = request.body && JSON.parse(request.body);
      if (url.endsWith('/access_tokens')) {
        assert.deepEqual(body,{repository_ids:[42],permissions:{pull_requests:'write'}});
        return Response.json({token:'test',expires_at:new Date(Date.now()+3600000).toISOString()});
      }
      requests.push({url,method:request.method}); return Response.json({id:31});
    }} };
  const fixture = graph => implementationServices(host,{companyId,run:{...run,graph}});
  await assert.rejects(fixture({id:'implementation',version:'0.1.13'}).codeCouncilRequest(pr),/Configure/);
  const service = fixture({id:'implementation',version:'0.1.14'});
  await assert.rejects(service.codeCouncilRequest({...pr,repository:'other/repo'}),/Configure/);
  const request = await service.codeCouncilRequest(pr);
  assert.deepEqual(await request('POST','/reviews',{commit_id:head,body:'council report'}),{id:31});
  await assert.rejects(request('POST','/reviews/31/events',{event:'APPROVE'}),/Unknown/);
  await assert.rejects(request('GET','/../../issues'),/Unknown/);
  assert.deepEqual(requests,[{url:'https://api.github.com/repositories/42/pulls/7/reviews',method:'POST'}]);
  host.config.get = async () => ({ adlcProjects: { p: { ...project, githubAccess: 'paperclip' } }, githubApp: app });
  await assert.rejects(service.codeCouncilRequest(pr), /Configure/);
});

test('PostgreSQL binds council model and developer evidence to their dispatched agents and issues',
  { skip: !postgresShadowAvailable }, async t => {
    const { sql, namespace, companyId } = await createPostgresShadowDatabase(t, { full: true });
    const [lead, dev, execution, childExecution, parentIssue, childIssue, project] = Array.from({ length: 7 }, () => randomUUID());
    await sql.unsafe(`ALTER TABLE ${namespace}.issues ADD parent_id uuid, ADD company_id uuid, ADD assignee_agent_id uuid,
      ADD project_id uuid, ADD status text, ADD title text`);
    await sql.unsafe(`CREATE TABLE ${namespace}.heartbeat_runs (id uuid PRIMARY KEY, agent_id uuid, company_id uuid,
      issue_id uuid, status text, finished_at timestamptz, context_snapshot jsonb, runner_profile_json jsonb,
      created_at timestamptz NOT NULL DEFAULT now() + interval '1 minute')`);
    await sql.unsafe(`INSERT INTO ${namespace}.agents VALUES ($1), ($2)`, [lead, dev]);
    await sql.unsafe(`INSERT INTO ${namespace}.issues(id, parent_id, company_id, assignee_agent_id, project_id, status, title)
      VALUES ($1,null,$3,$4,$6,'in_progress','Build'),($2,$1,$3,$5,$6,'done','[T1] Add report')`,
      [parentIssue, childIssue, companyId, lead, dev, project]);
    await sql.unsafe(`INSERT INTO ${namespace}.heartbeat_runs (id,agent_id,company_id,issue_id,status,runner_profile_json)
      VALUES ($1,$2,$3,$4,'running','{"nativeExecutionInput":{"provider":{"model":"configured"}}}'),
      ($5,$6,$3,$7,'succeeded',null)`, [execution, lead, companyId, parentIssue, childExecution, dev, childIssue]);
    await sql.unsafe(`INSERT INTO ${namespace}.graph_dispatch(company_id,graph_run_id,node_id,attempt,phase,issue_id,agent_id,agent_run_id,state)
      VALUES ($1,'run','build',1,'work',$2,$3,$4,'woken')`, [companyId, parentIssue, lead, execution]);
    const db = { namespace, query(statement, parameters) {
      validatePluginRuntimeQuery(statement, namespace, graphCoreReadTables);
      return sql.unsafe(statement.replaceAll('public.heartbeat_runs', namespace + '.heartbeat_runs')
        .replaceAll('public.issues', namespace + '.issues'), parameters);
    } };
    assert.equal(await dispatchExecutionFinished(db, companyId, lead, execution), false);
    await sql.unsafe(`UPDATE ${namespace}.heartbeat_runs SET finished_at=now() WHERE id=$1`, [childExecution]);
    assert.equal(await dispatchExecutionFinished(db, companyId, dev, childExecution), true);
    assert.equal(await dispatchExecutionFinished(db, companyId, lead, childExecution), false);
    assert.equal(await dispatchExecutionFinished(db, randomUUID(), dev, childExecution), false);
    const scoped = { ...run, input: { projectId: project }, nodeStates: { build: { status: 'pending', attempts: [] } } };
    const seat = { type: 'model-seat-dispatch', nodeId: 'build', actor: { kind: 'system' }, evidence: [{ attempt: 1,
      selection: { agentId: lead, name: 'build', requested: { model: 'configured' }, vendor: 'vendor' } }] };
    const services = implementationServices({ db }, { companyId, run: scoped }, async () => ({ engine: { listDecisions: () => [seat] } }));
    assert.deepEqual(await services.getCouncilExecution({ nodeId: 'build', actor: { id: lead, executionId: execution } }),
      { model: 'configured', vendor: 'vendor' });
    assert.deepEqual(await services.getExecutionModelProfile(execution), { id: 'configured', model: 'configured' });
    await services.confirmDeveloperExecutions({ nodeId: 'build', actor: { id: lead },
      assignments: [{ id: 'T1', assignee: dev, executionId: childExecution }] });
    // A reworked build gets a new dispatch; earlier child work is not its evidence.
    const reworked = implementationServices({ db }, { companyId, run: { ...scoped,
      nodeStates: { build: { status: 'pending', attempts: [{}] } } } }, async () => ({}));
    await assert.rejects(reworked.confirmDeveloperExecutions({ nodeId: 'build', actor: { id: lead },
      assignments: [{ id: 'T1', assignee: dev, executionId: childExecution }] }), /requires its assigned child issue/);
    await sql.unsafe(`UPDATE ${namespace}.heartbeat_runs SET created_at=now() - interval '1 day' WHERE id=$1`, [childExecution]);
    await assert.rejects(services.confirmDeveloperExecutions({ nodeId: 'build', actor: { id: lead },
      assignments: [{ id: 'T1', assignee: dev, executionId: childExecution }] }), /requires its assigned child issue/);
    assert.equal(await services.getExecutionModelProfile(childExecution), null);
  });

test('product council authenticates the dispatched execution and the two current document bodies', async () => {
  const nodeId = 'product-council-value';
  const actor = { id: 'po', executionId: 'heartbeat' };
  const scoped = { ...run, input: { ...run.input, paperclipIssueId: 'root' },
    nodeStates: { [nodeId]: { status: 'pending', attempts: [] } } };
  let model = 'configured';
  const host = { db: { namespace: 'plugin_test', query(sql, params) {
    assert.match(sql, /d\.attempt=\$4/);
    assert.deepEqual(params, [companyId, run.id, nodeId, 1, 'heartbeat', 'po']);
    return [{ model }];
  } }, issues: { documents: { get(issueId, key, company) {
    assert.deepEqual([issueId, company], ['root', companyId]);
    return { body: key, latestRevisionId: key + '-revision' };
  } } } };
  const dispatch = { type: 'model-seat-dispatch', nodeId, actor: { kind: 'system' }, evidence: [{ attempt: 1,
    selection: { agentId: actor.id, name: nodeId, requested: { model }, vendor: 'vendor' } }] };
  const services = implementationServices(host, { companyId, run: scoped }, async () => ({ engine: { listDecisions: () => [dispatch] } }));
  assert.deepEqual(await services.getCouncilExecution({ nodeId, actor }), { model, vendor: 'vendor' });
  scoped.nodeStates[nodeId] = { status: 'completed', attempts: [{ actor }] };
  assert.deepEqual(await services.getCouncilExecution({ nodeId, actor }), { model, vendor: 'vendor' });
  const identity = { family: 'astra', version: '6.2' };
  Object.assign(dispatch.evidence[0].selection, { identity, diversity: 'family-or-version' });
  assert.deepEqual(await services.getCouncilExecution({ nodeId, actor }), { model, vendor: 'vendor', identity, diversity: 'family-or-version' });
  model = 'different-runtime-model';
  assert.equal(await services.getCouncilExecution({ nodeId, actor }), null);
  const documents = ['prd', 'acceptance.feature'].map(key => ({ key, revisionId: key + '-revision',
    digest: createHash('sha256').update(key).digest('hex') }));
  await services.confirmProductDocuments(documents);
  documents[1].digest = '0'.repeat(64);
  await assert.rejects(services.confirmProductDocuments(documents), /document changed/);
});

test('choosing Paperclip for a project never falls back to a company verifier credential', async () => {
  const host = { config: { get: async () => ({ githubApp: app, adlcProjects: { p: { ...project, githubAccess: 'paperclip' } } }) },
    secrets: { resolve: () => assert.fail('Unexpected credential lookup') }, http: { fetch: () => assert.fail('Unexpected GitHub request') } };
  await assert.rejects(implementationServices(host, { companyId, run }).inspectCorrectionPull(pr), /does not expose project GitHub API/);
});

function inspector(options = {}) {
  const observation = { appId: project.evidenceAppId, redResult: 'failure', changed: [fixPath], replayHead: head };
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const host = { db: { namespace: 'plugin_test' }, secrets: { resolve: async () => privateKey.export({ type: 'pkcs8', format: 'pem' }) },
    config: { get: async () => ({ githubApp: app, adlcProjects: { p: { ...project, ...options } } }) }, http: { fetch: async (url, options) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/access_tokens')) {
        assert.deepEqual(JSON.parse(options.body), { repository_ids: [42], permissions: githubInspectionPermissions });
        return Response.json({ token: 'test-installation', repositories: [{ id: 42 }], permissions: githubInspectionPermissions,
          expires_at: new Date(Date.now() + 3600000).toISOString() });
      }
      assert.equal(options.method, 'GET');
      assert.ok(pathname.startsWith('/repositories/42/'));
      const path = pathname.slice('/repositories/42/'.length);
      if (observation.readinessResponses?.has(path)) return Response.json(observation.readinessResponses.get(path));
      if (path === 'git/ref/heads/main') return Response.json({ object: { sha: base } });
      if (path === 'pulls/7') return Response.json({ state: 'open', head: { sha: head }, changed_files: 2, user: { login: 'author' },
        base: { ref: 'main', sha: base, repo: { full_name: pr.repository } } });
      if (path.startsWith('compare/')) {
        const [left, right] = path.slice(8).split('...');
        const names = left === red ? observation.changed : right === head ? [fixPath, testPath] : [testPath];
        return Response.json({ merge_base_commit: { sha: left }, files: names.map(filename => ({ filename, status: 'modified' })) });
      }
      if (path === 'git/commits/' + red) return Response.json({ sha: red, parents: [{ sha: base }] });
      if (path.startsWith('git/trees/')) return Response.json({ truncated: false,
        tree: [testPath, fixPath].map(path => ({ path, type: 'blob', mode: '100644', sha: head })) });
      if (path.endsWith('/check-runs')) {
        const sha = path.split('/')[1];
        const common = { head_sha: sha, app: { id: observation.appId }, status: 'completed' };
        return Response.json({ total_count: 2, check_runs: [
          { ...common, id: 123, name: 'defect', conclusion: sha === red ? observation.redResult : 'success',
            output: { summary: observation.summaries?.[sha] } },
          { ...common, name: 'replay', conclusion: 'success', output: { summary: JSON.stringify({
            headSha: observation.replayHead, touchesGovernance: false, historicalChecks: [{ result: 'fail' }],
          }) } },
        ] });
      }
      throw new Error('Unexpected test request');
    } } };
  return { observation, services: implementationServices(host, { run, companyId }) };
}

test('readiness verifies the catalog and evidence bytes in the configured repository commit', async () => {
  const { services, observation } = inspector();
  const tree = [], responses = new Map();
  function file(path, contents) {
    const bytes = Buffer.from(contents);
    const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    tree.push({ path, type: 'blob', mode: '100644', sha });
    responses.set('git/blobs/' + sha, { sha, encoding: 'base64', size: bytes.length, content: bytes.toString('base64') });
    return { path, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
  const entries = [{ id: 'tenant', evidence: [file('schema.sql','create table tenant (id int);')] }];
  const snapshot = { baseCommit: base, entries, catalog: file('catalog.json',JSON.stringify({ entries })) };
  responses.set('git/commits/' + base, { sha: base, tree: { sha: head } });
  responses.set('git/trees/' + head, { sha: head, truncated: false, tree });
  observation.readinessResponses = responses;
  await services.verifyReadinessInventory(snapshot);
  await assert.rejects(services.verifyReadinessInventory({ ...snapshot, entries: [] }), /committed catalog/);
  await assert.rejects(services.verifyReadinessInventory({ ...snapshot, catalog: { ...snapshot.catalog, sha256: '0'.repeat(64) } }), /digest differs/);
  tree[0].mode = '120000';
  await assert.rejects(services.verifyReadinessInventory(snapshot), /regular readiness file/);
});

test('bug fix proof binds failed and passing trusted checks to the actual commits and immutable test paths', async () => {
  const { services, observation } = inspector();
  const input = { pr, red: { redCommit: red, testPaths: [testPath], checkName: 'defect' }, proof: { changedPaths: [fixPath] } };
  assert.equal(await services.inspectDefectFix(input), undefined);
  observation.redResult = 'success';
  await assert.rejects(services.inspectDefectFix(input), /trusted CI result/);
  observation.redResult = 'failure';
  observation.changed.push(testPath);
  await assert.rejects(services.inspectDefectFix(input), /red-test proof/);
});

test('defect case evidence is advisory and bound to both publisher checks and their assertion', async () => {
  const { services, observation } = inspector({ defectCaseEvidence: true });
  const input = { pr, red: { redCommit: red, testPaths: [testPath], checkName: 'defect' },
    proof: { testPaths: [testPath], changedPaths: [fixPath], redCommit: red,
      bddId: {}, defectAcceptanceId: 'DEFECT-1', violatedCommitment: 'export completes', redTest: testPath } };
  const report = { acceptanceId: 'DEFECT-1', caseId: 'export-large', assertion: 'export completes',
    checkName: 'defect', executed: true };
  const green = { ...report, headSha: head, result: 'passed' };
  observation.summaries = { [red]: JSON.stringify({ ...report, headSha: red, result: 'failed' }), [head]: JSON.stringify(green) };
  const result = await services.inspectDefectFix(input);
  assert.deepEqual([result.status, result.source, result.assertion, result.redCommit, result.headSha],
    ['matched', 'github-check', report.assertion, red, head]);
  for (const change of [{ caseId: 'another' }, { assertion: 'another' }, { executed: false },
    { headSha: red }, { result: 'skipped' }, { acceptanceId: 'other' }, { checkName: 'other' }]) {
    observation.summaries[head] = JSON.stringify({ ...green, ...change });
    const review = await services.inspectDefectFix(input);
    assert.deepEqual([review.status, review.acceptanceId, review.advisory], ['unverified', 'DEFECT-1', true]);
  }
  observation.summaries[head] = 'ordinary human-readable CI output';
  assert.equal((await services.inspectDefectFix(input)).status, 'unverified');
  observation.redResult = 'success';
  await assert.rejects(services.inspectDefectFix(input), /trusted CI result/);
});

test('compatibility proof must be the named successful check on the exact head from the project CI app', async () => {
  const { services, observation } = inspector();
  const proof = { checkName: 'defect', receiptRef: 'github-check:123' };
  await services.confirmCompatibilityCheck(pr, proof);
  await assert.rejects(services.confirmCompatibilityCheck(pr, { ...proof, receiptRef: 'github-check:45' }), /receipt differs/);
  await assert.rejects(services.confirmCompatibilityCheck({ ...pr, headSha: red }, proof), /trusted CI result/);
  observation.appId++;
  await assert.rejects(services.confirmCompatibilityCheck(pr, proof), /trusted CI result/);
});

test('correction replay requires the configured CI App and exact pull head', async () => {
  const { services, observation } = inspector();
  assert.deepEqual((await services.inspectCorrectionPull(pr)).historicalChecks, [{ result: 'fail' }]);
  observation.appId++;
  await assert.rejects(services.inspectCorrectionPull(pr), /trusted CI result/);
  observation.appId--;
  observation.replayHead = base;
  await assert.rejects(services.inspectCorrectionPull(pr), /Invalid replay receipt/);
});

test('the stock host matches ticket or spike executions to assigned developers and distinct child issues', async () => {
  const rows = [{ execution_id: 'execution', agent_id: 'dev', issue_id: 'issue', title: '[T1] Handle a retry' }];
  const services = implementationServices({ db: { namespace: 'plugin_test', query: async (_, args) => {
    assert.deepEqual(args, [companyId, run.id, 'lead', 'p', 'build-tickets', 1]);
    return rows;
  } } }, { run: { ...run, nodeStates: { 'build-tickets': { status: 'pending', attempts: [] } } }, companyId });
  const assignment = { id: 'T1', assignee: 'dev', executionId: 'execution' };
  const confirm = assignments => services.confirmDeveloperExecutions({ nodeId: 'build-tickets', actor: { id: 'lead' }, assignments });
  await confirm([assignment]);
  await assert.rejects(confirm([assignment, assignment]), /assigned child/);
  await assert.rejects(confirm([{ ...assignment, assignee: 'unknown' }]), /assigned child/);
});
