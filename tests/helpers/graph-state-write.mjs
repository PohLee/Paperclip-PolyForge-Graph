import { assembleState } from '../../src/plugin/state-parts.mjs';

// Worker fixtures share a live Core document with the test. Apply the same batch
// as the PostgreSQL adapter so later host calls observe its revision.
export function graphFixtureWrite(state, args, save) {
  const [, revision, changes, expected] = args;
  if (changes === undefined) return { rowCount: state ? 0 : 1 };
  if ((state?.revision ?? 0) !== expected) return { rowCount: 0 };
  save(assembleState(JSON.parse(changes).map(row => ({ ...row, revision })), state));
  return { rowCount: JSON.parse(changes).length };
}
