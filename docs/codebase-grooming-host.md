# Codebase grooming on Graph

Graph hosts ADLC `codebase-grooming@0.1.0` through the trusted ADLC Host API. The design and shared checks live in Stacks [`docs/codebase-grooming.md`](https://github.com/PohLee/PolyForge-Stacks/blob/main/docs/codebase-grooming.md). This page describes what the Graph host provides and what it still blocks.

**Registered for local validation.** The shared capability matrix keeps `tested: false` until the host activation scenarios pass. `tests/plugin/grooming-host-integration.test.mjs` runs the real Graph engine with the adjacent Stacks Pack and `createAdlcHostApi`. It covers audit-only runs, revalidation, handoff, downstream admission, the G5 and merge-write guard, maintenance admission, offer retry and visibility. The evidence provider, GitHub and the ledger database are in-memory doubles. No PR is merged. Production activation still requires a published Pack, the real PostgreSQL ledger checks and a real evidence provider.

## Build requirement

The plugin embeds `shared/adlc/runtime/grooming.mjs`. Build it with a Stacks checkout that contains the grooming release, either the adjacent `PolyForge-Stacks` checkout or `POLYFORGE_PACKS_SOURCE_DIR`. The Stacks revision pinned in `install.sh` and `.github/workflows/graph.yml` predates grooming. Update both pins only after that Stacks revision is published.

## Host services

`src/plugin/grooming-host.mjs` supplies the services the ADLC adapter requires. They are added to every scoped `forRun` service set in `worker.mjs`.

| Service | Graph behavior |
| --- | --- |
| `groomingCapabilities()` | Per company. `grooming-audit`, `grooming-remediation` and `architecture-grooming-offer` are enabled. `downstream-grooming-enforcement` is enabled only when a `grooming-observation` evidence provider is configured. `maintenance-admission` additionally needs the operator opt-in `codebaseGrooming.maintenanceAdmission: true`. `grooming-merge-delegation` is always disabled, with a reason. |
| `groomingLedger.read/append` | Stored in `grooming_ledgers` (migration 042), one row per company, Paperclip project and repository. Appends use one compare-and-set write on `revision`. Replays of an identical `eventId` are no-ops. A reused `eventId` with other content or a stale `expectedRevision` is rejected. |
| `groomingObservations` | Reads the current `main` head through the project's GitHub App, and decision times and supersession from Core. External facts come only from a signed answer of the configured `grooming-observation` provider (see below). Missing, unsigned, stale or mismatched evidence, or an unobserved head, holds the batch. |
| `resolveGroomingPeReviewReceipt` | Returns a `grooming_pe_review_receipt` built from the latest unrevoked Core `grooming_pe_review` decision bound to the exact repository, PR, head, handoff revision, subject digest and group revision. Recorded with `grooming-pe-review`. |
| `observeProtectedInputs` | Always returns no syncs. Graph cannot observe the protected inputs of a branch sync. |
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
| Company command | `grooming-capabilities`, `grooming-offers`, `grooming-offer-answer`, `grooming-ledger`, `grooming-due`, `grooming-record`, `grooming-settings-decision`, `grooming-pe-review`, `grooming-merge-check`, `grooming-reconcile-offers`. |
| Company operations UI | **Codebase grooming** lists pending offers with **Start full review**, **Review affected areas**, **Continue existing review**, **Later** and **Skip this time**. |
| Job | `grooming-due` sends each due reminder once per due key: observation reviews, exemption notices and cleanups, waiting offers and interrupted offer starts. Reminders are comments on the latest grooming issue of the project, or on the architecture issue for an offer. |

### Architecture follow-up offers

When a command or a user's read observes a completed `architecture-improvement` run, Graph calls `recordArchitectureCompletion` through the installed ADLC adapter. `grooming-offers` also reconciles completed runs that were not recorded. Replays return the same offer.

Only an authenticated human can answer an offer. A start choice reserves the scope, baseline, operator, settings and mode before launching an audit-only run on the architecture issue. The baseline is the observed `main` head unless the operator supplies `baselineSha`. If the start fails after the claim, the offer stays `starting` in the ledger. Due work then lists an `architecture-offer-start` item for the claiming operator, and `grooming-due` reminds them once on the architecture issue. Only that operator can choose **Resume audit start** with the same answer. Core reuses `grooming-offer:<offerId>` and the adapter restores the ledger link to the saved run. Another operator is refused. While another review of the project is active, a start answer returns `active-review-exists`.

### Self-review withholding

Until `first-assessment` completes, `le_self_review` is replaced by its digest in dispatch context, review packets, handoff snapshots, dashboard reads and command readbacks (`src/plugin/grooming-visibility.mjs`). This mirrors `groomingVisibleArtifacts`. `first-assessment` carries `freshContextRequired` in its review packet.

## Trusted grooming evidence

Graph pulls external evidence; it never accepts facts reported by the run, the caller or an imported receipt. An operator configures a provider with `configure-evidence-providers`:

```json
{ "id": "flags-and-prs", "companyId": "<company>", "kinds": ["grooming-observation"],
  "endpoint": "https://evidence.example.com/grooming", "maxAgeSeconds": 900,
  "projectIds": ["<project uuid>"], "secretRef": { "type": "secret_ref", "secretId": "<uuid>" } }
```

The endpoint must be https with no credentials or fragment, and `maxAgeSeconds` must be 1 to 86400. Only a `grooming-observation` provider may have an endpoint.

For each batch the host POSTs `{ companyId, projectId, repository, runId, batchId, purpose, baselineSha, currentSha, pr?, handoff?, nonce }`. `purpose` is `revalidate-approval`, `downstream-admission` or `merge`, and `currentSha` is the head the host observed. Redirects are refused. The provider answers `{ receipt, signature }`, where `signature` is `sha256:` + HMAC-SHA256 of the canonical receipt with the configured secret. The receipt must carry:

* `providerId`, `kind: "grooming-observation"`, `companyId`, `projectId`, `issuedAt` and `expiresAt`.
* `subjectRefs` naming `currentSha`.
* `data` echoing the nonce, repository, run, batch, purpose, head and PR.
* `data.facts`: the revalidation facts, including `externalEvidence` with `observedAt` no later than `issuedAt` and a boolean `complete`. When `main` moved since the baseline, add `comparisons` and `equivalenceProven`.
* For ordered delivery, `data.group`.

The host drops `decisions`, `baselineSha` and `currentSha` from the facts and supplies them itself. The receipt digest is kept on the revalidation as `evidenceReceipt`. Anything that does not verify holds the batch.

## Merge authority for grooming work

A run is grooming-origin when its lineage contains a `codebase-grooming` or `maintenance-change` run or a `grooming_handoff` input. A run is also grooming-origin when a handoff or handoff receipt in any project ledger of the company names the run, an ancestor run or the PR. Lineage follows parent workflows, parent runs and branch-sync grant sources.

* The adapter registry checks G5 before `decideNode` and `resolveHumanGate`, including native decisions and confirmations. The implementation merge executor repeats the checks on admission and immediately before the GitHub write.
* The host checks provenance, the exact PR binding and the current head, then calls the installed adapter's `assessGroomingMerge`. Missing evidence, a mismatched binding or an unavailable approval path blocks the operation. A grant never falls back to an unapproved merge.
* Every G5 and merge-write check asks the provider again with purpose `merge`. Without a provider, `downstream-grooming-enforcement` is disabled and grooming work cannot start downstream or merge.
* A PE records the exact-head review with `grooming-pe-review` (`runId`, `outcome: approve | revoke`, `evidenceRef`, `reason`, `idempotencyKey`). The host derives the repository, PR, head and handoff from the run. Authors of the grooming remedy or of the downstream run cannot review it. Manual-origin grooming needs a human PE. A revoke removes the receipt. The adapter also refuses a review by the agent that authored the change.
* Only the exact path exists. Delegation is disabled. A branch-sync grant is never passed to the assessment, and a branch-sync successor of grooming work never receives a grant. If a run still carries a grant, or the effective risk is `high`, only the authenticated human owner can accept G5. The merge write checks that the recorded G5 decision was theirs.
* A Verification risk above the approved batch risk returns the work to remediation approval.

`grooming-merge-check` reports the path and its reasons without authorizing anything.

## Known limits

* Remediation, downstream admission and merges need a configured `grooming-observation` provider. No such provider ships with Graph. The protocol is tested only against an in-memory double.
* The G5 guard tests seed the `prepare-g5` merge context into a real stored Verification run instead of driving every Verification node. Stacks covers those nodes.
* The ledger store and migration 042 are validated separately against PostgreSQL. The integration tests use an in-memory SQL double.
* Native Paperclip decision cards cannot carry the per-batch `grooming` payload. Record `approve-remedy` and `owner-approval` decisions with the Graph command. A native card answer is rejected by the shared checks.
* An identical retry of a recorded `revalidate-approval` decision uses its Core receipt and reconciles the ledger. A changed request, actor or dispatch needs a new decision.
* `maintenance-change` starts only when the operator sets `codebaseGrooming.maintenanceAdmission` and a provider is configured. The worker then advertises `maintenance-admission` to Core. Start admission is tested. The full maintenance-to-Verification receipt path has not been exercised on Graph.
* `grooming-merge-delegation` stays disabled. Graph cannot observe the protected inputs of a sync.
