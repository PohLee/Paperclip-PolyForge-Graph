import { readDelivery, getPolicy, getPool, schedulingTable } from './scheduling-store.mjs';
import { readOwner } from './continuity-store.mjs';
import { schedulingKernel } from './trusted-pack-adapters.mjs';

const protectedServices = new WeakSet();
export const isCapacityFactService = value => protectedServices.has(value);
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;

// Created by the host, bound to its authenticated run and native reader. Request
// data passed to admit identifies a stored request; it never supplies evidence.
export function createCapacityFacts({ ctx, nativeReader, companyId, projectId, deliveryKey, actor, instanceId }) {
  if (!ctx?.db || !nativeReader || typeof nativeReader.authorize !== 'function' || typeof nativeReader.readFacts !== 'function' || typeof nativeReader.verifyLegacyExclusion !== 'function' ||
      !companyId || !projectId || !deliveryKey || !actor || !instanceId) throw new TypeError('Protected capacity context required');
  const db = ctx.db;
  const service = {
    async load(requestId) {
      if (!requestId) return { error:'request_unverified' };
      try { if (await nativeReader.authorize(ctx, { companyId, projectId, deliveryKey, actor }) !== true) return { error:'caller_unverified' }; }
      catch { return { error:'native_facts_unavailable' }; }
      const delivery = await readDelivery(db, companyId, deliveryKey);
      const doc = delivery?.doc;
      if (!doc || doc.projectId !== projectId || !Array.isArray(doc.requests) || !doc.plan || !doc.approvedPlan || !doc.pin || !doc.proposalPack || !doc.projectConfig || !doc.deliveryLimits) return { error:'delivery_facts_missing' };
      const matches = doc.requests.filter(r => r.requestId === requestId);
      if (matches.length !== 1) return { error:'request_unverified' };
      const requested = matches[0];
      const requests = requested.groupId ? doc.requests.filter(r => r.groupId === requested.groupId) : [requested];
      if (requests.some(r => !r.requestId || !r.ticketId || r.projectId !== projectId || r.deliveryKey !== deliveryKey || !r.role || !r.pool || !Array.isArray(r.resources) ||
          (r.groupId ? (!Number.isSafeInteger(r.groupSize) || r.groupSize < 1 || r.groupSize !== requests.length) : (r.groupSize != null && r.groupSize !== 1))) ||
          new Set(requests.map(r => r.requestId)).size !== requests.length) return { error:'coupled_incomplete' };
      const owner = await readOwner(db, companyId, deliveryKey), active = owner?.state?.activeOwner;
      if (!owner || owner.writerInstanceId !== instanceId || owner.freeze != null || active?.instanceId !== instanceId || active?.epoch !== owner.epoch || active?.state !== 'active' || active?.freeze != null) return { error:'writer_lease_unverified' };
      const policyRow = await getPolicy(db, companyId, 'project', projectId);
      if (!policyRow?.policy) return { error:'policy_unverifiable' };
      const slots = await db.query(`SELECT attempt_key FROM ${schedulingTable(db, 'graph_dispatch_slot')} WHERE company_id=$1 LIMIT 1`, [companyId]);
      const dispatches = await db.query(`SELECT state FROM ${schedulingTable(db, 'graph_dispatch')} WHERE company_id=$1 AND state NOT IN ('completed','failed','cancelled','succeeded') LIMIT 1`, [companyId]);
      if (slots.length || dispatches.length) return { error:'legacy_snapshot_insufficient' };
      // A drained snapshot alone cannot stop an old writer from dispatching later.
      // The host must attest that legacy writers cannot run during this lease.
      try { if (await nativeReader.verifyLegacyExclusion(ctx, { companyId, projectId, deliveryKey, actor }) !== true) return { error:'legacy_exclusion_unverified' }; }
      catch { return { error:'legacy_exclusion_unverified' }; }
      const pools = [];
      for (const poolId of new Set(requests.map(r => r.pool))) {
        const pool = await getPool(db, poolId);
        if (!pool) return { error:'pool_snapshot_insufficient' };
        pools.push({ ...parse(pool.config), ...parse(pool.state), poolId });
      }
      let facts;
      try { facts = await nativeReader.readFacts(ctx, { companyId, projectId, deliveryKey, actor, requests: structuredClone(requests), plan: structuredClone(doc.plan), pin: structuredClone(doc.pin) }); }
      catch { return { error:'native_facts_unavailable' }; }
      if (!facts || typeof facts !== 'object') return { error:'native_facts_missing' };
      const eligibility = {};
      for (const request of requests) {
        const native = facts[request.requestId];
        if (!native) return { error:'native_facts_missing' };
        const digest = schedulingKernel.sha256(doc.plan);
        eligibility[request.requestId] = schedulingKernel.deriveEligibility({ request, plan:doc.plan, facts: {
          ...native, binding:{ requestId:request.requestId, ticketId:request.ticketId, projectId, planDigest:digest, planRevision:doc.approvedPlan.revision, graphDigest:doc.pin.graphDigest },
          approvedPlan:doc.approvedPlan, pin:doc.pin, proposalPack:doc.proposalPack, projectConfig:doc.projectConfig, deliveryLimits:doc.deliveryLimits,
        } });
      }
      return { companyId, projectId, deliveryKey, requests, policy:policyRow.policy, pools, eligibility };
    },
  };
  protectedServices.add(service);
  return Object.freeze(service);
}
