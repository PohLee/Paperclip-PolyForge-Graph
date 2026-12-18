# Codebase grooming on Graph

Graph hosts ADLC `codebase-grooming@0.1.0` through the trusted ADLC Host API. The design and shared checks live in Stacks [`docs/codebase-grooming.md`](https://github.com/PohLee/PolyForge-Stacks/blob/main/docs/codebase-grooming.md). This page describes what the Graph host provides and what it still blocks.

**Experimental and off by default.** The shared capability matrix keeps `tested: false` until both hosts pass the activation scenarios. Review the [Paperclip installation constraint](grooming-installation.md) before configuring [company activation](grooming-activation.md). The host integration tests exercise the real Graph engine and ADLC adapter with simulated GitHub and evidence services. The PostgreSQL tests below cover storage and worker recovery separately. No test merges a real PR.

## Build requirement

The plugin embeds `shared/adlc/runtime/grooming.mjs`. The [installer](../install.sh) and [CI](../.github/workflows/graph.yml) pin the same Stacks commit. An adjacent `PolyForge-Stacks` checkout or `POLYFORGE_PACKS_SOURCE_DIR` overrides the installer download. Use the pinned revision to reproduce CI. A source pin alone does not authorize activation.

## Host services

`src/plugin/grooming-host.mjs` supplies the services the ADLC adapter requires. They are added to every scoped `forRun` service set in `worker.mjs`.

| Service | Graph behavior |
| --- | --- |
| `groomingCapabilities()` | Reports versioned support. `downstream-grooming-enforcement` needs a `grooming-observation` provider. `maintenance-admission` also needs `codebaseGrooming.maintenanceAdmission: true`. `grooming-merge-delegation` needs a readable migration 041 and an eligible project with a configured observer. Graph checks the individual project again at G5 and before the merge write. |
| `groomingActivation()` | Supplies the running host identity, company scope and operator document. The shared policy checks versions, prerequisites, acknowledgement and expiry. An absent or revoked opt-in prevents further grooming work, including after a restart. |
| `groomingLedger.read/append` | Stored in `grooming_ledgers` (migration 042), one row per company, Paperclip project and repository. Appends use one compare-and-set write on `revision`. Replays of an identical `eventId` are no-ops. A reused `eventId` with other content or a stale `expectedRevision` is rejected. |
| `groomingObservations` | Reads the current `main` head through the project's GitHub App, and decision times and supersession from Core. External facts come only from a signed answer of the configured `grooming-observation` provider (see below). Missing, unsigned, stale or mismatched evidence, or an unobserved head, holds the batch. |
| `resolveGroomingPeReviewReceipt` | Returns a `grooming_pe_review_receipt` built from the latest unrevoked Core `grooming_pe_review` decision bound to the exact repository, PR, head, handoff revision, subject digest and group revision. Recorded with `grooming-pe-review`. |
| `observeProtectedInputs` | For a project that opted in, compare signed inventories and changed paths with the recorded branch sync chain. Missing evidence of eligibility prevents delegation. Missing mandatory grooming evidence blocks both approval paths. |
| `groomingPrBindings` | Resolves `pr-binding` records across the company's project ledgers. A previously bound PR cannot omit or replace its handoff. |
| `verifyGroomingSettingsChange` | Resolves the PE and owner decisions named in `settingsChange.decisions.*.ref` as Core `grooming_settings_change` decisions. Each must be approved, unsuperseded and bound to the same change digest. The PE must differ from the requesting actor, and the owner must be an authenticated human owner. |
| `activeGroomingReviews` | Lists unfinished `codebase-grooming` runs of the same project and repository, with their next action. |

### Project isolation

Every ledger key is resolved by the host. The project must exist in the caller's company. The repository is `adlcProjects.<projectId>.repository` or the project's GitHub primary workspace, stored in lower case. A different caller-supplied repository is rejected. A grooming start must come from an issue of the same project as `grooming_request.projectId`.

## Entry points

Use **Company operations → Codebase grooming → Look up report and approval digests** or call `grooming-inspect` with `projectId` and `runId` to read those digests.

| Path | Operation |
| --- | --- |
| Graph issue command | `start` with `graphId: 'codebase-grooming'` and `input.grooming_request`. Starts with an `architecture-offer` source are accepted only from an offer answer. |
| Graph issue command | `decide` and `resolve-human-gate` accept a `grooming` object. Core stores it on the decision, `listDecisions` returns it and the result carries `decisionId`. The host replaces the `revalidate-approval` payload with its own observations. |
| Company command | `grooming-capabilities`, `grooming-activation-draft`, `grooming-offers`, `grooming-offer-answer`, `grooming-ledger`, `grooming-due`, `grooming-record`, `grooming-settings-decision`, `grooming-pe-review`, `grooming-merge-check`, `grooming-reconcile-offers`, `grooming-inspect`, `grooming-inspect-delivery`, `grooming-verify-prevention`. |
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

### Protected inputs on a branch sync

Graph uses the same HTTPS endpoint, HMAC envelope and freshness requirement for requests with `purpose` set to `protected-inputs`. The request carries `companyId`, `projectId`, `repository`, `runId`, `pr`, `grant`, `syncs` and `nonce`. The `grant` contains `id` and `approvedHeadSha`. The provider must echo the repository, run, purpose, PR, grant and nonce in `data`. Set `subjectRefs` to identify the current PR head.

For each entry in `data.syncs`, echo `syncId`, `headBefore`, `headAfter`, `baseBefore` and `baseAfter` from the request. Include `discoveryComplete`, both lists of repository paths (`protectedBefore` and `protectedAfter`) and a complete `changes` list. Use `status` and `path` for additions, modifications and deletions. Renames use `status: "renamed"`, `from` and `to`. A provider can also report a `repair`, `exception`, `release`, `contractOrPolicyChange`, `scopeChange` or `riskIncrease` as a boolean on each step.

Graph verifies the sync chain against migration 041 and compares the signed path list, including both sides of each rename, with the digest of paths it independently read from GitHub. Each step must be a clean two-parent merge of `main`, disjoint from the PR, and limited to `README.md`, `CHANGELOG.md` or Markdown under `docs/`. A changed path found in either protected inventory disqualifies the sync. Consecutive observations must agree on the inventory for their common head. Sync rows recorded before Graph stored the path digest require exact approval.

## Merge authority for grooming work

A run is grooming-origin when its lineage contains a `codebase-grooming` or `maintenance-change` run or a `grooming_handoff` input. A run is also grooming-origin when a handoff or handoff receipt in any project ledger of the company names the run, an ancestor run or the PR. Lineage follows parent workflows, parent runs and branch-sync grant sources.

* The adapter registry checks G5 before `decideNode` and `resolveHumanGate`, including native decisions and confirmations. The implementation merge executor repeats the checks on admission and immediately before the GitHub write.
* The host checks provenance, the exact PR binding and the current head, then calls the installed adapter's `assessGroomingMerge`. Missing evidence, a mismatched binding or an unavailable approval path blocks the operation. A grant never falls back to an unapproved merge.
* Every G5 and merge-write check asks the provider again with purpose `merge`. Without a provider, `downstream-grooming-enforcement` is disabled and grooming work cannot start downstream or merge.
* A PE records the exact-head review with `grooming-pe-review` (`runId`, `outcome: approve | revoke`, `evidenceRef`, `reason`, `idempotencyKey`). The host derives the repository, PR, head and handoff from the run. Authors of the grooming remedy or of the downstream run cannot review it. Manual-origin grooming needs a human PE. A revoke removes the receipt. The adapter also refuses a review by the agent that authored the change.
* To offer limited delegation, enable `adlcProjects.<projectId>.codebaseGrooming.mergeDelegation`, `syncApprovalEnabled`, `implementationBranchSyncEnabled` and `implementationMergeEnabled` on the project. Configure a GitHub App and an evidence provider that covers that project. Existing projects default to exact approval after a sync.
* The independent configured human owner can explicitly issue a one-merge grant on the original manual G5 decision. The grant expires after the source grooming run's `syncGrantMaxAgeHours`. Only a single low-risk delivery can use it. The host authenticates that decision, reconciles the current verification and recorded sync chain, checks for grant expiry, revocation and use, and requires a fresh PE review on the current head. The merge receipt records the grant used. The per-PR journal fences concurrent and uncertain writes.
* If the sync or grant fails to qualify, the configured human owner must confirm the exact head at G5. Effective high risk also requires human authorization. Mandatory evidence, live revalidation and the PE review apply on both paths.
* A Verification risk above the approved batch risk returns the work to remediation approval.

`grooming-merge-check` reports the path and its reasons without authorizing anything.

## Maintenance delivery

`maintenance-change` needs `codebaseGrooming.maintenanceAdmission: true` and a provider. Prepare and admit the maintenance contract, then record the candidate against that contract and admission decision. Start `verification@0.1.12` with the original handoff and the matching `maintenance_admission_receipt`. Before G5, record the new Verification run on `verify-maintenance`. Graph checks the exact head and the GitHub-observed diff against the admitted candidate and contract scope at G5 and before the merge write. A changed head needs a new admission, so Graph does not refresh a maintenance PR branch through the ordinary verification sync path.

For [standalone maintenance](grooming-standalone.md), the operator also enables `codebaseGrooming.standaloneMaintenance` and activates `standalone-maintenance-admission`. Only a private, behavior-preserving change with a complete, independently observed empty contract inventory can use this route.

Two company commands take `projectId` and the maintenance `runId`. After `prepare-maintenance`, use `grooming-maintenance-inventory` for a standalone change. The host observes and records the inventory at the prepared baseline. Review the inventory before citing its `applicabilityDigest` in the PE decision. After `implement-maintenance`, use `grooming-maintenance-receipt` for either route. Pass the returned receipt fields unchanged to Verification alongside the original handoff. Verification independently reconstructs them.

## Delivery, closure and prevention

Use [the closure and lint protocol](grooming-closure.md) for the signed provider responses, event shapes and required reviewers. `grooming-inspect-delivery` previews the exact verification subject. `grooming-record` with `dryRun: true` previews ledger changes. A merge receipt alone leaves the finding open until an independent PE checks the post-merge evidence. `grooming-verify-prevention` checks the current installation before a rule can be relied on.

## Known limits

* Remediation, downstream admission and merges need a configured `grooming-observation` provider. No such provider ships with Graph. The protocol is tested only against an in-memory double.
* Delivery integration tests drive the Graph engine from grooming through maintenance and Verification, signed evidence, G5, `request-merge` and the pre-write guard. They use in-memory SQL, GitHub and provider doubles.
* With `POLYFORGE_RUN_POSTGRES_TESTS=1`, [ledger tests](../tests/plugin/grooming-ledger-store.test.mjs) cover concurrent writes, isolation and reminder delivery. The [restart test](../tests/plugin/grooming-postgres-integration.test.mjs) uses PostgreSQL for Core run state, adapter bindings and the ledger. It interrupts the first ledger append and retries the same request from a fresh engine.
* A fresh installation on the Paperclip image pinned in [compose.e2e.yml](../compose.e2e.yml) fails at SQL validation. The first rejection is `CREATE FUNCTION` in [migration 026](../migrations/026_delivery_scheduling.sql). Direct PostgreSQL tests cannot certify plugin installation. See the [compatibility evidence and reproduction](grooming-installation.md). Keep the database integrity checks intact.
* Native Paperclip decision cards cannot carry the per-batch `grooming` payload. Record `approve-remedy` and `owner-approval` decisions with the Graph command. A native card answer is rejected by the shared checks.
* An identical retry of a recorded `revalidate-approval` decision uses its Core receipt and reconciles the ledger. A changed request, actor or dispatch needs a new decision.
