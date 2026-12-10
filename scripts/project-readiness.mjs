import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const git = args => execFileSync('git', ['--no-replace-objects', ...args], { maxBuffer: 64 * 1024 * 1024 });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fullId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const text = x => typeof x === 'string' && x.trim() !== '';

function relativeFile(path) {
  return text(path) && !/[\\:\x00-\x1f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
}

function pinnedCommit(base) {
  if (!fullId.test(base) || git(['rev-parse', '--verify', '--end-of-options', base + '^{commit}']).toString().trim() !== base)
    throw new Error('Supply a full base commit ID');
}

export function drift(base, target, paths) {
  pinnedCommit(base);
  const head = git(['rev-parse', '--verify', '--end-of-options', target + '^{commit}']).toString().trim();
  const mergeBase = git(['merge-base', base, head]).toString().trim();
  const changed = git(['diff', '--no-ext-diff', '--no-renames', '--no-relative', '--name-only', '-z', mergeBase, head, '--'])
    .toString('utf8').split('\0').filter(Boolean);
  const touched = [...new Set(paths)].filter(relativeFile);
  return { base, target: head, mergeBase, behind: Number(git(['rev-list', '--count', base + '..' + head])),
    changedPathCount: changed.length, matchingPaths: changed.filter(file => touched.some(p => p === file || file.startsWith(p + '/'))) };
}

export function inventory(base, catalog) {
  pinnedCommit(base);
  const verified = new Map();
  function blob(path) {
    if (!relativeFile(path)) throw new Error('Expected a repository-relative evidence file');
    const entry = git(['--literal-pathspecs', 'ls-tree', '--full-tree', '-z', base, '--', path]).toString().split('\t')[0];
    if (!/^100(?:644|755) blob [a-f0-9]+$/.test(entry)) throw new Error('Missing regular Git blob: ' + path);
    return git(['cat-file', 'blob', base + ':' + path]);
  }
  const bytes = blob(catalog), { entries } = JSON.parse(bytes);
  if (!Array.isArray(entries)) throw new Error('Expected catalog entries');
  const ids = new Set();
  for (const entry of entries) {
    if (!text(entry.id) || ids.has(entry.id) || !['capability', 'ddl'].includes(entry.kind) ||
      !['available', 'missing', 'deferred'].includes(entry.status) || !text(entry.owner) || !text(entry.trackingRef) ||
      !Array.isArray(entry.evidence) || !entry.evidence.length) throw new Error('Invalid or duplicate catalog entry: ' + entry.id);
    ids.add(entry.id);
    for (const proof of entry.evidence) {
      if (!verified.has(proof.path)) verified.set(proof.path, hash(blob(proof.path)));
      if (verified.get(proof.path) !== proof.sha256) throw new Error('Evidence digest differs: ' + proof.path);
    }
  }
  return { version: 1, baseCommit: base, catalog: { path: catalog, sha256: hash(bytes) }, entries };
}

function inspectPlans(snapshot, files) {
  const index = new Map(snapshot.entries.map(entry => [entry.id, entry]));
  const consumers = new Map();
  const plans = new Set();
  for (const file of files) {
    const plan = JSON.parse(readFileSync(file));
    if (!text(plan.id) || plans.has(plan.id) || !Array.isArray(plan.tickets)) throw new Error('Expected distinct named ticket plans');
    plans.add(plan.id);
    const byId = new Map(plan.tickets.map(t => [t.id, t]));
    if (byId.size !== plan.tickets.length) throw new Error('Duplicate ticket ID');
    const resolved = new Map(), visiting = new Set();
    function blockers(id) {
      if (resolved.has(id)) return resolved.get(id);
      const ticket = byId.get(id);
      if (!text(id) || !ticket || visiting.has(id) || !Array.isArray(ticket.blockedBy))
        throw new Error('Invalid ticket dependency: ' + id);
      if (!Array.isArray(ticket.requires) || !ticket.requires.every(text)) throw new Error('Declare ticket.requires in ' + file);
      visiting.add(id);
      const blocked = new Set(ticket.requires.filter(ref => index.get(ref)?.status !== 'available'));
      for (const dependency of ticket.blockedBy) for (const ref of blockers(dependency)) blocked.add(ref);
      visiting.delete(id);
      resolved.set(id, blocked);
      return blocked;
    }
    for (const ticket of plan.tickets) {
      for (const id of blockers(ticket.id)) {
        if (!consumers.has(id)) consumers.set(id, []);
        consumers.get(id).push({ plan: plan.id, ticket: ticket.id });
      }
    }
  }
  return Array.from(consumers, ([id, tickets]) => ({ id, status: index.get(id)?.status ?? 'unknown',
    owner: index.get(id)?.owner ?? null, trackingRef: index.get(id)?.trackingRef ?? null, tickets }));
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { base: { type: 'string' }, catalog: { type: 'string' }, plan: { type: 'string', multiple: true } } });
    if (!values.base || !values.catalog) throw new Error('Supply --base COMMIT --catalog PATH [--plan FILE ...]');
    const projectReadiness = inventory(values.base, values.catalog);
    console.log(JSON.stringify({ projectReadiness, blockers: inspectPlans(projectReadiness, values.plan ?? []) }, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
