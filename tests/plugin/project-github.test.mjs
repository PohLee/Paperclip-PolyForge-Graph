import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubWorkspaceRepository, projectGitHubAccess } from '../../src/plugin/project-github.mjs';
import { githubAppConfigErrors } from '../../src/plugin/github-app-config.mjs';

test('project GitHub targets come only from the project-scoped primary workspace', async () => {
  let workspace = { id: 'w', projectId: 'p', repoUrl: 'https://github.com/Example/Test.git' };
  const host = { projects: { getPrimaryWorkspace: async (...args) => {
    assert.deepEqual(args, ['p', 'c']);
    return workspace;
  } } };
  const target = config => projectGitHubAccess(host, 'c', 'p', config);
  assert.deepEqual(await target({}), { mode: 'paperclip', workspaceId: 'w', repository: 'Example/Test' });
  const config = { githubApp: {}, adlcProjects: { p: { githubAccess: 'paperclip', repository: 'example/test' } } };
  assert.equal((await target(config)).repository, 'Example/Test');
  assert.deepEqual(await target({ githubApp: {} }), { mode: 'github-app' });
  workspace = { ...workspace, projectId: 'other' };
  assert.equal((await target(config)).reason, 'project-repository-mismatch');
  workspace = { ...workspace, projectId: 'p', repoUrl: 'https://github.com/Example/Retargeted' };
  assert.equal((await target(config)).repository, null);
});

test('workspace parsing omits credentials, foreign hosts and ambiguous repository paths', () => {
  for (const remote of ['git@github.com:owner/repo.git', 'ssh://git@github.com/owner/repo/', 'https://github.com/owner/repo']) {
    assert.equal(githubWorkspaceRepository(remote), 'owner/repo');
  }
  for (const remote of ['https://token@github.com/owner/repo', 'https://github.com/owner/repo?key=x',
    'https://github.com.evil.test/owner/repo', 'https://github.com/owner/..', 'https://github.com/owner/repo/tree/main']) {
    assert.equal(githubWorkspaceRepository(remote), null);
  }
});

test('native onboarding needs no App configuration and cannot enable unsupported background writes', () => {
  const check = project => githubAppConfigErrors({ adlcProjects: { p: { githubAccess: 'paperclip', ...project } } });
  assert.deepEqual(check({}), []);
  assert.ok(check({ contractPublication: { g2: true } }).includes('paperclip-background-github-operations-unavailable'));
  assert.ok(check({ implementationMergeEnabled: true }).includes('paperclip-background-github-operations-unavailable'));
});
