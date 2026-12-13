import { randomUUID } from 'node:crypto';
import { schedulingKernel } from './trusted-pack-adapters.mjs';
import { getPool, listEntries, schedulingTable, transitionEntry as writeTransition, writePool } from './scheduling-store.mjs';

const parse = value => typeof value === 'string' ? JSON.parse(value) : value;

// Admission stays closed until the host can prove a consistent instance-wide
// occupancy snapshot, including legacy dispatchers.
export function createCapacityService({ db, kernel = schedulingKernel, verifyExecutionProof }) {
  return {
    async admit() {
      return { admitted: false, refusal: { status: 'deferred_policy', code: 'policy_unverifiable' } };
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
