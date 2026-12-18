# Codebase grooming on Graph

Graph hosts ADLC `codebase-grooming@0.1.0` through the trusted ADLC Host API. The design and shared checks live in Stacks [`docs/codebase-grooming.md`](https://github.com/PohLee/PolyForge-Stacks/blob/main/docs/codebase-grooming.md). This page describes what the Graph host provides and what it still blocks.

**Registered for local validation.** The shared capability matrix keeps `tested: false` until the host activation scenarios pass. Graph Core registration and an audit-only run have been exercised in memory. Production activation still requires a published Pack and host integration checks.

## Build requirement

The plugin embeds `shared/adlc/runtime/grooming.mjs`. Build it with a Stacks checkout that contains the grooming release, either the adjacent `PolyForge-Stacks` checkout or `POLYFORGE_PACKS_SOURCE_DIR`. The Stacks revision pinned in `install.sh` and `.github/workflows/graph.yml` predates grooming. Update both pins only after that Stacks revision is published.

## Host services

`src/plugin/grooming-host.mjs` supplies the services the ADLC adapter requires. They are added to every scoped `forRun` service set in `worker.mjs`.

| Service | Graph behavior |
| --- | --- |
| `groomingCapabilities()` | `grooming-audit`, `grooming-remediation` and `architecture-grooming-offer` are enabled. `maintenance-admission` and `grooming-merge-delegation` are disabled, with a reason. |
| `groomingLedger.read/append` | Stored in `grooming_ledgers` (migration 042), one row per company, Paperclip project and repository. Appends use one compare-and-set write on `revision`. Replays of an identical `eventId` are no-ops. A reused `eventId` with other content or a stale `expectedRevision` is rejected. |
| `groomingObservations` | Reads the current `main` head through the project's GitHub App and decision times and supersession from Core. Missing external evidence or an unobserved head holds the batch. |
| `groomingPrBindings` | Resolves `pr-binding` records across the company's project ledgers. A previously bound PR cannot omit or replace its handoff. |
| `verifyGroomingSettingsChange` | Resolves the PE and owner decisions named in `settingsChange.decisions.*.ref` as Core `grooming_settings_change` decisions. Each must be approved, unsuperseded and bound to the same change digest. The PE must differ from the requesting actor, and the owner must be an authenticated human owner. |
| `activeGroomingReviews` | Lists unfinished `codebase-grooming` runs of the same project and repository, with their next action. |

### Project isolation

Every ledger key is resolved by the host. The project must exist in the caller's company. The repository is `adlcProjects.<projectId>.repository` or the project's GitHub primary workspace, stored in lower case. A different caller-supplied repository is rejected. A grooming start must come from an issue of the same project as `grooming_request.projectId`.

## Entry points

| Path | Operation |
| --- | --- |
| Graph issue command | `start` with `graphId: 'codebase-grooming'` and `input.grooming_request`. Starts with an `architecture-offer` source are accepted only from an offer answer. |
| Graph issue command | `decide` and `resolve-human-gate` accept a `grooming` object. Core stores it on the decision, `listDecisions` returns it and the result carries `decisionId`. The host replaces the `revalidate-approval` payload with its own observations. |
| Company command | `grooming-capabilities`, `grooming-offers`, `grooming-offer-answer`, `grooming-ledger`, `grooming-due`, `grooming-record`, `grooming-settings-decision`, `grooming-merge-check`, `grooming-reconcile-offers`. |
| Company operations UI | **Codebase grooming** lists pending offers with **Start full review**, **Review affected areas**, **Continue existing review**, **Later** and **Skip this time**. |
| Job | `grooming-due` sends each due reminder once per due key: observation reviews, exemption notices and cleanups, and waiting offers. Reminders are comments on the latest grooming issue of the project, or on the architecture issue for an offer. |

### Architecture follow-up offers

When a command or a user's read observes a completed `architecture-improvement` run, Graph calls `recordArchitectureCompletion` through the installed ADLC adapter. `grooming-offers` also reconciles completed runs that were not recorded. Replays return the same offer.

Only an authenticated human can answer an offer. A start choice reserves the scope, baseline, operator, settings and mode before launching an audit-only run on the architecture issue. The baseline is the observed `main` head unless the operator supplies `baselineSha`. After an interruption the same operator can choose **Resume audit start**. Core reuses `grooming-offer:<offerId>` and the adapter restores the ledger link to the saved run.

### Self-review withholding

Until `first-assessment` completes, `le_self_review` is replaced by its digest in dispatch context, review packets, handoff snapshots, dashboard reads and command readbacks (`src/plugin/grooming-visibility.mjs`). This mirrors `groomingVisibleArtifacts`. `first-assessment` carries `freshContextRequired` in its review packet.

## Merge authority for grooming work

A run is grooming-origin when its lineage contains a `codebase-grooming` or `maintenance-change` run or a `grooming_handoff` input. A run is also grooming-origin when a handoff or handoff receipt in any project ledger of the company names the run, an ancestor run or the PR. Lineage follows parent workflows, parent runs and branch-sync grant sources.

* The adapter registry checks G5 before `decideNode` and `resolveHumanGate`, including native decisions and confirmations. The implementation merge executor repeats the checks on admission and immediately before the GitHub write.
* The host checks provenance, the exact PR binding and the current head, then calls the installed adapter's `assessGroomingMerge`. Missing evidence, a mismatched binding or an unavailable approval path blocks the operation. A grant never falls back to an unapproved merge.
* A trusted host integration may supply `groomingEvidence.observeBatch` and `groomingEvidence.resolvePeReceipt` on the worker context. The default deployment supplies neither. Agent input and project JSON cannot enable these functions.
* The observer receives company, project, repository, run ID, batch ID, purpose, baseline and current SHA, plus the handoff and PR when available. Return the same `projectId`, `repository`, `runId`, `batchId` and `currentSha` with fresh `facts` for the shared revalidation policy. Include open PRs, active callers, flags, experiments, migrations and rollback protections. Ordered delivery also needs the authenticated `group` history. The host provides the target SHA and decisions independently.
* The receipt resolver must authenticate a non-revoked PE approval of the exact handoff revision, subject, repository, PR and head. Manual grooming requires a human PE. Delegation remains disabled.

`grooming-merge-check` reports the path and its reasons without authorizing anything.

## Known limits

* Remediation can be selected and approved, but every batch is held at revalidation until a trusted external evidence observer exists.
* Native Paperclip decision cards cannot carry the per-batch `grooming` payload. Record `approve-remedy` and `owner-approval` decisions with the Graph command. A native card answer is rejected by the shared checks.
* An identical retry of a recorded `revalidate-approval` decision uses its Core receipt and reconciles the ledger. A changed request, actor or dispatch needs a new decision.
* `maintenance-change` cannot start, because `maintenance-admission` is not advertised.
