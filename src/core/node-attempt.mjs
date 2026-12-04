// Each submission or pre-submission abandonment occupies one entry in attempt history.
export function nextAttemptNumber(state) {
  return (state.attempts?.length ?? 0) + 1;
}

export function nodeAttemptNumber(state) {
  return state.status === 'pending' ? nextAttemptNumber(state) : state.attempts?.length ?? 0;
}

// A paused run can retain this identity for admission. The caller checks run eligibility.
export function activeDispatchAttempt(state) {
  if (!state) return null;
  const attempt = nodeAttemptNumber(state);
  if (!attempt) return null;
  switch (state.status) {
    case 'pending':
    case 'awaiting_self_review':
      return { attempt, phase: 'work' };
    case 'awaiting_supervisor_review':
      return { attempt, phase: 'supervisor' };
    default:
      return null;
  }
}

// Self-review continues on the producer's existing issue.
export function assignmentAttempt(state, phase) {
  const active = activeDispatchAttempt(state);
  return active?.phase === phase && state?.status !== 'awaiting_self_review' ? active : null;
}
