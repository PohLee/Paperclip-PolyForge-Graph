import { createHash } from 'node:crypto';
import { canonical } from '../core/canonical.mjs';
import { table } from './store.mjs';
import { groomingKernel } from './trusted-pack-adapters.mjs';

// Durable project grooming ledger (migration 042). The shared kernel decides replay and
// conflict semantics; this store adds company isolation and an atomic compare-and-set write.

const { emptyLedger, validateLedger, appendLedgerEvent, foldLedger, GroomingBlocked } = groomingKernel;
const asJson = value => typeof value === 'string' ? JSON.parse(value) : value;
const eventsDigest = events => 'sha256:' + createHash('sha256').update(canonical(events)).digest('hex');
const MAX_RETRIES = 8;

export function createGroomingLedgerStore(db) {
  const ledgers = table(db.namespace, 'grooming_ledgers');

  async function readRow(companyId, projectId, repository) {
    const row = (await db.query(`SELECT revision, events, events_digest FROM ${ledgers}
      WHERE company_id=$1 AND project_id=$2 AND repository=$3`, [companyId, projectId, repository]))[0];
    if (!row) return null;
    const events = asJson(row.events);
    if (eventsDigest(events) !== row.events_digest) {
      throw new Error('Grooming ledger digest mismatch for ' + projectId + '. Restore a verified backup before continuing.');
    }
    return { revision: Number(row.revision), events };
  }

  async function load(companyId, { projectId, repository }) {
    const row = await readRow(companyId, projectId, repository);
    const ledger = row ? { kind: 'grooming-ledger', version: 1, projectId, repository, revision: row.revision, events: row.events }
      : emptyLedger({ projectId, repository });
    // A restored, empty ledger has revision zero just like an absent row, but needs a CAS update.
    return { ledger: validateLedger(ledger), exists: row !== null };
  }

  /** Read one ledger. The key must already be canonical and company-verified. */
  async function read(companyId, key) {
    return (await load(companyId, key)).ledger;
  }

  /**
   * Append events in order as one transaction. Identical event IDs are no-ops, a reused ID
   * with other content conflicts, and a stale expectedRevision is rejected. A concurrent
   * writer forces a reread; the caller's expectedRevision still binds the first event.
   */
  async function append(companyId, key, events, expectedRevision) {
    if (!Array.isArray(events)) throw new Error('Grooming ledger events must be an array');
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const { ledger: current, exists } = await load(companyId, key);
      let ledger = current, expected = expectedRevision;
      const appended = [];
      for (const event of events) {
        const result = appendLedgerEvent(ledger, event, expected);
        ledger = result.ledger;
        if (result.appended) {
          appended.push(result.event.eventId);
          expected = undefined;
        }
      }
      if (!appended.length) return { revision: ledger.revision, appended };
      foldLedger(ledger);
      const values = [companyId, key.projectId, key.repository, ledger.revision, JSON.stringify(ledger.events), eventsDigest(ledger.events)];
      const written = !exists
        ? await db.execute(`INSERT INTO ${ledgers} (company_id, project_id, repository, revision, events, events_digest)
            VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT DO NOTHING`, values)
        : await db.execute(`UPDATE ${ledgers} SET revision=$4, events=$5::jsonb, events_digest=$6, updated_at=now()
            WHERE company_id=$1 AND project_id=$2 AND repository=$3 AND revision=$7`, [...values, current.revision]);
      if (written.rowCount === 1) return { revision: ledger.revision, appended };
    }
    throw new GroomingBlocked('ledger_revision_conflict', 'The grooming ledger kept changing. Reload and reconcile before retrying.');
  }

  /** Every ledger key of a company, for scheduled reconciliation and reminders. */
  async function keys(companyId) {
    return (await db.query(`SELECT project_id, repository FROM ${ledgers} WHERE company_id=$1 ORDER BY project_id, repository`, [companyId]))
      .map(row => ({ projectId: row.project_id, repository: row.repository }));
  }

  /** Companies that hold any ledger, for the instance reminder job. */
  async function companies() {
    return (await db.query(`SELECT DISTINCT company_id FROM ${ledgers}`, [])).map(row => row.company_id);
  }

  /**
   * Grooming handoff receipts that name this run or PR. Used by the merge guard, so the
   * search spans every project ledger of the company and cannot be avoided by a run that
   * omits grooming_handoff from its input.
   */
  async function handoffReferences(companyId, { runIds = [], repository, pullNumber }) {
    const rows = await db.query(`SELECT project_id, repository, events, events_digest FROM ${ledgers} WHERE company_id=$1`, [companyId]);
    const matches = [];
    const runs = new Set(runIds.filter(Boolean));
    for (const row of rows) {
      const events = asJson(row.events);
      if (eventsDigest(events) !== row.events_digest) throw new Error('Grooming ledger digest mismatch for ' + row.project_id);
      for (const event of events) {
        if (!['handoff-receipt', 'handoff', 'pr-binding'].includes(event.type)) continue;
        const receipt = event.receipt ?? event.record ?? {};
        const pr = event.type === 'pr-binding' ? receipt : receipt.pullRequest ?? receipt.pr;
        const byRun = runs.has(receipt.runId) || runs.has(receipt.workItem?.runId) || runs.has(receipt.boundByRun);
        const byPr = pr && repository && typeof pr.repository === 'string' && pr.repository.toLowerCase() === repository.toLowerCase() &&
          Number(pr.pullNumber) === Number(pullNumber);
        if (byRun || byPr) matches.push({ projectId: row.project_id, repository: row.repository, eventId: event.eventId,
          workRef: event.workRef ?? receipt.workRef, ...(event.type === 'pr-binding' && { binding: receipt }) });
      }
    }
    return matches;
  }

  return { read, append, keys, companies, handoffReferences };
}

export function createGroomingReminderStore(db) {
  const reminders = table(db.namespace, 'grooming_reminders');
  /**
   * Claim a due reminder once. A reminder that could not be delivered becomes claimable
   * again after an hour. Returns false while another worker owns it or after it was sent.
   */
  async function claim(companyId, key, item) {
    const result = await db.execute(`INSERT INTO ${reminders} AS r (company_id, project_id, repository, due_key, kind, state, detail)
      VALUES ($1,$2,$3,$4,$5,'claimed',$6::jsonb)
      ON CONFLICT (company_id, project_id, repository, due_key) DO UPDATE SET state='claimed', updated_at=now()
      WHERE r.state='unroutable' AND r.updated_at < now() - interval '1 hour'`,
    [companyId, key.projectId, key.repository, item.dueKey, item.kind, JSON.stringify(item)]);
    return result.rowCount === 1;
  }
  async function finish(companyId, key, dueKey, { state, issueId = null }) {
    await db.execute(`UPDATE ${reminders} SET state=$5, issue_id=$6, updated_at=now()
      WHERE company_id=$1 AND project_id=$2 AND repository=$3 AND due_key=$4 AND state='claimed'`,
    [companyId, key.projectId, key.repository, dueKey, state, issueId]);
  }
  async function list(companyId, key) {
    return db.query(`SELECT due_key, kind, state, issue_id, updated_at FROM ${reminders}
      WHERE company_id=$1 AND project_id=$2 AND repository=$3 ORDER BY due_key`, [companyId, key.projectId, key.repository]);
  }
  return { claim, finish, list };
}
