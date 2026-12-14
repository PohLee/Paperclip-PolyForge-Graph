# Paperclip Graph Runner · Delivery optimization index

2026-12-13 · Companion to Stacks PRD v0.5

The adjacent PolyForge-Stacks repository owns the [release contract](../../PolyForge-Stacks/docs/delivery-optimization/README.md), shared requirements and acceptance fixtures. Links assume sibling checkouts. For standalone use, read docs/delivery-optimization at the Stacks commit in the release manifest.

| Phase | Graph deliverables | Cases |
|---|---|---|
| [01 Scheduling](../../PolyForge-Stacks/docs/delivery-optimization/01-flow.md) | Project controls, cross-run reservations, cooldowns, dependencies, candidate queues and independent seats | F01–F27 |
| [02 Continuity](../../PolyForge-Stacks/docs/delivery-optimization/02-continuity.md) | Resumable jobs, evidence, invalidation, amendments, decisions, design checks and handoff | R01–R26 |
| [03 Efficiency](../../PolyForge-Stacks/docs/delivery-optimization/03-efficiency.md) | Explainable routing, scoped context, quota trends and reports | E01–E12 |

## Phase 01

The [Phase 01 design](../../PolyForge-Stacks/docs/delivery-optimization/design/01-flow-design.md) defines the paired release and baseline gate. Project activation remains disabled until a trusted project-scoped baseline report can be verified; the paired-release record below remains unverified.

- Consume versioned Pack policy. Preserve [Core dependency validation](../src/core/evidence-contracts.mjs) for each blocker format. Missing legacy fields never release edges. Require F27 baseline comparison before rollout. Keep mandatory per-ticket reviews, human gates, exact evidence and existing stops.
- Show company, project, Wave and pool limits, reviewer capacity, rate and effective source. Preview effects on active and queued work and next dispatch. Enforce authority.
- Apply [admission](../src/plugin/dispatch-admission.mjs) and [dispatch lifecycle](../src/plugin/dispatch-lifecycle.mjs) at all entry points. Reserve company, project, resource, Wave and role capacity together. Include retries, batches, child issues and recovery. Let existing work drain after reductions.
- Version the implementation Pack. Lead requests work, the plugin dispatches and verifies non-Lead execution. End the waiting parent and reacquire on resume. Promote verified subsets in branch order. Preserve the full Epic ledger and gates. Internal review binds base and SHA separately from official PR review.
- Preserve [delivery limits](../src/core/delivery-limits.mjs), formal regression budgets and stop decisions. Include legacy occupancy and shared accounts. Separate candidate and Epic budgets. Persist windows and clocks in the [engine](../src/core/engine.mjs) and seat handling. Distinguish queues, cooldown, absence and timeout. Require owner settlement and termination proof.
- Estimate approved repair time. Credit first checks, verified repairs and promotions only. After reductions segment before unstarted Waves with approval. Carry idle time and cumulative counts. Distinguish local rework, explicit implementationCorrections and runResets. Excess reset stops the run and continuations. Excess correction stops delivery.
- Reuse configured [host check runners](host-check-runner.md) and authorized handles. Track resources separately from agents. Show checked SHA, environment, exit status and next owner.
- Create independent reviewer issues. Exclude developers and integrators. Check actual identities and isolate views. Verify critical behavior before reserving seats. Store original findings separately from the restricted merged ledger. Preserve votes, recheck isolation, closure evidence and no-improvement counts. Replay shared property fixtures against real scheduling paths.

## Phase 02

See the [Phase 02 continuity design](../../PolyForge-Stacks/docs/delivery-optimization/design/02-continuity-design.md).

- Extend [review views](../src/plugin/review-context.mjs), [dispatch state](../src/plugin/dispatch-state.mjs) and [recovery store](../src/plugin/pack-runtime-recovery-store.mjs). Connect issues, heartbeat, attempts, resources, proof and decisions. Preview reconciliation. Preserve historical costs without overwriting current state.
- Verify incoming project, contracts, digests, freeze and remaining budgets. Transfers convey no credentials. Freeze outbound dispatch and retain source history. Bind each freeze to one handoff ID and receiving instance. Require refusal proof from that ledger to thaw. Acceptance and refusal are exclusive. Support reverse transfer and R16 negative controls.
- Keep exact-version gates and separate blind, differential and replacement reviews. Store decision events by delivery. Export scoped, rebuildable decisions.tsv with approval, execution and replacement links. Verify transferred sequence and digest.
- Apply the [screenshot matrix contract](../../PolyForge-Stacks/docs/delivery-optimization/screenshot-matrix.md) only to confirmed frontend changes. Hold uncertain impact for PE. No matrix jobs or charges for unrelated work. Preserve baseline checks. Expose host and optional codex-capture providers, capability preview and explicit fallback policy. Verify the actual worker and same-session evidence. Track matrixRuns independently.
- Version the Creative integration. Require independent initial visual observations before exposing automated details. Keep visual and behavioral opinions separate. Verify signed manifests and retain all attempts. Same-build retries cannot erase defects.
- Use one snapshot and askId set for progress, the [four-part final message](../../PolyForge-Stacks/docs/delivery-optimization/voice.md) and scoped evidence. Refresh on reopening or invalidation.

## Phase 03

See the [Phase 03 efficiency design](../../PolyForge-Stacks/docs/delivery-optimization/design/03-efficiency-design.md).

- Explain eligibility and fallback in [seat dispatch](../src/plugin/seat-dispatch.mjs). Compare requested models and heartbeat identities. Separate unknown identity, quota and price. Cooldown delays startup without changing diversity eligibility.
- Keep queues, handoffs, costs and quality scoped to the project. Protect restricted material in reports, issues, logs and exports. Do not expose other tenants' activity.
- Export policy, cohort, coverage and denominators. Keep prior attempts, allocations and window sources. Reproduce E09 and measure P3-06 from existing events only. Count matrix rows separately by build. Disabling automation preserves history.

## Paired release record

Attach accessible results for every case on both hosts. Empty cells mean unverified.

| Phase | Stacks commit and Pack digest | Graph commit and storage version | Portable results | Graph results | Differences | Decision |
|---|---|---|---|---|---|---|
| 01 | Pending | Pending | Unverified | Unverified | Pending | Disabled |
| 02 | Pending | Pending | Unverified | Unverified | Pending | Disabled |
| 03 | Pending | Pending | Unverified | Unverified | Pending | Disabled |

Keep old runs pinned. Read old storage before enabling changes per project. On incompatibility, overdispatch or invalid signoff stop new dispatch, preserve active work and evidence and follow the phase rollback procedure.

## Host foundation status

The repair adds atomic capacity and continuity components, private decision export
storage, native execution observations and authenticated inspection routes. Source
validation is separate from production activation: the native reader still lacks
complete authoritative eligibility and a demonstrated legacy/native-wake exclusion
mechanism. Scheduled apply and Creative 0.2 remain unavailable. Review run IDs are
not treated as proof of isolated model sessions.

The paired Stacks implementation records the remaining interfaces in
[Host capability gaps](../../PolyForge-Stacks/docs/delivery-optimization/design/host-capability-gaps.md).
Paperclip live testing is paused. Disposable PostgreSQL and fake-SDK results do
not replace the 130 required live-host records or a new independent Council verdict.

Council R4 follow-up binds admission identity to the retained approved plan,
graph pin and complete group. Native fact contradictions are rejected. Pending
starts are counted once by the shared kernel; durable actual starts remain in
the rolling history. Candidate completion requires terminal native state,
proof-backed transition and bound start/finish observations. An active execution
can only return an in-flight result. Observation-recording errors are warned
without interrupting the pre-existing recovery handler.

The requested main baseline has no `implementation-continue` workflow: its
0.1.0 version is a new scheduled continuation, so its activation gate remains.
Existing `implementation@0.1.14` keeps its legacy admission path. Host-persisted
capacity, unit dispatch and ancestor bindings also fence scheduled work even if
its optional scheduling marker is absent.

Post-thaw capacity remains blocked until an epoch-aware bridge is integrated.
Takeover after a persisted freeze/thaw also remains unavailable until acquisition
is represented by an authorized replayable event. These are explicit recovery
capability gaps; this repair does not claim to have implemented either path.

The R5 follow-up refuses missing or malformed native active-ticket evidence;
augmenting it with proposed tickets cannot turn unknown work into an empty
snapshot. Retry fingerprints retain original request/group bindings as well as
derived atomic membership. A proved-never-started entry retains occupancy and
cost commitment until release and settlement, without consuming a pending start.

Authenticated observation callbacks retry serialization failures and deadlocks
at most three times. A final failure is logged as not recorded, not deferred;
legacy recovery still proceeds and missing execution evidence still blocks
verification. Durable retry/backfill is not implemented, and later heartbeat
snapshots cannot manufacture historical checkout proof.

The issue lookup and checkout-owner APIs propagate transaction deadlocks and
serialization errors to that same bounded retry. Other checkout failures remain
unproved and receive a scoped warning. Native overlap exceptions require typed
boundary reference arrays and a nonempty named combined check; the shared
kernel applies this shape requirement to both the planned and active tickets.
