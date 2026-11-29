import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { implementationServices } from '../../src/plugin/adlc-implementation.mjs';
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

test('choosing Paperclip for a project never falls back to a company verifier credential', async () => {
  const host = { config: { get: async () => ({ githubApp: app, adlcProjects: { p: { ...project, githubAccess: 'paperclip' } } }) },
    secrets: { resolve: () => assert.fail('Unexpected credential lookup') }, http: { fetch: () => assert.fail('Unexpected GitHub request') } };
  await assert.rejects(implementationServices(host, { companyId, run }).inspectCorrectionPull(pr), /does not expose project GitHub API/);
});

function inspector() {
  const observation = { appId: project.evidenceAppId, redResult: 'failure', changed: [fixPath], replayHead: head };
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const host = { db: { namespace: 'plugin_test' }, secrets: { resolve: async () => privateKey.export({ type: 'pkcs8', format: 'pem' }) },
    config: { get: async () => ({ githubApp: app, adlcProjects: { p: project } }) }, http: { fetch: async (url, options) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/access_tokens')) {
        assert.deepEqual(JSON.parse(options.body), { repository_ids: [42], permissions: githubInspectionPermissions });
        return Response.json({ token: 'test-installation', repositories: [{ id: 42 }], permissions: githubInspectionPermissions,
          expires_at: new Date(Date.now() + 3600000).toISOString() });
      }
      assert.equal(options.method, 'GET');
      assert.ok(pathname.startsWith('/repositories/42/'));
      const path = pathname.slice('/repositories/42/'.length);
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
          { ...common, name: 'defect', conclusion: sha === red ? observation.redResult : 'success' },
          { ...common, name: 'replay', conclusion: 'success', output: { summary: JSON.stringify({
            headSha: observation.replayHead, touchesGovernance: false, historicalChecks: [{ result: 'fail' }],
          }) } },
        ] });
      }
      throw new Error('Unexpected test request');
    } } };
  return { observation, services: implementationServices(host, { run, companyId }) };
}

test('bug fix proof binds failed and passing trusted checks to the actual commits and immutable test paths', async () => {
  const { services, observation } = inspector();
  const input = { pr, red: { redCommit: red, testPaths: [testPath], checkName: 'defect' }, proof: { changedPaths: [fixPath] } };
  await services.inspectDefectFix(input);
  observation.redResult = 'success';
  await assert.rejects(services.inspectDefectFix(input), /trusted CI result/);
  observation.redResult = 'failure';
  observation.changed.push(testPath);
  await assert.rejects(services.inspectDefectFix(input), /red-test proof/);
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
    assert.deepEqual(args, [companyId, run.id, 'lead', 'p', 'build-tickets']);
    return rows;
  } } }, { run, companyId });
  const assignment = { id: 'T1', assignee: 'dev', executionId: 'execution' };
  const confirm = assignments => services.confirmDeveloperExecutions({ nodeId: 'build-tickets', actor: { id: 'lead' }, assignments });
  await confirm([assignment]);
  await assert.rejects(confirm([assignment, assignment]), /assigned child/);
  await assert.rejects(confirm([{ ...assignment, assignee: 'unknown' }]), /assigned child/);
});
