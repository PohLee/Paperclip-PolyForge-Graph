const maxId = Number.MAX_SAFE_INTEGER;
const idSchema = { type: 'integer', minimum: 1, maximum: maxId };
const labelSchema = { type: 'string', minLength: 1, maxLength: 128 };
const gateSchema = { type: 'boolean', default: false };
const gates = ['g2', 'g4', 'g3'];
export const validGitHubId = value => Number.isSafeInteger(value) && value > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const repositoryName = /^[\w.-]+\/[\w.-]+$/;
const validatorId = /^[a-zA-Z0-9][\w.-]{0,127}$/;
const prefix = /^[A-Z][A-Z0-9]{0,9}-$/;
export const validContractIdPrefix = value => typeof value === 'string' && prefix.test(value);
export const projectGitHubMode = (config, project) => project?.githubAccess ?? (config?.githubApp ? 'github-app' : 'paperclip');

export const githubAppSchema = {
  type: 'object', additionalProperties: false, required: ['appId', 'installationId', 'privateKeyRef'],
  properties: {
    appId: idSchema, installationId: idSchema,
    privateKeyRef: {
      type: 'object', format: 'secret-ref', additionalProperties: false, required: ['type', 'secretId'],
      properties: {
        type: { const: 'secret_ref' },
        secretId: { type: 'string', format: 'uuid' },
        version: { anyOf: [idSchema, { const: 'latest' }] },
      },
    },
  },
};

export const githubPublicationProjectProperties = {
  githubAccess: { type: 'string', enum: ['paperclip', 'github-app'], description: 'Use the project GitHub connection for native tasks, or retain a configured GitHub App for background jobs.' },
  githubRepositoryId: idSchema,
  implementationMergeEnabled: gateSchema,
  implementationBranchSyncEnabled: { ...gateSchema, description: 'Allow the host to merge main into an approved PR branch when main advances, then start a fresh verification run for the new head. Requires implementationMergeEnabled and a GitHub App with Contents and Pull requests write access.' },
  syncApprovalEnabled: { ...gateSchema, description: 'Offer one low-risk merge after verified clean main updates within 24 hours.' },
  codebaseGrooming: { type: 'object', additionalProperties: false, properties: {
    mergeDelegation: { ...gateSchema, description: 'Allow a scoped G5 grant for grooming after a verified documentation sync and signed protected-input discovery.' },
  } },
  revokedSyncGrants: { type: 'array', items: { type:'string', pattern:'^sha256:[0-9a-f]{64}$' },
    description: 'Grant IDs withdrawn by the project owner. Keep each entry through its expiry.' },
  scheduleEvidencePublicKey: { type: 'string', description: 'Ed25519 public key of the independent scheduling evidence service (PEM).' },
  defectCaseEvidence: { ...gateSchema, description: 'Show case-level reports from the trusted defect CI check.' },
  evidenceAppId: idSchema,
  requiredChecks: {type:'array',uniqueItems:true,items:labelSchema,
    description:'Trusted checks required for implementation merge. Absent or empty requires all reported checks.'},
  regressionCheck: labelSchema, defectCheck: labelSchema, correctionReplayCheck: labelSchema,
  githubAuthors: { type: 'object', additionalProperties: labelSchema },
  contractPublication: {
    type: 'object', additionalProperties: false,
    properties: {
      g2: gateSchema, g4: gateSchema, g3: gateSchema,
      validatorId: labelSchema, contractIdPrefix: labelSchema,
    },
  },
};

export function validGitHubApp(app) {
  const ref = app?.privateKeyRef;
  return record(app) && Object.keys(app).every(key => Object.hasOwn(githubAppSchema.properties, key))
    && validGitHubId(app.appId) && validGitHubId(app.installationId)
    && record(ref) && Object.keys(ref).every(key => ['type', 'secretId', 'version'].includes(key))
    && ref.type === 'secret_ref' && typeof ref.secretId === 'string' && uuid.test(ref.secretId)
    && (ref.version === undefined || ref.version === 'latest' || validGitHubId(ref.version));
}

function validPublication(publication) {
  return record(publication)
    && Object.keys(publication).every(key => Object.hasOwn(githubPublicationProjectProperties.contractPublication.properties, key))
    && gates.every(gate => publication[gate] === undefined || typeof publication[gate] === 'boolean')
    && (publication.validatorId === undefined || typeof publication.validatorId === 'string' && validatorId.test(publication.validatorId))
    && (publication.contractIdPrefix === undefined || validContractIdPrefix(publication.contractIdPrefix));
}

export function enabledPublicationProjects(config) {
  return Object.values(config?.adlcProjects ?? {}).filter(project =>
    gates.some(gate => project?.contractPublication?.[gate] === true));
}

export function githubAppConfigErrors(config) {
  if (!record(config)) return ['github-config-invalid'];
  const errors = new Set();
  if (config.githubApp !== undefined && !validGitHubApp(config.githubApp)) errors.add('github-app-invalid');
  if (config.adlcProjects !== undefined && !record(config.adlcProjects)) errors.add('github-projects-invalid');
  for (const project of Object.values(config.adlcProjects ?? {})) {
    if (!record(project)) {
      errors.add('github-project-invalid');
      continue;
    }
    if (project.githubAccess !== undefined && !['paperclip', 'github-app'].includes(project.githubAccess)) errors.add('github-access-invalid');
    if (project.githubAccess === 'github-app' && !validGitHubApp(config.githubApp)) errors.add('github-app-binding-incomplete');
    if (project.repository !== undefined && (typeof project.repository !== 'string' || !repositoryName.test(project.repository) ||
      project.repository.split('/').some(part => part === '.' || part === '..'))) errors.add('github-project-repository-invalid');
    const native = projectGitHubMode(config, project) === 'paperclip';
    if (native && (project.implementationMergeEnabled === true ||
      gates.some(gate => project.contractPublication?.[gate] === true))) errors.add('paperclip-background-github-operations-unavailable');
    if (project.githubRepositoryId !== undefined && !validGitHubId(project.githubRepositoryId)) {
      errors.add('github-repository-id-invalid');
    }
    if (project.implementationMergeEnabled !== undefined && typeof project.implementationMergeEnabled !== 'boolean') {
      errors.add('github-implementation-config-invalid');
    }
    if (!native && project.implementationMergeEnabled === true && (!validGitHubApp(config.githubApp) ||
        !validGitHubId(project.githubRepositoryId) || !repositoryName.test(project.repository ?? ''))) {
      errors.add('github-implementation-binding-incomplete');
    }
    if ((project.syncApprovalEnabled !== undefined && typeof project.syncApprovalEnabled !== 'boolean') ||
        (project.revokedSyncGrants !== undefined && (!Array.isArray(project.revokedSyncGrants) ||
          project.revokedSyncGrants.some(id => typeof id !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(id))))) {
      errors.add('github-clean-sync-config-invalid');
    }
    if (project.implementationBranchSyncEnabled !== undefined && typeof project.implementationBranchSyncEnabled !== 'boolean') {
      errors.add('github-branch-sync-config-invalid');
    }
    if (project.implementationBranchSyncEnabled === true && (native || project.implementationMergeEnabled !== true)) {
      errors.add('github-branch-sync-requires-merge');
    }
    if (project.codebaseGrooming !== undefined && (!record(project.codebaseGrooming) ||
        Object.keys(project.codebaseGrooming).some(key => key !== 'mergeDelegation') ||
        (project.codebaseGrooming.mergeDelegation !== undefined && typeof project.codebaseGrooming.mergeDelegation !== 'boolean'))) {
      errors.add('github-grooming-delegation-config-invalid');
    }
    if (project.defectCaseEvidence !== undefined && typeof project.defectCaseEvidence !== 'boolean') errors.add('github-defect-case-evidence-invalid');
    if (project.evidenceAppId !== undefined && !validGitHubId(project.evidenceAppId)) errors.add('github-evidence-app-invalid');
    if (project.contractPublication !== undefined && !validPublication(project.contractPublication)) {
      errors.add('github-publication-config-invalid');
    }
  }
  for (const project of enabledPublicationProjects(config)) {
    if (projectGitHubMode(config, project) === 'paperclip') continue;
    if (!validGitHubApp(config.githubApp) || !validGitHubId(project.githubRepositoryId)
      || typeof project.repository !== 'string' || !repositoryName.test(project.repository)
      || project.repository.split('/').some(part => part === '.' || part === '..')
      || !project.contractPublication.validatorId) {
      errors.add('github-publication-binding-incomplete');
    }
  }
  return [...errors];
}
