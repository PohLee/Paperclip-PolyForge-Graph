# Hosted implementation delivery

Build Graph against PolyForge-Stacks commit `fff5a8a59f3fe929e969da8b885f5ee6946e4ca5` or its compatible successor. The installer fallback and CI pin that commit. An explicit Stacks source or adjacent checkout must also contain the new graph and delivery policy. Use the normal runtime upgrade and Pack activation process. Existing runs keep their definition and adapter bindings. This does not migrate an old E11 checkpoint or start another implementation.

New contracted implementation starts prefer 0.1.16 when available. Explicit versions and the opt-in scheduling graph retain their own routes. Readiness is independently reviewed. The PE specifies a single feasibility probe with one threshold and a normal budget of 15 minutes, capped at 60. The lead delegates to an independent developer and cites the assigned child and successful execution. Neither the plan nor the observation gets another supervisor review. The PE still routes both decisions. Use ordinary ticket tests for known defects.

## Project setup

Configure `adlcProjects[projectId].deliveryAgentIds` with the independent Paperclip developers eligible for assignment. An explicit empty list disables assignment. When omitted, discovery selects active, idle or running company engineers without a Graph role binding. The lead cannot be its own developer. Check the eligible IDs in `hostedDelivery.agents` before planning. Use separate developers for parallel work. Configure isolated project worktrees and the existing company recovery timer.

The lead records a versioned plan, exact baseCommit, assignment, acceptanceCheck, likelyFiles, blockedBy and contract pins. After approval, Graph creates child issues under the build lead and reconciles them on native execution events and recovery. Do not duplicate those issues manually. Work starts as dependencies finish. Overlapping writers and consecutive assignments to the same developer are serialized. Missing prerequisites hold only their consumers. Paused approval cards and runnable Epics receive separate recovery opportunities within the existing bounded batch.

Each developer works in an isolated checkout with the listed dependency commits and publishes a reachable green commit. Before completing the child, post a single JSON issue comment from that execution. Replace the example values with actual facts and include any additional fields required by the ticket acceptance policy.

```json
{"polyforgeTicket":{"ticketId":"T1","executionId":"heartbeat-id","worktree":"checkout","redCommit":"full-red-sha","greenCommit":"full-green-sha","selfReviewRef":"review-ref","functional":{"outcome":"pass","evidenceRef":"test-ref"}}}
```

Graph checks issue ownership, current attempt, comment provenance and successful native heartbeat. A missing, invalid or rejected result cannot unlock dependent work. A child can report a failed result using the same envelope with its executionId and outcome failed. The lead reads `hostedDelivery.tickets`, submits matching rows and records incomplete work explicitly. Graph never submits the ledger or signs decisions for the lead. A completed batch produces a single lead notification. Check an unknown creation outcome against the native issue before retrying.

## Repairs and CI

On a build review or implementation gate return, include an evidence item such as `{"kind":"rework_scope","ticketIds":["T1"],"ref":"review/7"}` only when the impact is established. Keep the plan identical. An absent scope, a changed plan, malformed ledger or ambiguous file paths disables reuse. Overlapping writers and downstream consumers rebuild together. For unrelated tickets a read-only developer child verifies the old evidence against the approved plan. It repeats the exact row with its own executionId or reports failure to trigger a fresh build. Unresolved checks wait. Integration, independent seats, contract and head checks remain mandatory.

After two returns, the primary payload of the affected task needs `repairDecision` with rootCause, choice and evidenceRef. For implementation gate returns record it on the new readiness assessment. This does not override a reset limit or a human decision.

Start CI when publishing the candidate. Supply the existing exact-head watcher handoff so independent review can proceed while CI runs. With the GitHub App configured, the run detail shows the observed candidate checks. The operator's `requiredChecks` list selects required names. Other results are advisory. With no list or an empty list all reported checks must pass. Missing required names block. Repository protection and the trusted regression gate still apply.

The run detail and scoped API expose stage durations, native execution and queue totals in milliseconds. Stage durations estimate elapsed time from attempts and decisions. Native execution totals can overlap. Time without execution subtracts the union of observed heartbeat intervals and includes approval waits. Unavailable native measurements are omitted. Independent reviewers receive only their limited review packet.
