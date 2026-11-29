import { projectGitHubMode } from './github-app-config.mjs';

// Only a canonical repository identity crosses from Paperclip workspace metadata
// into a Graph assignment. Remote URLs may contain credentials or query strings.
export function githubWorkspaceRepository(remote) {
  if (typeof remote !== 'string') return null;
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z\d][a-z\d-]*)\/([a-z\d._-]+)\/?$/i.exec(remote);
  if (!match) return null;
  const name = match[2].replace(/\.git$/i, '');
  if (!name || name === '.' || name === '..') return null;
  return match[1] + '/' + name;
}

export async function projectGitHubAccess(host, companyId, projectId, config) {
  const settings = config?.adlcProjects?.[projectId];
  if (projectGitHubMode(config, settings) === 'github-app') return { mode: 'github-app' };
  if (!projectId || !host.projects?.getPrimaryWorkspace) return { mode: 'paperclip', repository: null };
  const workspace = await host.projects.getPrimaryWorkspace(projectId, companyId);
  const repository = workspace?.projectId === projectId ? githubWorkspaceRepository(workspace.repoUrl) : null;
  if (settings?.repository && (typeof settings.repository !== 'string' || repository?.toLowerCase() !== settings.repository.toLowerCase())) {
    return { mode: 'paperclip', repository: null, reason: 'project-repository-mismatch' };
  }
  return { mode: 'paperclip', repository, workspaceId: repository ? workspace.id : null };
}
