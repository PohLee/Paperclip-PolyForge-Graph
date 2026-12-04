import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alignCompanyOrganization, provisionPack } from '../src/plugin/alignment.mjs';

const stage = process.env.POLYFORGE_VERIFICATION_STAGE
  ? pathToFileURL(resolve(process.env.POLYFORGE_VERIFICATION_STAGE) + sep)
  : null;
const state = stage
  ? new URL('Paperclip-PolyForge-Graph/.e2e/', stage)
  : new URL('../.e2e/', import.meta.url);
const output = stage ? new URL('logs/', stage) : state;
const packsDir = process.env.POLYFORGE_PACKS_SOURCE_DIR;
if (!packsDir) throw new Error('Set POLYFORGE_PACKS_SOURCE_DIR to the Pack source directory');
const { packs } = await import(pathToFileURL(resolve(packsDir, 'index.mjs')));

const base = process.env.POLYFORGE_E2E_BASE_URL ?? 'http://localhost:3330';
const { cookie } = JSON.parse(await readFile(new URL('auth.json', state), 'utf8'));
const plugin = '/api/plugins/pohlee.polyforge-graph';
const endpoint = `${plugin}/api/company`;

async function request(method, path, body, expected = [200, 201]) {
  const response = await fetch(new URL(path, base), {
    method, headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(120_000),
  });
  const value = await response.json();
  if (!expected.includes(response.status)) throw new Error(`${method} ${path}: HTTP ${response.status}: ${value.error ?? value.message}`);
  return { status: response.status, value };
}
const data = async (...args) => (await request(...args)).value;
let installation = await request('GET', plugin, undefined, [200, 404]);
if (installation.status === 404) {
  installation = await request('POST', '/api/plugins/install', {
    packageName: '/opt/polyforge/plugin', isLocalPath: true,
  });
}
if (installation.value.status === 'installed' || installation.value.status === 'disabled') {
  installation = await request('POST', `${plugin}/enable`, {});
}
assert.equal(installation.value.status, 'ready');
assert.equal(installation.value.version, '0.8.12');
console.log(JSON.stringify({ plugin: installation.value.version, status: installation.value.status,
  manifestAgents: installation.value.manifestJson.agents.length, manifestSkills: installation.value.manifestJson.skills.length }));

const label = randomUUID();
const company = await data('POST', '/api/companies', { name: `PolyForge install verification ${label}`,
  description: 'Isolated test company; Process-only managed agents.' });
const companyId = company.id;
const project = await data('POST', `/api/companies/${companyId}/projects`, { name: 'Installed Pack verification' });
const issue = await data('POST', `/api/companies/${companyId}/issues`, {
  projectId: project.id, title: 'Provisioning test root', status: 'todo', priority: 'medium',
});
let reporting = null;
const command = async (operation, fields) => {
  const answer = await data('POST', endpoint, { companyId, operation, idempotencyKey: randomUUID(), ...fields });
  if (operation === 'organization-reporting-plan') reporting = answer;
  return answer;
};
const installedPacks = [];
for (const pack of packs) {
  await command('enable-pack', { packId: pack.id, version: pack.version, reason: 'Enable exact staged release for install verification' });
  const result = await provisionPack(command, pack);
  assert.equal(result.packId, pack.id);
  assert.equal(result.version, pack.version);
  const expectedRoles = Object.keys(pack.roles).map(role => `${pack.id}:${role}`).sort();
  assert.deepEqual(Object.keys(result.roleBindings).filter(key => key.startsWith(`${pack.id}:`)).sort(), expectedRoles);
  assert.equal(result.skills.length, Object.keys(pack.skills).length);
  const row = { id: pack.id, version: pack.version, digest: pack.release.digest,
    roles: expectedRoles.length, skills: result.skills.length };
  installedPacks.push(row);
  console.log(JSON.stringify(row));
}
const readAgent = agentId => data('GET', `/api/agents/${agentId}`);
await alignCompanyOrganization({ companyId, command, readAgent,
  patchAgent: (id, reportsTo) => data('PATCH', `/api/agents/${id}`, { reportsTo }) });
assert.ok(reporting?.assignments.length > 0);
assert.equal(reporting.conflicts.length, 0);
const snapshot = await data('GET', `${endpoint}?companyId=${companyId}`);
assert.deepEqual(snapshot.enabledPacks.map(({ packId, version }) => `${packId}@${version}`).sort(),
  installedPacks.map(({ id, version }) => `${id}@${version}`).sort());
for (const entry of reporting.assignments) {
  const agent = await readAgent(entry.agentId);
  assert.equal(agent.adapterType, 'process');
  assert.equal(agent.reportsTo ?? null, entry.toReportsTo, entry.roleId);
}
const organization = snapshot.setup.organization;
assert.equal(organization.ceo.id, snapshot.config.roleBindings.ceo);
assert.deepEqual(organization.domainHeads.map(head => head.domain).sort(), ['engineering', 'marketing', 'product']);
const fixture = { companyId, projectId: project.id, issueId: issue.id,
  agentId: snapshot.config.roleBindings['adlc:product-owner'], ceoId: organization.ceo.id,
  reportingAssignments: reporting.assignments.length, domainHeads: organization.domainHeads.map(head => head.domain),
  installedPacks };
await mkdir(output, { recursive: true });
await writeFile(new URL(`verify-install-${label}-result.json`, output), JSON.stringify(fixture, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ companyId, reportingAssignments: fixture.reportingAssignments, domainHeads: fixture.domainHeads }));
