import { graphFixtureWrite } from '../helpers/graph-state-write.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../../src/plugin/worker.mjs';
import manifest from '../../src/plugin/manifest.mjs';

test('worker registers native company-scoped event, jobs, webhook, and channel routes', async () => {
  const events = new Map(), jobs = new Map(), actions = new Map(), tools = new Map();
  const configs = new Map();
  const states = new Map();
  const host = {
    manifest,
    logger: { warn() {} },
    db: { namespace: 'plugin_test',
      async query(sql, args = []) {
        if (sql.includes('graph_channel_config')) return configs.has(args[0]) ? [{ settings: configs.get(args[0]) }] : [];
        if (sql.includes('graph_state')) return states.has(args[0])
          ? [{ revision: states.get(args[0]).revision, document: structuredClone(states.get(args[0])) }] : [];
        if (sql.includes('graph_config')) return [];
        if (sql.includes('graph_evidence_config')) return [];
        if (sql.includes('graph_state')) return [];
        return [];
      },
      async execute(sql, args) {
        if (sql.includes('graph_channel_config')) { configs.set(args[0], JSON.parse(args[1])); return { rowCount: 1 }; }
        if (sql.includes('graph_state')) {
          return graphFixtureWrite(states.get(args[0]), args, next => states.set(args[0], next));
        }
        throw new Error(`Unexpected write: ${sql}`);
      } },
    access: { members: { list: async ({ companyId }) => companyId === 'c'
      ? [{ principalType: 'user', principalId: 'owner', status: 'active', membershipRole: 'owner' }] : [] } },
    events: { on: (key, handler) => events.set(key, handler) },
    jobs: { register: (key, handler) => jobs.set(key, handler) },
    actions: { register: (key, handler) => actions.set(key, handler) },
    tools: { register: (key, _decl, handler) => tools.set(key, handler) },
  };
  await plugin.definition.setup(host);
  assert.equal(typeof events.get('issue.comment.created'), 'function');
  for (const type of ['agent.run.finished', 'agent.run.failed', 'agent.run.cancelled']) {
    assert.equal(typeof events.get(type), 'function');
  }
  for (const job of manifest.jobs) assert.equal(typeof jobs.get(job.jobKey), 'function', job.jobKey);
  assert.equal(typeof plugin.definition.onWebhook, 'function');
  assert.ok(manifest.webhooks.some(item => item.endpointKey === 'telegram'));
  assert.ok(manifest.capabilities.includes('events.subscribe'));
  assert.ok(manifest.capabilities.includes('webhooks.receive'));
  assert.ok(manifest.capabilities.includes('issue.comments.create_human_attributed'));

  const actor = { actorType: 'user', userId: 'owner' };
  const saved = await plugin.definition.onApiRequest({ routeKey: 'channel-configure', companyId: 'c', actor,
    body: { companyId: 'c', settings: { outboundMode: 'simulate', recipients: [] },
      reason: 'Configure local simulation', idempotencyKey: 'setup' } });
  assert.equal(saved.body.outboundMode, 'simulate', JSON.stringify(saved));
  const read = await plugin.definition.onApiRequest({ routeKey: 'channel-read', companyId: 'c', actor });
  assert.equal(read.body.outboundMode, 'simulate');
  const deliveries = await plugin.definition.onApiRequest({ routeKey: 'channel-deliveries', companyId: 'c', actor });
  assert.deepEqual(deliveries.body, []);
  const crossCompany = await plugin.definition.onApiRequest({ routeKey: 'channel-configure', companyId: 'c', actor,
    body: { companyId: 'other', settings: { recipients: [] } } });
  assert.equal(crossCompany.status, 403);
  assert.equal(configs.get('c').outboundMode, 'simulate');
});

test('a global job and a scoped dashboard can load company capabilities concurrently', async () => {
  const companyId = 'scope-regression', jobs = new Map(), scopes = new AsyncLocalStorage();
  let state, nativeLookups = 0;
  const control = { organization: { ceo: { id: 'ceo' } }, shadowPolicy: {
    enabled: true, allowedAdapterTypes: ['process'], maxDurationSeconds: 120,
  } };
  const agent = { companyId, adapterType: 'process', status: 'idle', adapterConfig: { timeoutSec: 60 },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } }, budgetMonthlyCents: 100, spentMonthlyCents: 0 };
  let enterMetadata, releaseMetadata;
  const entered = new Promise(resolve => { enterMetadata = resolve; });
  const released = new Promise(resolve => { releaseMetadata = resolve; });
  const host = {
    manifest, logger: { warn() {} },
    db: { namespace: 'plugin_test',
      async query(sql, args = []) {
        if (sql.includes('AS control')) {
          enterMetadata();
          await released;
          return [{ control }];
        }
        if (sql.includes('graph_config')) return [{ role_bindings: { ceo: 'ceo', reviewer: 'reviewer' }, user_roles: {} }];
        if (sql.includes('FROM public.agents')) {
          assert.equal(args[0], companyId);
          assert.deepEqual(JSON.parse(args[1]), ['reviewer']);
          return [{ agent }];
        }
        if (sql.includes('SELECT company_id') && sql.includes('graph_state')) return [{ company_id: companyId }];
        if (sql.includes('graph_state') && state) return [{ revision: state.revision, document: structuredClone(state) }];
        return [];
      },
      async execute(_sql, args) {
        return graphFixtureWrite(state, args, next => { state = next; });
      } },
    agents: {
      async get() {
        nativeLookups++;
        if (scopes.getStore() !== companyId) throw new Error('missing, expired, or unknown invocation scope');
        return agent;
      },
      sessions: { create() {}, sendMessage() {}, close() {}, list() {} },
    },
    access: { members: { list: async () => [
      { principalType: 'user', principalId: 'owner', status: 'active', membershipRole: 'owner' },
    ] } },
    events: { on() {} }, actions: { register() {} }, tools: { register() {} },
    jobs: { register: (key, handler) => jobs.set(key, handler) },
  };
  await plugin.definition.setup(host);
  const job = Promise.allSettled([jobs.get('outcome-reminders')()]);
  await entered;
  const dashboard = scopes.run(companyId, () => plugin.definition.onApiRequest({
    routeKey: 'company-graph-read', companyId, actor: { actorType: 'user', userId: 'owner' }, query: {},
  }));
  releaseMetadata();
  const [completed] = await job;
  assert.equal(completed.status, 'fulfilled', completed.reason?.message);
  const result = await dashboard;
  assert.equal(result.body.error, undefined, JSON.stringify(result.body));
  assert.equal(nativeLookups, 0);
});
