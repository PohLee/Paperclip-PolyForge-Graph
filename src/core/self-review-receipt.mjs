import { createHash } from 'node:crypto';
import { canonical } from './canonical.mjs';
import { latestAttemptArtifacts } from './artifact-output.mjs';

export function selfReviewKey(runId, nodeId, idempotencyKey) {
  return idempotencyKey && `self:${runId}:${nodeId}:${idempotencyKey}`;
}

export async function readSelfReviewReceipt(store, { runId, nodeId, idempotencyKey }) {
  const state = await store.read();
  return state?.idempotency?.[selfReviewKey(runId, nodeId, idempotencyKey)];
}

export function selfReviewRequestDigest({ expectedRunDigest, ...command }) {
  return createHash('sha256').update(canonical(command)).digest('hex');
}

// Older receipts stored only the Pack's validated Core command. Give the pinned
// adapter the node it reviewed so it can validate the input again. Core still
// compares the full validated command, actor and dispatch before returning it.
export function previousSelfReviewNode(receipt) {
  const node = structuredClone(receipt.result);
  const attempt = node?.attempts?.at(-1);
  if (!attempt?.selfReviews?.length) return null;
  const command = JSON.parse(receipt.fingerprint);
  attempt.selfReviews.pop();
  node.status = 'awaiting_self_review';
  if (command.revisedArtifact) {
    attempt.artifacts.pop();
    node.artifacts = latestAttemptArtifacts(attempt);
    if (command.revisedOutput !== undefined) {
      const prior = attempt.outputRevisions?.pop();
      if (!prior) return null;
      node.output = attempt.output = prior.output;
    }
  }
  return node;
}
