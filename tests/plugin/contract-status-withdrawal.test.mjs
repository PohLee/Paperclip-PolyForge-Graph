import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdlcContractVerify } from '../../src/plugin/adlc-contract-verify.mjs';
import { app, head, publicationGitHub, repositoryId, root } from '../helpers/g2-publication-fixture.mjs';
import { validatePluginRuntimeExecute, validatePluginRuntimeQuery } from '../helpers/paperclip-sql-validator.mjs';

const merged = 'e'.repeat(40);
const enabled = { validatorId: 'adlc-g2-reference-v1', g2: true };

for (const [name, gates, other, otherRow] of [
  ['one gate off', { g2: false }], ['every gate off', {}],
  ['another project still enables the context', { g2: false }, enabled],
  ['another project only rejected the same head', { g2: false }, enabled, 'rejected-admission'],
  ['another project cannot read its own pull', { g2: false }, enabled, 'admitted'],
  ['another project closed its pull on the same head', { g2: false }, enabled, 'closed'],
]) {
  test(`disabling a publication gate withdraws only its open proposal (${name})`, async () => {
    const github = publicationGitHub('org/repo', { contractId: 'PRC-1', tree: new Map() });
    const posted = sha => ({ head_sha: sha, context: 'polyforge/contract-g2', pending: false,
      desired_state: 'success', desired_description: 'Contract verified', state: 'success', description: 'Contract verified' });
    // The merged head belongs to a recorded publication, which has no active queue row.
    const statuses = [posted(head), posted(merged)];
    const row = { company_id: 'company', run_id: 'run', node_id: 'publish', attempt_index: 0, fingerprint: 'f',
      kind: 'contract_publication_request', disposition: 'admitted', execution_state: 'verified',
      request_json: { projectId: 'project', repository: 'org/repo', payload: { pullNumber: 1, decisionId: 'd' } },
      verification_status: { [`${repositoryId}:${app.appId}:${head}`]: { state: 'success', description: 'Contract verified' } } };
    const namespace = 'plugin_test';
    const db = { namespace,
      async query(sql, params) {
        validatePluginRuntimeQuery(sql, namespace, []);
        if (sql.includes('graph_state')) return sql.includes("section=''") ? [{ company_id: 'company' }] : [];
        if (sql.includes('adlc_merge_requests')) {
          if (!sql.includes('SELECT *')) return [{ fingerprint: params.at(-1) }];
          const unfetched = otherRow === 'admitted' || otherRow === 'closed';
          return [row, ...(otherRow ? [{ ...row, run_id: 'other-run', disposition: unfetched ? 'admitted' : otherRow,
            execution_state: 'verification-failed',
            request_json: { ...row.request_json, projectId: 'other', payload: { pullNumber: unfetched ? 2 : 1, decisionId: 'd' } },
            verification_status: unfetched ? null
              : { [`${repositoryId}:${app.appId}:${head}`]: { state: 'failure', description: 'publication-approval-stale' } } }] : [])];
        }
        assert.match(sql, /adlc_contract_statuses/);
        return statuses.filter(item => params[2] === item.context && (item.pending ||
          (sql.includes("desired_state='success'") && item.desired_state === 'success'))).map(item => ({ ...item }));
      },
      async execute(sql, params) {
        validatePluginRuntimeExecute(sql, namespace, []);
        if (sql.includes('adlc_merge_requests')) return { rowCount: 1 };
        const item = statuses.find(status => status.head_sha === params[2]);
        if (sql.includes('SET pending=true')) Object.assign(item, { pending: true, desired_state: params[4], desired_description: params[5] });
        else Object.assign(item, { pending: false, state: params[4], description: params[5] });
        return { rowCount: 1 };
      } };
    const project = contractPublication => ({ repository: 'org/repo', githubRepositoryId: repositoryId,
      contracts_root: root, contractPublication });
    const config = { githubApp: app, adlcProjects: {
      project: project({ validatorId: 'adlc-g2-reference-v1', ...gates }),
      ...(other && { other: project(other) }) } };
    const worker = createAdlcContractVerify({ host: { db, config: { get: async () => config },
      secrets: { resolve: async () => github.resolve() }, logger: { warn() {} },
      http: { fetch: (url, options) => String(url).endsWith('/pulls/2')
        ? Promise.resolve(otherRow === 'closed' ? Response.json({ ...github.pr, state: 'closed', merged: false })
          : Response.json({}, { status: 503 })) : github.fetch(url, options) } } });
    await worker.tick();
    await worker.tick();
    assert.deepEqual(statuses.map(item => [item.pending, item.state, item.description]),
      [[false, 'failure', 'publication-gate-disabled'], [false, 'success', 'Contract verified']]);
    assert.deepEqual(github.statuses.map(status => status.sha), [head]);
  });
}
