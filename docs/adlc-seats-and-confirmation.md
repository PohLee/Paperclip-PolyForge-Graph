# ADLC model seats and confirmations

## Approval manifests

Set `adlcProjects[projectId].ownerId` in the company plugin configuration to the Paperclip user ID. A configured project uses confirmation for the `requirements-gate` in requirements-baseline versions 0.1.2 and 0.1.3. Other gates opt in through `confirmationGates[decisionType]`. Set `documentKey`, `acceptOutcome` and `rejectOutcome` there when the defaults differ from the gate's outcomes. The defaults target `approval-manifest`, map acceptance to `accept`, and map rejection to `hold` if present or `rework` otherwise.

The plugin requests a `human_only` confirmation against the latest issue document revision and rechecks the revision and owner membership before recording a decision. The interaction ID serves as the decision idempotency key. A replacement revision gets a fresh confirmation. For G2, the reviewed Pack artifact must reference the same document ID and revision before Core creates the confirmation. Approval requires the candidate to remain current. A rejection can still be applied when the candidate no longer matches. The existing Core human gate is available for projects and decisions without confirmation configuration.

## Model seats

An ordinary ADLC or Creative task can select a model without declaring a multi-seat group. Set the task's node ID under the project's `seats` to a named profile or a node override with `harness`, `model`, `reasoning` and an ordered `fallback`. With no override, dispatch uses the role's Paperclip agent. Declared group seats retain their graph constraints and require a configured group.

A project can configure `seatGroups[graphId]` as a list of groups keyed by node ID. The current requirements arena automatically groups candidate-a, candidate-b, judge and the optional judge-peer. Use named declarations for Goldfish and Council nodes when the Graph exposes them as dispatchable nodes. The pinned Graph's seat declaration sets its name, vendor constraints, minimum seats and unavailable policy. The dispatch resolver calls the installed Pack's constraint checker. A declared seat requires a matching project group. A configured group blocks if the installed Pack lacks these helpers.

Set `adlcProjects[projectId].arenaAgentIds` to the additional agent IDs authorized for just these tasks. Configure model vendors and canonical model identities. Use `strictReviewVendors: true` to require all distinct vendors. Review the recorded fallback or supply missing seats and resume a paused run.

G2 selects the first feasible combination in this order. Each seat uses a different actor and execution.

| Tier | Authors | Judges |
| --- | --- | --- |
| P1 | A, B | C |
| P2 | A, B | A, B in separate blind reviews |
| P3 | A, A | B |
| P4 | A, B | A or B |
| P5 | A, A | A |
| P6 | Insufficient independent seats | Pause for human intervention |

Letters represent model vendors. Every same-vendor pair needs different model IDs and distinct canonical families or known versions. Completed authors remain pinned. Once the first P2 judge submits, the second ballot is required.

The two judges work sequentially with opposite draft order. Each sees only the rubric and anonymous draft texts in the review packet. Submit `draft_a.text` and `draft_b.text` without identifiers. Submit `arena_report` or `arena_peer_report` with `left` and `right`, each containing an array of integer `scores` (0-10 in rubric order) and `feedback`. The final judge output includes `arenaFeedback` with per-draft totals, all feedback, disagreements and ties for the PM.

`adlcProfiles[profileName]` supplies company defaults. `adlcProjects[projectId].profiles[profileName]` supplies project profiles. `seats[nodeId]` can select a profile by name or contain a `profile` name and node overrides. An owner-started run can set `input.seatOverrides[nodeId]`. The dispatcher applies these layers in increasing priority above the Paperclip Agent's settings.

Callbacks on an existing dispatch require the agent to still hold the node's role binding. A model seat recorded for that attempt can also keep an agent that holds only the unnamespaced binding. After revoking a binding, restore it or retry the node. A harness and its fallbacks choose among Agents bound to the node's role. Model and reasoning overrides go in the new issue's adapter configuration. Set `effortFields[adapterType]` for the deployed adapters. The Paperclip 2026.1117.0 adapter sources use `claude_local.effort`, `codex_local.modelReasoningEffort` and `opencode_local.variant`. Confirm the resulting selections against real task executions. Use `modelVendors` to identify the provider for routed models and `adapterVendors` for adapters with a single provider. A vendor-constrained seat with unknown provider blocks.

The dispatch record captures requested configuration and fallback reason. Runtime completion events add the harness and model when reported. Missing runtime values are recorded as `unverified`. The dispatcher tries only ordered infrastructure fallbacks, rechecking the Pack constraints against other bound seats. A wait uses the first recorded unavailability for the current attempt and resume count as its start time. Set `waitDeadlineMs` for a wait policy. Reconciliation pauses the run for an owner once that deadline elapses.

Automatic runtime retry requires both a current dispatch receipt and a node explicitly listed under `sideEffectFreeNodes[graphId]`. The plugin checks the existing Paperclip issue before retry. For effectful nodes, retry remains held for operator reconciliation because the worker has no trusted head-specific PR or merge absence lookup. Live verification of Paperclip event fields and task-level adapter overrides is pending.

## Merge automation modes

Projects select `manual`, `assisted` or `full-auto` with `automationMode`. Core defaults to manual. A request for full-auto without `allowFullAuto: true` resolves to manual and emits `automation.mode_downgraded` for the run and decision. Merge receipts record the effective mode. Core verifies design and technical contract publications and reports a commit status. A human or GitHub auto-merge merges the PR. The trusted Host executes authorized G5 implementation merges. The G2 GitHub App verifies product proposals and observes merges performed by a human or GitHub auto-merge.

## Automation baselines

`engine.getAutomationMetrics({ projectId, from, to })` reports a half-open time window. The company overview displays the last 30 days for projects with Graph Runs.

- Gate wait time averages the elapsed time between a decision attempt becoming ready and its recorded decision. Samples enter the window at decision time. Historical attempts without a readiness event are omitted.
- Rework rate counts gate-triggered stage reworks and supervisor rework requests divided by those events plus node completions. The report also groups counts by graph and node.
- First CI pass rate counts passes among the first recorded terminal CI results for distinct repository and PR pairs. The trusted Host calls `recordCIResult({ runId, repository, pullNumber, headSha, executionId, result, actor })` for each observed CI execution.
- Auto-merge revert rate counts agent-approved implementation merges in the window with a recorded revert before its end, divided by all agent-approved implementation merges in the window. The trusted Host calls `recordRevert({ runId, mergeCommitSha, revertSha, actor })` after observing the revert.

Rates with no observations return a null value and include their sample counts. CI and revert baselines depend on the Host reporting those observations.
