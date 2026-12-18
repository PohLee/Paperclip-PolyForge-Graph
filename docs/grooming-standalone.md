# Standalone maintenance on Graph

Standalone maintenance lets a private, behavior-preserving cleanup in a project that has **no product or technical contracts** reach `verification@0.1.12` with empty `contract_pins`. It exists for a project that has never published a contract, where the ordinary route cannot start because it needs a product pin. It is experimental, off by default and never inferred. When Graph cannot prove every condition below, the change **holds**. It does not fall back to the ordinary route and does not weaken it.

The shared rules live in the adjacent Stacks repository ([codebase grooming](../../PolyForge-Stacks/docs/codebase-grooming.md), [activation](../../PolyForge-Stacks/docs/grooming-activation.md)). This page covers what Graph adds: the trusted observations and the switches that enable them. For the general host setup, see [codebase grooming on Graph](codebase-grooming-host.md).

## What must be true

Every condition is checked by Graph's own observations. An agent, a tool call, a stored file or a PR description cannot supply any of them.

| Condition | Where it is enforced |
| --- | --- |
| Trusted service | The company's evidence provider signs the inventory and change claims. Graph also reads the project's contract layout and the pull request through the project's GitHub App with inspection permissions only. |
| Versioned activation | The operator's activation document names `standalone-maintenance-admission` and its prerequisites. |
| Explicit company opt-in | `codebaseGrooming.standaloneMaintenance: true` in the company's plugin configuration, in addition to `codebaseGrooming.maintenanceAdmission`. |
| Positive inventory of no contracts | A complete inventory of the repository at the admitted baseline lists no product and no technical contract (see below). |
| Single-member, private, no behavior change | The prepared maintenance contract declares it, and the observed change confirms `visibility: "private"`, `behaviorChange: "none"` and no contract impact. A contract that cites contracts, lists consumers or has several delivery members is not standalone. |
| Independent PE | The admitting principal engineer is not the preparer or the implementer, and cites the digest of the inventory the host recorded. |
| Real diff and merge baseline | Graph reads the pull request through GitHub. The merge base and the target must equal the admitted baseline. The provider's changed paths must equal GitHub's. |
| Trusted live observation | The inventory and the change are observed again at Verification start, G5, the merge request and immediately before the merge write. |

## Setup

1. Enable maintenance admission and standalone maintenance for the company:

   ```json
   { "codebaseGrooming": { "maintenanceAdmission": true, "standaloneMaintenance": true } }
   ```

2. Add `standalone-maintenance-admission` to the activation document ([activation](grooming-activation.md)). The activation draft lists every capability the host currently supports, so it includes this one once the opt-in is set. No other capability turns it on.
3. Configure a `grooming-observation` evidence provider for the project that implements the two `standalone-*` purposes below.
4. Configure the project's GitHub App with read access to the repository contents and pull requests. Graph reads the tree at the baseline and at the PR head, and reads the pull request. Set `contractsRoot` if the project does not use `knowledge/contracts`.

Without the opt-in, an activation entry or the service, the capability stays disabled with the reason shown by `grooming-capabilities`, and the shared host API refuses a standalone contract at preparation, at admission and at Verification start.

## Provider protocol

The provider answers the same signed envelope as the other grooming observations (`receipt` and an HMAC `signature`; see [the closure protocol](grooming-closure.md)). The request carries `companyId`, `projectId`, `repository`, a `nonce` and a `purpose`. The receipt must bind that nonce, the repository, the `purpose` and the run (`runId` is `null` for the inventory shown before a run record exists to cite). Its `subjectRefs` must name the observed commit or PR head.

| Purpose | Request adds | Answer `data` adds |
| --- | --- | --- |
| `standalone-inventory` | `commitSha` | `commitSha` and `inventory`: `{ kind: "contract-inventory", version: 1, projectId, repository, commitSha, observedAt, complete, sections: ["product", "technical"], sources: [...], product: [...], technical: [...] }` |
| `standalone-change` | `pr: { repository, pullNumber, headSha }`, `baselineSha` | `pr`, `baselineSha` and `change`: `{ observedAt, changedPaths, visibility, behaviorChange, contractImpact: { product, technical }, evidenceRefs: [...] }` |

`observedAt` can be no later than the receipt's `issuedAt`. The receipt must be fresh for the provider's `maxAgeSeconds` and carry no more than 64 KiB.

The provider cannot widen or narrow the facts Graph can read itself:

* **Inventory.** Graph adds every contract in its own audit log for the project (`contract.merged`) and every path under the project's contracts root in the repository tree at that commit. Any of these makes the inventory non-empty. A truncated tree makes it incomplete. The inventory's `sources` always include `paperclip-core-audit` and `github-tree:<commit>`.
* **Change.** `changedPaths` must equal the set GitHub reports for the pull request, including renamed-from paths, and the provider cannot supply the merge base or the target. Graph takes both from the GitHub snapshot (the PR's base is read against the current `main`). Only `visibility`, `behaviorChange`, `contractImpact` and `evidenceRefs` come from the provider. Graph adds its own GitHub evidence reference.

## Flow

1. **Prepare.** The LE prepares the `maintenance_contract` with the `applicability` declaration (`productContracts: "none"`, `technicalContracts: "none"`, `visibility: "private"`, `behaviorChange: "none"`, rationale) and a change kind that cannot touch a consumer: `proven-private-deletion`, `internal-rename` or `project-lint-rule`.
2. **Observe the baseline.** The PE runs `grooming-maintenance-inventory` (`projectId`, `runId`). Graph observes the inventory at the contract's `baselineSha` and records it as a Core decision of type `grooming_standalone_observation`. The command returns the inventory and its `applicabilityDigest`. It authorizes nothing.
3. **Admit.** An independent PE admits with `grooming.standalone: { kind: "standalone-maintenance-admission", version: 1, applicabilityDigest }`. Graph recalls the inventory it recorded under that digest, observes it again, compares it (ignoring only the observation time) and writes the result into the decision as `grooming.hostObserved.contractInventory`. A caller-supplied `hostObserved` is discarded. Any contract, an incomplete search, a changed inventory or an inventory Graph never recorded holds the admission.
4. **Implement.** The LE submits the candidate. Graph observes the change (diff, baseline, no behavior change, inventory at the head) and stores it in the attempt's output as `groomingStandalone.change`. A caller-supplied `groomingStandalone` is discarded.
5. **Carry.** `grooming-maintenance-receipt` returns `maintenance_admission_receipt` and `standalone_maintenance_admission`, rebuilt from the maintenance run's records. Start `verification@0.1.12` with the original `grooming_handoff`, both records, the exact PR head, every admitted acceptance and regression ID in scope, and `contract_pins: []`. Graph rebuilds the same admission and compares it field for field. Any other pins, a missing record or a different run holds the start.
6. **Verify and merge.** Verification, QA and the independent reviews run as usual. The PE review receipt, exact human G5 and the request-merge step still apply. Delegated merge never applies to standalone work.

## Rechecks

Graph observes the inventory at the PR head and the diff against the admitted baseline again, with fresh signed provider answers, GitHub snapshots and tree reads, at each of these points. A failure holds the run with the blocker code and the cause, and any later success starts again from the current facts.

| Point | Enforced by |
| --- | --- |
| Verification start | The shared host API, before the run exists. |
| G5 accept | `beforeDecision` and the shared G5 transition check, through `assertMergeAllowed` (`g5`). |
| `request-merge` | The shared transition check on the node's submission. |
| Immediately before the final write | The queued merge calls `assertMergeAllowed` (`merge-write`) on admission and again inside the GitHub merge authorization, and requires the exact human path. |

Withdrawing the activation or the opt-in also stops the run at each point. A change to the baseline, the head or the changed paths needs a new admission.

Blocker codes: `standalone_maintenance_evidence_missing` (nothing observed or unreadable), `_incomplete` (search not complete), `_stale` (older than the run's evidence age limit), `_mismatch` (another commit, PR head, baseline or diff) and `standalone_maintenance_not_applicable` (a contract, a public surface or a behavior change; return to the applicable grooming, product or technical approval).

## Wiring

* `src/plugin/grooming-standalone.mjs` supplies `services.groomingStandalone` (`observeContractInventory`, `recallContractInventory`, `observeChange`) and the capability entry. `grooming-host.mjs` adds it to `servicesFor` and `capabilitiesFor` and takes an injectable `readContractLayout` (default: the GitHub App reader).
* `src/plugin/grooming-evidence.mjs` verifies the two `standalone-*` provider purposes.
* The shared host API (Stacks `shared/adlc/runtime/host-api.mjs`) owns the admission rules. Graph adds no admission logic of its own. It enables the capability only when this service exists.
* Ordinary verification is narrowly adapted only for a run that carries a structurally valid standalone admission (`src/core/standalone-maintenance.mjs`): required-input presence of `contract_pins` in Core, the merge-discovery pin comparison, PR pin reading and the merge's pin and product-pin requirements. A run without that admission, and `code-delivery`, keep every pin requirement.

## Limits

* Experimental only. The activation level is `experimental` and no host release validates it.
* The provider is the only source for `visibility`, `behaviorChange` and `contractImpact`. Graph can show that the claim is signed and bound to the right commit, PR and baseline, not that the provider reasoned correctly. The exact human at G5 remains the final authority.
* A project with a contract the repository tree and the audit log do not show can only be caught by the provider's inventory. The provider's `sources` should name the registry it searched.
* The host reads at most the GitHub tree it is given. A truncated tree holds the change. There is no fallback listing.
* One member only. A grooming batch with several members, a group or an ordered delivery is returned to the ordinary route.
* Closure of the finding still needs the actual merge receipt and an independent PE check ([closure](grooming-closure.md)).
