// Graph adapter for the shared lifecycle decision contract (P0-3).
// It observes decision work the engine already produced and records how the new contract would differ.
// The engine's own routing keeps exclusive execution authority. Nothing here is allowed to change it.
import { decisionKernel } from './trusted-pack-adapters.mjs';

const { replayInput, runShadow, legacyGraphRoute, buildReplaySubjects, DECISION_CONTRACT_VERSION } = decisionKernel;

// The Stacks vector file this adapter was built against. A test fails when the two drift apart,
// so a vector change always ships to both hosts together.
export const decisionContractPin = Object.freeze({
  contractVersion: DECISION_CONTRACT_VERSION,
  vectorDigest: 'sha256:1b65d128282003f85c9a70b11e7bb48aa5645e6eec782269a9aadb971959acd5'
});

const legacyFromKind = kind => (kind === 'agent'
  ? { route: 'agent', human: false, decider: 'agent' }
  : kind === 'human' ? { route: 'human', human: true, decider: 'human' }
    : { route: 'blocked', human: false, decider: 'none' });

const ruleFor = (pack, type, mode) => pack.decisionRules?.find(rule => rule.type === type && rule.mode === mode);

/** Frozen legacy route for one pack node, for offline replay. Mirrors policyWork in src/core/engine.mjs. */
export function graphLegacyFor({ node, mode, pack }) {
  return legacyGraphRoute({ node: { role: node.role }, rule: ruleFor(pack, node.decisionType, mode) });
}

/** Replay every decision node of the given packs through the shared contract. Reads packs only. */
export function replayGraphPacks(packs) {
  return runShadow(buildReplaySubjects({ packs, host: 'graph', legacyFor: graphLegacyFor }));
}

/**
 * Observer for GraphEngine({ decisionShadow }). observe() receives frozen descriptors of decision work.
 * Live runs have no stable work item, delegation or risk record yet (P0-4a, P1-1), so the replay input assumes
 * low risk, complete evidence and no delegation. Every record says so.
 */
export function createDecisionShadow({ sink = () => {}, maxKeys = 5000 } = {}) {
  const seen = new Set();
  const records = [];
  return {
    records: () => records.slice(),
    observe(descriptors) {
      for (const descriptor of descriptors) {
        const subject = {
          id: ['graph-live', descriptor.runId, descriptor.nodeId, descriptor.phase, descriptor.mode].join('|'),
          host: 'graph', graph: `${descriptor.graphId}@${descriptor.graphVersion}`, node: descriptor.nodeId,
          mode: descriptor.mode, approvalMode: null, profile: 'live-no-delegation', legacy: legacyFromKind(descriptor.legacyKind),
          input: replayInput({ decisionType: descriptor.decisionType, mode: descriptor.mode, profile: 'no-delegation',
            modeLock: descriptor.legacyKind === 'blocked', workItemId: descriptor.runId })
        };
        const { records: [record] } = runShadow([subject]);
        const key = [subject.id, record.difference.kind, record.next?.outcome].join('|');
        if (seen.has(key)) continue;
        if (seen.size >= maxKeys) seen.clear();
        seen.add(key);
        const entry = Object.freeze({ ...record, runId: descriptor.runId, phase: descriptor.phase,
          assumptions: ['evidence-complete', 'risk-low', 'no-delegation', 'work-item-is-run-id'] });
        records.push(entry);
        try { sink(entry); } catch { /* a failing sink never reaches the run */ }
      }
    }
  };
}
