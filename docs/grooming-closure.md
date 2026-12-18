# Grooming delivery, closure and lint prevention on Graph

A grooming finding is **fixed** only when three independent facts exist, and a lint rule is **active** only after five verified stages. Graph builds both from Core records, signed provider observations and the authenticated actor. `grooming-record` no longer copies a `fixed`, `delivered`, `closed` or `active` claim from the caller. This page is the Graph counterpart of the Stacks pages [grooming-closure](../../PolyForge-Stacks/docs/grooming-closure.md) and [grooming-prevention](../../PolyForge-Stacks/docs/grooming-prevention.md) (Stacks PR #38, `c7bb777`). It reuses the shared ledger kernel (`appendLedgerEvent`, `checkClosure`, `foldLedger`, the prevention fold). Graph does not bundle `runtime/grooming-closure.mjs` or `runtime/grooming-prevention.mjs`, so their pure rules are ported in `src/plugin/grooming-closure.mjs`, `grooming-prevention.mjs` and `grooming-prevention-scan.mjs`.

## Who may state what

| Fact | Source Graph accepts | Never accepted from |
| --- | --- | --- |
| Accepted handoff, bound PR, finding status, source approvals, signed G5, merge request, PE review of the head, authors and executions | Core runs and decisions, and the project ledger the host writes | The recording actor |
| The actual merge (PR, head, merge commit, time) | The project's `grooming-observation` evidence provider, purpose `delivery-merge`, cross-checked with Graph's own `implementationMerges` record when the merge went through Graph | A `delivery` record the caller supplies |
| Post-merge state (commit on the default branch, not reverted, regression run, observation window, workaround removal, group end-to-end) | The provider, purpose `closure-observation` | The closure document |
| Closure and prevention decisions | The authenticated PE (human when required) of the `grooming-record` command; the reviewer, execution and roles are taken from the actor, never from the payload | A `verifiedBy` or `signature` the caller writes |
| Rule proposal | An authenticated LE, recorded as a Core decision of type `grooming_prevention_proposal` | A proposal inside the approval |
| Lint install, CI controls, scan | The provider, purposes `prevention-install`, `prevention-ci`, `prevention-scan` | A status or record |

An observation is the provider's answer to the exact request Graph sent: HMAC-signed with the provider's Paperclip secret, bound to company, project, repository, purpose and nonce, restating the subject, fresh within the provider's `maxAgeSeconds`. Nothing is added to the plugin configuration: the purposes ride on the existing provider kind, endpoint and secret. A provider that does not answer a purpose leaves that stage on **hold** with `grooming_evidence_unobserved`, naming the purpose.

## The entry point

All writes go through `grooming-record` (`recordEvents`) for an authenticated LE, PE or human owner. The command requires `projectId`, `expectedRevision` from `grooming-ledger`, and an `at` on each event (the retry key). `dryRun: true` runs every observation and check and returns the events the host would write without writing them. Run it first.

```json
{ "operation": "grooming-record", "projectId": "orders", "expectedRevision": 41, "dryRun": true,
  "events": [ { "type": "delivery", "findingId": "H-10", "runId": "<verification run>", "at": "2026-12-18T10:00:00Z" } ] }
```

The host gives the `activation` gate first (`grooming-remediation` and `downstream-grooming-enforcement`). Refused or rewritten: a `record`, `receipt`, `status` or `signature` field on a `delivery` or `prevention-status` event, a `closure` event, and the statuses `fixed`, `verified`, `delivered`.

## Delivery

`{ "type": "delivery", "findingId", "runId" }`. The host:

1. Loads the verification run (`verification@0.1.9` through `0.1.12`, same company) and its `grooming_handoff`. The supported routes are `verification`, `maintenance-contracted` and `maintenance-standalone`. Maintenance requires the exact routed run and ledger admission. Graph reconstructs the receipt from the admitted contract and candidate. [Standalone maintenance](grooming-standalone.md) additionally requires Verification 0.1.12, empty contract pins and the matching inventory and change observations. Other destinations stay on hold (`grooming_delivery_route_unproven`).
2. Verifies the handoff with the shared `verifyHandoffSource` against the source run's recorded units and the ledger, the run's accepted receipt, the PR binding and approved member, PE-confirmed findings, and the source run's current `approve-remedy` and `owner-approval` decisions.
3. Requires a G5 `accept` made by the human owner (or by the carried clean-sync grant whose source run G5 was the human owner's, for a delegated merge), a completed `request-merge` that binds that decision, the manifest and the exact head, non-empty contract pins and an exact-head PE review independent of the PR author.
4. Asks the provider for `delivery-merge` and requires `merged`, `mergedHeadSha` equal to the verified head, a merge commit, `mergedAt` not before the merge request, `observedAt` not in the future.
5. Writes a `grooming-delivery-merge-receipt` with the derived subject fields plus the observation reference (`observation.providerId`, `receiptId`, `digest`). It has no `keyId` or `signature`: its trust is the provider receipt. The event ID is `grooming-delivery:<run>:<finding>`, so a replay, by anyone and after the finding closed, is a no-op. One PR has one delivering run.

Call `grooming-inspect-delivery` with `projectId` and `runId` to preview the subject. It returns `route`, `subject` and `findingIds` or `delivery_unavailable` with the hold. Call `grooming-verify-prevention` with `projectId` and `ruleId` to recheck a rule. Both commands are read-only.

## Closure

`{ "type": "finding-status", "status": "closed", "findingId", "closure": { …the PE's own checks… }, "at" }` from an authenticated PE:

```json
{ "originalCheck": "pass", "originalCheckRef": "ci://original/1", "regressions": "pass", "regressionsRef": "ci://regression/1",
  "compatibility": "pass", "compatibilityRef": "ci://compat/1", "workaroundStillPrimary": false, "observationWindowElapsed": true,
  "observationWindow": { "status": "not-required", "evidenceRef": "window://none" }, "reviewedAt": "2026-12-18T10:20:00Z" }
```

The host builds the closure: kind `grooming-finding-closure`, the cited receipt digests (every receipt recorded since the last reopening), `deliveredRevision` (the last merge commit), `verificationRef`, and `verifiedBy`/`executionId` from the authenticated actor. It then requires:

* **Independence.** The PE holds `principal-engineer`, is not an author of the PR, the verification or maintenance tasks, the G5 decision or the source remedy, and the execution is new. Manual-origin grooming needs a human PE.
* **Observed facts.** The provider's `closure-observation` says the delivered revision is on the default branch and not reverted, that the cited `regressionsRef` ran and passed, and returns the observation window (equal to the PE's), the workaround removal (for a `workaround` finding) and the group end-to-end verification (for a group). Anything else is a hold.
* **Shared rules.** `checkClosureAgainstReceipts`, the group coverage check (every approved member, in stage order, in the approved revision) and the kernel's strict `checkClosure`: distinct evidence for each recheck, `compatibility: "unknown"` does not close, the window starts after the last merge, a reopened finding needs a delivery after the reopening.

Replaying a recorded closure is a no-op. A closed finding stays closed. Without receipts the closure is on hold with `grooming_delivery_missing`, or `grooming_delivery_route_unproven` when the finding's handoff went to a destination Graph cannot follow.

### Other statuses and reopening

`deferred`, `rejected`, `returned`, `unresolved` and `reopened` need a `reason` and a recorded, non-closed finding (`reopened`: a closed one, by a PE or the human owner). Pass an `eventId` for an idempotent retry. After reopening, the old receipt cannot close the finding: record a new delivery whose merge came after the reopening.

## Lint prevention

Lifecycle: `approve`, `install`, `ci-verify`, `validate`, `accept`; `rollback`, `reopen`, `decline` and `defer` leave it. Events are `{ "type": "prevention-status", "ruleId", "transition", "evidence", "at" }`. A caller `status`, `record` or `signature` is refused (`prevention_unverified`).

| Step | Actor | Evidence the caller names | What the host verifies |
| --- | --- | --- | --- |
| Propose | Authenticated LE | `{ "type": "prevention-proposal", "ruleId", "proposal" }` (not a ledger event) | A Core decision `grooming_prevention_proposal`. The proposal lists pattern, findings, standard, risk, scanner, CI check, exemption policy, rollback, installed files with digests and the violating and correct samples. No autofix or ambiguity |
| `approve` | Authenticated PE, human when the rule is high risk or the origin needs it, different from the LE | `{ proposalDecisionId, workRef, batchId, approvalSubjectDigest, peRisk }` | The decision is a current LE proposal for this rule; the accepted handoff for the batch authorizes the rule, proposals digest, approval subject and review mode; the approval time is inside `remediationApprovalMaxAgeDays` |
| `install` | LE, PE or owner | `{ pullNumber }` | The PR is bound to the approved delivery; the handoff binding (risk, decisions, review mode) holds at merge time; the provider's `prevention-install` shows the PR merged, the merge commit on the default branch, and exactly the approved files, with their digests, at the commit and at the head; the installer is not the approving PE. Each PR, commit and CI run is single use |
| `ci-verify` | LE, PE or owner | none | The provider's `prevention-ci`: the check is required on the protected branch for everyone with no bypass actors; the violating sample fails CI and blocks the merge with the expected diagnostics; the correct samples pass; an exempted occurrence passes under an exemption within the approved maximum; a rollback rehearsal reverts the install commit and passes. Four distinct runs |
| `validate` | LE, PE or owner | none | The provider's `prevention-scan`: every violating sample hit with exactly the expected diagnostics, no correct sample flagged, the scoped baseline has no unexpected match. For the built-in `polyforge-pattern-scan` adapter the answer carries the installed rule file, its digest must equal the approved one, and **Graph re-runs it** on the samples; a report that disagrees is refused |
| `accept` | Authenticated PE (human when required), independent of the proposer, the approval and the installing author, fresh execution | `{ checks: {approved, installed, ciBlocks, violationHit, correctClean, exemptionControl, rollbackControl: true}, evidenceRef }` | The approval is still current and the install is observed again at the default branch head |
| `rollback`, `reopen`, `decline`, `defer` | Authenticated PE | `{ reason, owner, evidenceRef, revisitCondition?, revertRef? }` | `decline` and `defer` name the condition to revisit, `rollback` names the revert. None of these states is active |

Exemptions (`exemption` events, PE) need an owner and an expiry within the rule's approved `maxDays`, on a rule whose installation was verified. A removed exemption must exist. Re-verify before relying on a rule: `verifyPrevention` (read-only) checks the chain links, the approval age and observes the install again; a rule whose files changed at the head is not active. Existing events folded before this change stay readable as `legacy` and never active.

## The provider contract

Graph POSTs `{ companyId, projectId, repository, runId?, purpose, subject, nonce }` to the provider endpoint. The provider returns `{ receipt, signature }` where `signature` is `sha256:` plus HMAC-SHA256 over the canonical JSON of `receipt`, and `receipt` is `{ id, providerId, kind: "grooming-observation", companyId, projectId, issuedAt, expiresAt, data: { nonce, repository, runId?, purpose, subject, result } }`. `subject` is echoed exactly. `result` per purpose:

| Purpose | `subject` | `result` |
| --- | --- | --- |
| `delivery-merge` | `repository, pullNumber, headSha, verificationRunId, handoffId, mergeCommitSha?` | `merged, mergedHeadSha, mergeCommitSha, mergedAt, observedAt, evidenceRef` |
| `closure-observation` | `findingId, deliveredRevision, regressionsRef, mergeCommits` | `onMain, reverted, regression {ref, result}, observationWindow, observedAt, workaround?, groupEndToEnd?` |
| `prevention-install` | `ruleId, generation, pullNumber, proposalDigest, files` | `merged, mergeCommitSha, mergedAt, observedAt, evidenceRef, installedBy {id, executionId}, files, headSha, mergeCommitOnHead, headFiles` |
| `prevention-ci` | `ruleId, generation, installCommitSha, checkName, branch, violating, correct, maxExemptionDays` | `installCommitSha, checkName, evidenceRef, observedAt, protection, runs {block, pass, exempt, rollback}` |
| `prevention-scan` | `ruleId, generation, installCommitSha, adapter, ruleConfigDigest` | `installCommitSha, adapter {id}, ruleConfigDigest, evidenceRef, observedAt, ruleText?, results, baseline` |

Tests: [`grooming-closure.test.mjs`](../tests/plugin/grooming-closure.test.mjs) drives real `verification@0.1.12` runs (ordinary and contracted maintenance) through G5, the merge request, the observed receipt, the PE closure, replay, reopening and the holds; [`grooming-closure-prevention.test.mjs`](../tests/plugin/grooming-closure-prevention.test.mjs) drives the lifecycle with the built-in scanner. The provider is an isolated double.

## Limits

* The merge, the post-merge state and every prevention observation rest on the operator's evidence provider. Graph does not call GitHub itself for these purposes. Without a provider that answers them, delivery, closure and activation stay on hold. This is intentional: there is no path that trusts the caller.
* A multi-PR group is verified per member and the provider observes the end-to-end result. Graph cannot observe the combined state itself.
* Standalone maintenance delivery and handoffs to `request-triage`, `bug-fast-lane`, `architecture-improvement`, `technical-design` or `implementation` are not provable on Graph. Those findings stay open until the work is handed to `verification` or `maintenance-change`, or is deferred, rejected or returned.
* The built-in scanner is not a parser (no alias tracking beyond import bindings, regex literals or calls in template expressions). For another adapter, or a rule file the provider does not return, the attested scan report is the evidence and Graph cannot re-run it.
* The verification and the closure PE are authenticated by Paperclip, not by a key. `humanPeReviewRequired` in a proposal is the LE's declaration reviewed by the approving PE.
* The `delivery` receipt of a run that Graph merged is checked against `implementationMerges`; a PR merged outside Graph relies on the provider alone.
