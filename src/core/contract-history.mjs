// Receipts are ordered by publication. Later receipts cannot change which prior
// version was identifiable when a replacement was recorded.
const identity = ({ contractId, section, commit }) => JSON.stringify([contractId, section, commit]);
const series = ({ contractId, section }) => JSON.stringify([contractId, section]);

export function contractHistory(receipts) {
  const versions = new Map(), byCommit = new Map(), latest = new Map();
  const predecessors = new Map(), superseded = new Set();
  for (const receipt of receipts) {
    const { contractId, section, mergeCommitSha: commit } = receipt;
    const pin = { contractId, section, commit }, key = identity(pin);
    if (receipt.supersedes) {
      const group = byCommit.get(JSON.stringify([section, receipt.supersedes])) ?? [];
      const candidates = group.filter(row => !receipt.repository || !row.repository ||
        row.repository.toLowerCase() === receipt.repository.toLowerCase());
      const same = candidates.find(row => row.pin.contractId === contractId);
      const ids = new Set(candidates.map(row => row.pin.contractId));
      const previous = same ?? (ids.size === 1 ? candidates[0] : null);
      if (previous && identity(previous.pin) !== key) {
        predecessors.set(key, previous.pin);
        superseded.add(identity(previous.pin));
      }
    }
    const groupKey = JSON.stringify([section, commit]);
    if (!byCommit.has(groupKey)) byCommit.set(groupKey, []);
    byCommit.get(groupKey).push({ pin, repository: receipt.repository });
    versions.set(key, pin);
    latest.set(series(pin), key);
  }
  return {
    known: pin => versions.has(identity(pin)),
    current: pin => latest.get(series(pin)) === identity(pin) && !superseded.has(identity(pin)),
    predecessor: pin => predecessors.get(identity(pin)),
    follows(pin, ancestor) {
      const seen = new Set();
      for (let previous = predecessors.get(identity(pin)); previous; previous = predecessors.get(identity(previous))) {
        const key = identity(previous);
        if (seen.has(key)) return false;
        if (key === identity(ancestor)) return true;
        seen.add(key);
      }
      return false;
    },
  };
}
