// Project only information actually present in the scheduler snapshot.
export function schedulingView(scheduling) {
  if (!scheduling) return null;
  const snapshot = scheduling.snapshot ?? scheduling;
  const waits = Array.isArray(snapshot.waits) ? snapshot.waits : [];
  return {
    bindingLimit: snapshot.bindingLimit ?? null,
    nextAction: snapshot.nextAction ?? null,
    waits: waits.map(({ id, requestId, state, cause, owner, release }) => ({ id: id ?? requestId, state, cause, owner, release })),
    preview: snapshot.preview ?? null,
  };
}
