import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { drift, inventory } from './project-readiness.mjs';
import { replayConcurrency } from './concurrency-replay.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const kinds = ['ready', 'dispatch', 'red', 'green', 'review', 'merge', 'blocked', 'unblocked'];

function checkPlan(plan) {
  if (!Array.isArray(plan.tickets) || !plan.tickets.length) throw new Error('Expected technical_tickets with tickets');
  const byId = new Map(plan.tickets.map(t => [t.id, t.blockedBy]));
  if (byId.size !== plan.tickets.length) throw new Error('Duplicate ticket ID');
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visited.has(id)) return;
    const deps = byId.get(id);
    if (!nonempty(id) || !Array.isArray(deps) || visiting.has(id)) throw new Error('Unknown or cyclic ticket dependency');
    visiting.add(id);
    deps.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of byId.keys()) visit(id);
}

function observation(data, plan, files, recordedAt) {
  if (!nonempty(data.eventId) || !plan.tickets.some(t => t.id === data.ticketId) ||
      !kinds.includes(data.kind) || !nonempty(data.actor) || !nonempty(data.source)) {
    throw new Error('Expected eventId, planned ticketId, kind, actor and evidence source');
  }
  const observedAt = data.observedAt === undefined ? recordedAt : data.observedAt;
  if (observedAt !== null) {
    const epoch = Date.parse(observedAt);
    const canonical = typeof observedAt === 'string' && observedAt.length === 20 ? observedAt.replace(/Z$/, '.000Z') : observedAt;
    if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== canonical)
      throw new Error('Supply a UTC observedAt timestamp or null for unknown historical time');
  }
  if (['blocked', 'unblocked'].includes(data.kind) && !nonempty(data.reason)) throw new Error('Record the blocking or resolution reason');
  if ((['red', 'green', 'merge'].includes(data.kind) || data.commit !== undefined) &&
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(data.commit ?? '')) throw new Error('Expected full Git commit ID');
  return { eventId: data.eventId, ticketId: data.ticketId, kind: data.kind, actor: data.actor,
    source: data.source, observedAt, reason: data.reason ?? null, commit: data.commit ?? null,
    evidence: files.map(({ name, sha256 }) => ({ name, sha256 })) };
}

function execute() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    run: { type: 'string' }, plan: { type: 'string' }, event: { type: 'string' },
    evidence: { type: 'string', multiple: true }, sha256: { type: 'string' }, out: { type: 'string' },
    target: { type: 'string' }, slots: { type: 'string' }, 'revision-input': { type: 'boolean' }
  } });
  const [command] = positionals;
  if (positionals.length !== 1 || !['init', 'record', 'show', 'brief', 'extract', 'replay'].includes(command) || !nonempty(values.run)) {
    throw new Error('Usage: ticket-ledger <init|record|show|brief|extract|replay> --run ID');
  }
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const root = join(common, 'polyforge-ticket-ledgers');
  const path = join(root, digest(values.run) + '.sqlite');
  let initialPlan;
  if (command === 'init') {
    initialPlan = readFileSync(values.plan);
    checkPlan(JSON.parse(initialPlan));
    mkdirSync(root, { recursive: true });
  }
  else if (!existsSync(path)) throw new Error('Initialize the shadow ledger for this run first');
  const db = new DatabaseSync(path, { readOnly: ['show', 'brief', 'extract', 'replay'].includes(command) });
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    if (command === 'init') {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS plan (id INTEGER PRIMARY KEY CHECK(id=1), bytes BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, recordedAt TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS blobs (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL);`);
      db.prepare('INSERT OR IGNORE INTO plan VALUES(1, ?)').run(initialPlan);
      if (!initialPlan.equals(db.prepare('SELECT bytes FROM plan').get().bytes)) throw new Error('Run already bound to another plan revision');
      db.exec('COMMIT');
      return { run: values.run, planSha256: digest(initialPlan) };
    }
    const planBytes = Buffer.from(db.prepare('SELECT bytes FROM plan').get().bytes);
    const plan = JSON.parse(planBytes);
    if (['show', 'brief', 'replay'].includes(command)) {
      const events = db.prepare('SELECT recordedAt, payload FROM events ORDER BY rowid').all()
        .map(row => ({ ...JSON.parse(row.payload), recordedAt: row.recordedAt }));
      if (command === 'replay') {
        const entries = plan.catalogPath ? inventory(plan.baseCommit, plan.catalogPath).entries : [];
        const available = new Set(entries.filter(entry => entry.status === 'available').map(entry => entry.id));
        return { run: values.run, planSha256: digest(planBytes), ...replayConcurrency(plan, events, Number(values.slots), available) };
      }
      if (command === 'brief') {
        const latest = new Map();
        for (const event of events) {
          const prior = latest.get(event.ticketId);
          if (!prior || event.observedAt && (!prior.observedAt || Date.parse(event.observedAt) >= Date.parse(prior.observedAt)))
            latest.set(event.ticketId, event);
        }
        const tickets = plan.tickets.map(t => {
          const last = latest.get(t.id);
          return { id: t.id, lastObserved: last?.observedAt ? last.kind : null, at: last?.observedAt ?? null,
            owner: t.assignee ?? null, reason: last?.observedAt && last.kind === 'blocked' ? last.reason : null,
            dependenciesWithoutMerge: t.blockedBy.filter(id => latest.get(id)?.kind !== 'merge' || !latest.get(id)?.observedAt) };
        });
        const result = { run: values.run, tickets };
        if (values.target) {
          const paths = plan.tickets.flatMap(t => t.likelyFiles ?? []);
          if (plan.catalogPath) {
            const snapshot = inventory(plan.baseCommit, plan.catalogPath);
            const ids = new Set(plan.tickets.flatMap(t => t.requires ?? []));
            paths.push(plan.catalogPath);
            for (const entry of snapshot.entries) if (ids.has(entry.id)) paths.push(...entry.evidence.map(proof => proof.path));
          }
          result.drift = drift(plan.baseCommit, values.target, paths);
        }
        return result;
      }
      return { run: values.run, planSha256: digest(planBytes), tickets: plan.tickets, events,
        ...(values['revision-input'] && { planBase64: planBytes.toString('base64') }) };
    }
    if (command === 'extract') {
      const blob = db.prepare('SELECT bytes FROM blobs WHERE sha256=?').get(values.sha256);
      if (!blob || digest(blob.bytes) !== values.sha256) throw new Error('Missing or damaged evidence bytes');
      writeFileSync(values.out, blob.bytes, { flag: 'wx' });
      return { sha256: values.sha256, bytes: blob.bytes.length };
    }
    const files = (values.evidence ?? []).map(path => {
      const bytes = readFileSync(path);
      return { bytes, name: basename(path), sha256: digest(bytes) };
    });
    const data = JSON.parse(readFileSync(values.event));
    if (!nonempty(data?.eventId)) throw new Error('Expected a stable eventId');
    db.exec('BEGIN IMMEDIATE');
    const prior = db.prepare('SELECT payload, recordedAt FROM events WHERE id=?').get(data.eventId);
    const recordedAt = prior?.recordedAt ?? new Date().toISOString();
    const event = observation(data, plan, files, recordedAt);
    const payload = JSON.stringify(event);
    if (prior && prior.payload !== payload) throw new Error('Event ID already identifies a different observation');
    if (!prior) {
      for (const file of files) db.prepare('INSERT OR IGNORE INTO blobs VALUES(?, ?)').run(file.sha256, file.bytes);
      db.prepare('INSERT INTO events VALUES(?, ?, ?)').run(event.eventId, recordedAt, payload);
    }
    db.exec('COMMIT');
    return { ...event, recordedAt };
  } finally {
    db.close();
  }
}

try { console.log(JSON.stringify(execute(), null, 2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
