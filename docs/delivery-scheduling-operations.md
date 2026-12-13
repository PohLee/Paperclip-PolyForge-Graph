# Delivery scheduling operations

Phase 01 scheduling requires a paired Graph and PolyForge-Stacks release. Keep scheduling disabled until the paired release has passed parity and baseline comparison, the project's existing dispatchers have drained or been isolated, and pool shares and quota observation or a local budget have been verified. A missing or rejected baseline report blocks enablement.

Before a pilot, record the Graph and Stacks commits, Pack and kernel digests, and storage version. Preview the effective limits and their sources, queued work, active work, and next dispatch. Reducing a limit drains existing work; it does not terminate it. With no readable quota or local budget, capacity is limited to one active agent per pool.

An execution in an unknown state continues to hold capacity and resources. A timeout alone is not evidence of termination. Settlement requires the project owner; releasing its reservation also requires independent host administrator termination evidence. Reconcile the check handle and verify its result before releasing its resources.

For rollback, stop new scheduled admissions and drain or reconcile outstanding reservations and check handles before reverting the paired release. Preserve the scheduling tables and audit evidence; legacy dispatch slots and delivery limits remain separate. Do not resume legacy dispatchers while scheduled work may still be running.

These are rollout requirements, not a claim that all Phase 01 controls are available in this checkout. See the paired design in PolyForge-Stacks, `docs/delivery-optimization/design/01-flow-design.md`, sections 12 and 15.
