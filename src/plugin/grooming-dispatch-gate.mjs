// Activation gate for automatic dispatch, resume and retry of grooming work (docs/grooming-activation.md).
//
// Grooming is opt-in. A grooming run, or an ordinary run that carries a grooming handoff, is dispatched,
// resumed or retried only while the capabilities it needs are active now. The adapter refuses every
// transition of such a run anyway; this keeps the host from waking agents for work that would be refused,
// and makes the stop visible. A run without grooming work never reaches the host's resolution.

/**
 * @param runBlocker  async (companyId, run) => { code, reason } | null — grooming-host.mjs `runBlocker`
 * @param blockedError  (code, reason) => Error — builds the refusal, a GroomingBlocked
 */
export function createGroomingActivationGate({ runBlocker, blockedError, warn = () => {} }) {
  // An activation that cannot be resolved holds the work. It never lets grooming through.
  async function blockOf(companyId, run) {
    try { return await runBlocker(companyId, run); }
    catch (error) { return { code: 'grooming_activation_unresolved', reason: error instanceof Error ? error.message : String(error) }; }
  }
  /** Throws when this run's grooming capabilities are not active. A missing or ordinary run passes. */
  async function assertRunActive(companyId, run) {
    const held = await blockOf(companyId, run);
    if (held) throw blockedError(held.code, held.reason);
  }
  /** Wrap a dispatch object. dispatchReady and dispatchAfterCommit hold with an action; retryNode refuses. */
  function wrapDispatch(inner) {
    async function held(companyId, engine, runId) {
      const block = await blockOf(companyId, await engine.getRun(runId));
      if (!block) return null;
      warn('Grooming dispatch held until the activation is active', { companyId, runId, code: block.code });
      return [{ runId, status: 'grooming_inactive', code: block.code, reason: block.reason }];
    }
    return { ...inner,
      async dispatchReady(companyId, engine, runId, ...rest) { return await held(companyId, engine, runId) ?? inner.dispatchReady(companyId, engine, runId, ...rest); },
      async dispatchAfterCommit(companyId, engine, runId, ...rest) { return await held(companyId, engine, runId) ?? inner.dispatchAfterCommit(companyId, engine, runId, ...rest); },
      async retryNode(companyId, engine, input) { await assertRunActive(companyId, await engine.getRun(input.runId)); return inner.retryNode(companyId, engine, input); } };
  }
  return { assertRunActive, wrapDispatch };
}
