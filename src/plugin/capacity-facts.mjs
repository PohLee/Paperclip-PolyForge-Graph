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
      if (doc.plan.inseparableGroups !== undefined && !Array.isArray(doc.plan.inseparableGroups)) return { error:'coupled_incomplete' };
      const groups = (doc.plan.inseparableGroups ?? []).map(group => group?.members ?? group?.tickets);
      if (groups.some(members => !Array.isArray(members) || !members.length || new Set(members).size !== members.length || members.some(id => !doc.plan.tickets?.some(t => t.id === id)))) return { error:'coupled_incomplete' };
      const selected = new Set([requested.requestId]);
      let expanded;
      do {
        expanded = false;
        for (const item of doc.requests.filter(r => selected.has(r.requestId))) {
          const coupled = groups.filter(members => members.includes(item.ticketId)).flat();
          if (coupled.some(id => !doc.requests.some(r => r.ticketId === id))) return { error:'coupled_incomplete' };
          for (const other of doc.requests) if (item.groupId && item.groupId === other.groupId || coupled.includes(other.ticketId)) {
            if (!selected.has(other.requestId)) { selected.add(other.requestId); expanded = true; }
          }
        }
      } while (expanded);
      const storedRequests = doc.requests.filter(r => selected.has(r.requestId));
      const requests = storedRequests.map(r => storedRequests.length > 1 ? { ...r, groupId:`approved:${schedulingKernel.sha256([...selected].sort())}`, groupSize:storedRequests.length } : r);
      if (requests.some(r => !r.requestId || !r.ticketId || r.projectId !== projectId || r.deliveryKey !== deliveryKey || !r.role || !r.pool || !Array.isArray(r.resources) ||
          (r.groupId ? (!Number.isSafeInteger(r.groupSize) || r.groupSize < 1 || r.groupSize !== requests.length) : (r.groupSize != null && r.groupSize !== 1))) ||
          storedRequests.some(r => r.groupId ? !Number.isSafeInteger(r.groupSize) || r.groupSize !== doc.requests.filter(other => other.groupId === r.groupId).length : r.groupSize != null && r.groupSize !== 1) ||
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
        if (!Array.isArray(native.activeTickets) || native.activeTickets.some(ticket => !ticket || typeof ticket !== 'object' || Array.isArray(ticket) || typeof ticket.id !== 'string' || !ticket.id || !Array.isArray(ticket.writes) || ticket.writes.some(path => typeof path !== 'string' || !path))) return { error:'dependency_facts_missing' };
        if (native.activeTickets.some(ticket => !schedulingKernel.validWriteBoundaryEvidence(ticket))) return { error:'dependency_facts_missing' };
        const digest = schedulingKernel.sha256(doc.plan);
        const binding = { requestId:request.requestId, ticketId:request.ticketId, projectId, planDigest:digest, planRevision:doc.approvedPlan.revision, graphDigest:doc.pin.graphDigest };
        if (native.binding != null && (typeof native.binding !== 'object' || Array.isArray(native.binding) || Object.entries(native.binding).some(([key, value]) => Object.hasOwn(binding, key) && value !== binding[key]))) return { error:'native_binding_mismatch' };
        eligibility[request.requestId] = schedulingKernel.deriveEligibility({ request, plan:doc.plan, facts: {
          ...native, binding,
          activeTickets: [...native.activeTickets, ...requests.filter(other => other.requestId !== request.requestId).map(other => doc.plan.tickets.find(t => t.id === other.ticketId)).filter(Boolean)],
          approvedPlan:doc.approvedPlan, pin:doc.pin, proposalPack:doc.proposalPack, projectConfig:doc.projectConfig, deliveryLimits:doc.deliveryLimits,
        } });
      }
      return { companyId, projectId, deliveryKey, requests, originalRequests:storedRequests, approvedPlan:doc.approvedPlan, planDigest:schedulingKernel.sha256(doc.plan), pin:doc.pin, policy:policyRow.policy, pools, eligibility };
    },
  };
  protectedServices.add(service);
  return Object.freeze(service);
}
