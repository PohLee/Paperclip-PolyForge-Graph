import { randomUUID } from 'node:crypto';
import { schedulingKernel } from './trusted-pack-adapters.mjs';
import { getPool, listEntries, schedulingTable, transitionEntry as writeTransition, writePool, capacityGuardsForEntries, readCapacityGuards, insertCapacityGroup, confirmCapacityGroup, readCapacityHistory, occupancyForKernel } from './scheduling-store.mjs';
import { isCapacityFactService } from './capacity-facts.mjs';

const parse = value => typeof value === 'string' ? JSON.parse(value) : value;

// Admission stays closed until the host can prove a consistent instance-wide
// occupancy snapshot, including legacy dispatchers.
export function createCapacityService({ db, kernel = schedulingKernel, verifyExecutionProof, facts }) {
  return {
    async admit(input = {}) {
      const refuse = code => ({ admitted:false, refusal:{ status:'deferred_policy', code } });
      if (!isCapacityFactService(facts)) return refuse('policy_unverifiable');
      const requestId = input.requestId ?? input.request?.requestId;
      if (!requestId) return refuse('request_unverified');
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          const initial = await facts.load(requestId);
          if (initial.error) return refuse(initial.error);
          const makeEntry = r => ({ company_id:initial.companyId, entry_id:r.requestId,
            delivery_key:initial.deliveryKey, project_id:initial.projectId, wave_id:r.waveId ?? null,
            role_class:r.role, pool_id:r.pool, resources:r.resources, execution_id:r.executionId ?? null,
            reserved_at:new Date().toISOString(), request:r, scopes:[] });
          const proposed = initial.requests.map(makeEntry);
          const fingerprint = schedulingKernel.sha256({ companyId:initial.companyId, projectId:initial.projectId, deliveryKey:initial.deliveryKey, approvedPlan:initial.approvedPlan, planDigest:initial.planDigest, pin:initial.pin, originalRequests:[...initial.originalRequests].sort((a,b) => a.requestId.localeCompare(b.requestId)), requests:[...initial.requests].sort((a,b) => a.requestId.localeCompare(b.requestId)) });
          const guards = await readCapacityGuards(db, capacityGuardsForEntries(proposed));
          const current = await facts.load(requestId);
          if (current.error) return refuse(current.error);
          if (schedulingKernel.canonical(initial) !== schedulingKernel.canonical(current)) continue;
          const { entries, starts, holds } = await readCapacityHistory(db);
          const existing = proposed.map(e => entries.find(row => row.company_id === e.company_id && row.entry_id === e.entry_id));
          if (existing.some(Boolean)) {
            const same = existing.every((row,i) => row && row.state === 'reserved' && row.request &&
              parse(row.request).admissionFingerprint === fingerprint &&
              row.project_id === initial.projectId && row.delivery_key === initial.deliveryKey && row.pool_id === proposed[i].pool_id &&
              row.role_class === proposed[i].role_class && row.wave_id === proposed[i].wave_id && row.execution_id === proposed[i].execution_id &&
              schedulingKernel.canonical(parse(row.resources)) === schedulingKernel.canonical(proposed[i].resources) && !!row.commitment);
            if (!same) return refuse('admission_conflict');
            const claims = proposed.map((e,i) => ({company_id:e.company_id,entry_id:e.entry_id,fingerprint:fingerprint}));
            if (await confirmCapacityGroup(db, claims, guards)) return { admitted:true, entries:existing.map(row => row.entry_id), idempotent:true };
            continue;
          }
          const requestedKinds = new Set(initial.requests.flatMap(r => r.resources.map(x => x.kind)));
          if (holds.some(h => requestedKinds.has(h.resource_kind)) || entries.some(row => row.company_id !== initial.companyId && row.state !== 'released' &&
              (parse(row.resources) ?? []).some(r => requestedKinds.has(r.kind)))) return refuse('resource_unavailable');
          const poolIds = new Set(initial.requests.map(r => r.pool));
          const relevant = entries.filter(row => row.company_id === initial.companyId || poolIds.has(row.pool_id));
          const ledger = relevant.map(row => occupancyForKernel(row, initial.companyId));
          const now = new Date().toISOString();
          const pools = current.pools.map(pool => {
            const history = entries.filter(row => row.pool_id === pool.poolId && !(row.state === 'released' && row.release_cause === 'never_started_proved'));
            // Pending starts are reserved by the shared kernel from occupancy.
            // Only completed start observations belong in the historical log.
            const entryStarts = history.filter(row => row.started_at || row.state === 'released').map(row => row.started_at ?? row.released_at ?? row.reserved_at);
            const legacyStarts = starts.filter(row => row.pool_id === pool.poolId).map(row => row.started_at);
            return { ...pool, startLog:[...(pool.startLog ?? []), ...entryStarts, ...legacyStarts] };
          });
          const plan = schedulingKernel.planDispatch({ companyId:initial.companyId, now, policy:current.policy, writerLease:true,
            legacyDispatchers:'drained', ledger, pools, requests:current.requests, eligibility:current.eligibility });
          if (plan.reservations.length !== proposed.length) return refuse(plan.blocks[0]?.cause ?? plan.waits[0]?.cause ?? 'coupled_incomplete');
          const reservations = new Map(plan.reservations.map(r => [r.requestId,r]));
          const group = proposed.map((entry,i) => {
            const reservation = reservations.get(entry.entry_id);
            if (!reservation || reservation.pool !== entry.pool_id || !reservation.commitment) throw new Error('Incomplete capacity reservation');
            return { ...entry, reserved_at:now, scopes:reservation.scopes,
              commitment:reservation.commitment, request:{ ...initial.requests[i], admissionFingerprint:fingerprint } };
          });
          if (await insertCapacityGroup(db, group, guards)) return { admitted:true, entries:group.map(e => e.entry_id) };
        } catch (error) {
          if (!['23505','40001','40P01'].includes(error?.code)) throw error;
        }
      }
      return refuse('admission_conflict');
    },
    async transitionEntry({ companyId, entryId, fromState, toState, fence, at, proof }) {
      const allowed = {
        reserved: ['sent', 'never_started_proved'],
        sent: ['started', 'never_started_proved', 'cancel_requested', 'unknown'],
        started: ['exit_confirmed', 'cancel_requested', 'unknown'],
        cancel_requested: ['exit_confirmed', 'unknown'],
        unknown: ['exit_confirmed', 'never_started_proved', 'cancel_requested'],
      };
      if (!companyId || !entryId || !Number.isSafeInteger(fence) || fence < 0 || !at || !allowed[fromState]?.includes(toState)) throw new TypeError('Invalid capacity transition');
      if (['exit_confirmed', 'never_started_proved'].includes(toState)) {
        const context = { companyId, entryId, fromState, toState, fence, at };
        if (!proof || typeof verifyExecutionProof !== 'function' ||
            await verifyExecutionProof(proof, context) !== true) throw new TypeError('Verified execution proof required');
        const result = await db.execute(`UPDATE ${schedulingTable(db, 'graph_capacity_entry')} SET state=$4,fence=fence+1,transition_proof=$6::jsonb WHERE company_id=$1 AND entry_id=$2 AND state=$3 AND fence=$5`,
          [companyId, entryId, fromState, toState, fence, JSON.stringify({ proof, context })]);
        return result.rowCount === 1;
      }
      return writeTransition(db, companyId, entryId, fromState, toState, fence, at);
    },
    async releaseSlot({ companyId, entryId, fromState, fence, at }) {
      if (!companyId || !entryId || !Number.isSafeInteger(fence) || fence < 0 || !at || !['exit_confirmed', 'never_started_proved'].includes(fromState)) throw new TypeError('Release proof required');
      // A row with resource holds needs an atomic multi-row release. Leave it
      // occupied until that operation is available.
      const result = await db.execute(`UPDATE ${schedulingTable(db, 'graph_capacity_entry')} SET state='released',released_at=$5,release_cause=$3 WHERE company_id=$1 AND entry_id=$2 AND state=$3 AND fence=$4 AND transition_proof IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${schedulingTable(db, 'graph_capacity_resource_hold')} h WHERE h.company_id=$1 AND h.entry_id=$2)`, [companyId, entryId, fromState, fence, at]);
      return result.rowCount === 1;
    },
    async reconcile(companyId, deliveryKey) {
      if (!companyId || !deliveryKey) throw new TypeError('Company and delivery required');
      const entries = await listEntries(db, companyId, deliveryKey);
      return { entries, legacyComplete: false, reason: 'legacy_snapshot_insufficient' };
    },
    async quarantine(record) {
      if (!record?.companyId || !record.reason) throw new TypeError('Company and quarantine reason required');
      const id = randomUUID();
      const inserted = await db.execute(`INSERT INTO ${schedulingTable(db, 'graph_sched_quarantine')} (company_id,quarantine_id,reason,record) VALUES ($1,$2,$3,$4::jsonb)`,
        [record.companyId, id, record.reason, JSON.stringify(record)]);
      if (inserted.rowCount !== 1) throw new Error('Quarantine was not stored');
      return { quarantineId: id };
    },
    async recordPoolEvent(event) {
      if (!event?.poolId) throw new TypeError('Pool ID required');
      // Optimistic CAS makes concurrent updates retry from the latest state.
      for (let attempt = 0; attempt < 8; attempt++) {
        const pool = await getPool(db, event.poolId);
        if (!pool) throw new Error('Pool not found');
        const state = parse(pool.state);
        const next = kernel.reduceQuota(state, event).state;
        if (next === state) return state;
        if (await writePool(db, event.poolId, Number(pool.revision), parse(pool.config), next)) return next;
      }
      throw new Error('Pool update conflict');
    },
  };
}
