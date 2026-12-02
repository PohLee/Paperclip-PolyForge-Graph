import { isDeepStrictEqual } from 'node:util';

const maps = ['packs', 'runs', 'deliveries', 'idempotency'];
const lists = ['audit', 'decisions'];
const controlLists = ['audit', 'outbox', 'intake', 'plans', 'goalHistory', 'knowledge', 'feedback',
  'evidenceReceipts', 'handoffs', 'shadowContexts', 'shadows', 'reviews', 'adjustments', 'escalations'];
const listSections = [...lists, ...controlLists.map(key => 'control.' + key)];
const sections = [...maps, ...listSections];
const collection = (state, section) => section.startsWith('control.')
  ? state?.control?.[section.slice(8)] : state?.[section];

function metadata(state) {
  const root = Object.fromEntries(Object.entries(state).filter(([key]) => !sections.includes(key)));
  if (root.control) {
    root.control = { ...root.control };
    for (const key of controlLists) if (Array.isArray(root.control[key])) root.control[key] = [];
  }
  return root;
}

// The root revision serializes decisions spanning multiple runs. Only changed
// records enter the SQL statement that advances that revision.
export function changedStateParts(before, after) {
  const changes = [{ section: '', entry: '', document: metadata(after) }];
  for (const section of sections) {
    const prior = collection(before, section) ?? {}, next = collection(after, section) ?? {};
    for (const [entry, document] of Object.entries(next)) {
      if (!Object.hasOwn(prior, entry) || !isDeepStrictEqual(prior[entry], document)) {
        changes.push({ section, entry, document });
      }
    }
    for (const entry of Object.keys(prior)) {
      if (!Object.hasOwn(next, entry)) changes.push({ section, entry, document: null });
    }
  }
  return changes;
}

export function assembleState(rows, prior = null) {
  const root = rows.find(row => !row.section);
  if (!root) return prior;
  const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
  const state = { ...parse(root.document) };
  if (Number(root.revision) !== state.revision) throw new Error('Graph state revision mismatch');
  for (const section of [...maps, ...lists]) {
    const previous = state[section] ?? prior?.[section];
    state[section] = lists.includes(section) ? [...(previous ?? [])] : { ...previous };
  }
  if (state.control) {
    state.control = { ...state.control };
    for (const key of controlLists) {
      if (Array.isArray(state.control[key])) state.control[key] = [...(prior?.control?.[key] ?? state.control[key])];
    }
  }
  for (const row of rows) {
    if (!row.section) continue;
    const bucket = collection(state, row.section), document = parse(row.document);
    if (document === null) { if (bucket) delete bucket[row.entry]; }
    else Object.defineProperty(bucket, row.entry, { value: document, enumerable: true, configurable: true, writable: true });
  }
  for (const section of listSections) {
    const list = collection(state, section);
    if (!list) continue;
    while (list.length && !Object.hasOwn(list, list.length - 1)) list.pop();
  }
  return state;
}
