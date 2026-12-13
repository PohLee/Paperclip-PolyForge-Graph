import { readDelivery, writeDelivery } from './scheduling-store.mjs';

// The kernel supplies the complete document; the revision prevents stale writes.
export function createSchedulingLedger(db) {
  return {
    read: (companyId, deliveryKey) => readDelivery(db, companyId, deliveryKey),
    write: (companyId, deliveryKey, expectedRevision, doc) => writeDelivery(db, companyId, deliveryKey, expectedRevision, doc),
    async update(companyId, deliveryKey, expectedRevision, change) {
      const current = await readDelivery(db, companyId, deliveryKey);
      if ((current?.revision ?? null) !== expectedRevision) return false;
      const next = change(structuredClone(current?.doc ?? {}));
      if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('Invalid scheduling document');
      return writeDelivery(db, companyId, deliveryKey, expectedRevision, next);
    },
  };
}
