# Enable ADLC contract verification

G2 publishes the product section of a contract under `knowledge/contracts`. G3 and G4 publish its design and technical sections. The author opens a proposal PR for one gate from `contract/<type>-<slug>_<contractId>` to `main` and supplies its PR number to the publication node for that gate. PolyForge verifies the proposal and posts a commit status. A human or GitHub auto-merge merges the PR. The worker verifies the landed contract before recording a receipt. The legacy Host contract merge action has been removed.

## Start with the project's Paperclip connection

Select the GitHub repository in the Paperclip project and authorize its GitHub connection. PolyForge resolves the repository from the project's primary workspace. PR-producing tasks use Paperclip's managed `git` and `gh` under the active run's GitHub identity. Paperclip evaluates that identity's access at execution time. A project can set `githubAccess` to `paperclip` to select this mode even in a company that has an existing verifier App. With no company App this is the default. An existing configured repository must match the selected workspace.

Paperclip document approval, native PR authoring, and the repository's own GitHub Actions can use this setup. In Paperclip 2026.1117.0 the SDK restricts project Git credentials to host-issued project lifecycle and workspace operations. A plugin timer cannot use the project's connection to post a contract status, re-read the merged bytes for a receipt, inspect trusted G5 checks, or execute a merge. An admitted request remains pending at that boundary, including after someone merges the PR on GitHub. Downstream graphs requiring a verified contract pin must wait for that receipt.

## Configure an existing background verifier

1. Install a GitHub App on the project repository with **Metadata read**, **Contents read**, **Pull requests read**, and **Commit statuses write**.
2. Store the App's private key in Paperclip Secrets. Set `githubApp.appId`, `githubApp.installationId`, and `githubApp.privateKeyRef` in the company's plugin configuration.
3. Under `adlcProjects.<projectId>`, set `repository` to `owner/repo`, `githubRepositoryId` to the numeric GitHub repository ID, and `ownerId` to the Paperclip project owner's user ID.
4. All three gates are disabled by default. Set `contractPublication.validatorId` to `adlc-g2-reference-v1` and set each gate you use to `true`. The G2 contract ID prefix defaults to `PRC-`. Override it with `contractPublication.contractIdPrefix` using an uppercase letter, up to nine additional uppercase letters or digits, and a trailing hyphen.
5. Seed the contracts root with `INDEX.json` containing an empty JSON array for a new repository. Set `contractsRoot` or `contracts_root` if the repository uses a custom root. Use the Pack's ASCII contract paths and UTF-8 files. PRDs must use Latin letters. Acceptance files may contain localized text, including literal values in Gherkin steps and example tables.

| Gate | Enable flag | Commit status | Approval |
| --- | --- | --- | --- |
| G2 product | `contractPublication.g2` | `polyforge/contract-g2` | Configured owner approves the exact manifest revision through a Paperclip confirmation |
| G3 design | `contractPublication.g3` | `polyforge/contract-g3` | Configured human owner, or a design director in assisted or enabled full-auto mode with a passing frozen audit |
| G4 technical | `contractPublication.g4` | `polyforge/contract-g4` | Configured CTO agent set by `ctoId`, holding the role pinned by the run (`cto-caio` for the current Pack) |

For G2, the reference profile checks the PRD, `acceptance.feature`, optional `interaction-design`, generated `product/criteria.json`, `contract.lock.json`, and `INDEX.json`. A replacement keeps the original ID and folder. Each Gherkin scenario needs a unique `@AC-<number>` tag. G3 and G4 pin the current product receipt via `run.input.contract_pins` and publish their approved manifest deliverables. G3 preserves the interaction design approved at G2.

Start G3 with `g3-visual-contract@0.1.2` and supply exactly one product pin in `contract_pins`. Copy the run's pins into the design publication request. Merge discovery rejects missing or different request pins with `contract-pins-mismatch`. G3 verification requires a valid product receipt and reports `contract-product-missing` when it cannot resolve one.

## Optional defect case evidence

For a project with a trusted `defectCheck` and `evidenceAppId`, enable `adlcProjects.<projectId>.defectCaseEvidence` to display assertion-level evidence in the bug fast lane run details. This uses the existing CI results and has no effect on gate or merge policy. Leave the option unset for other projects.

Publish one JSON object as the GitHub check run's `output.summary` on each commit. For example:

```json
{"headSha":"<full commit SHA>","checkName":"defect","acceptanceId":"DEFECT-42","caseId":"export.large","executed":true,"assertion":"all requested rows are exported","result":"failed"}
```

Generate these fields from the actual test report. On the green commit use its SHA and `passed` for the same case and assertion. Use the fix proof's BDD ID when present, otherwise its DEFECT acceptance ID. A missing case, setup error, skipped assertion, or mismatched report yields unverified case evidence. Existing requirements for trusted CI, frozen tests and the current PR still apply.

## Optional required check

After the App posts its first status, add or edit a ruleset or branch protection for `main`. Under **Require status checks to pass**, select the context for the gate from the table and set the expected source to the PolyForge GitHub App. Require a context directly when every PR covered by the rule is a proposal for that gate. [GitHub ruleset status checks](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) · [GitHub branch protection](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)

GitHub applies required checks to the target branch. On a mixed-use branch, require an operator-managed workflow check that runs on every PR. The check should pass ordinary PRs and require a successful App-sourced status for the matching gate on the exact head for proposals touching `knowledge/contracts/**`. Include both paths of a rename and use the configured root when it differs. Configure the workflow to re-evaluate when the status changes. A workflow skipped by a path filter can leave the required check pending. [GitHub required-check troubleshooting](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)

The worker also verifies merged bytes on repositories without branch protection. See [Contract verification and receipts](contract-verification.md) for queue states, recovery, and the deployment transport probe.

## G5 implementation merges

G5 binds the implementation PR head and verification manifest revision to the current Decision Record. Core combines the trusted Pack risk floor with a head-bound `implementation-risk` evidence item and requires successful CI immediately before the merge. Manual mode requires the configured owner. Assisted agent approval requires an independent CTO (`cto-caio`), low risk, and complete review evidence. The trusted Host supplies the implementation merge adapter, its own credentials, and the PR author identity. Required CI covers the project's named checks, or every reported check if the project has no named checks.

In verification 0.1.10, owner and agent approval require the independent Security Engineer's current head review to match the combined report. Agent approval uses the latest completed `interrogate`, `deep-review`, `edge-cases`, and `security-review` attempts for that head. The G5 graph can also provide the equivalent combined evidence from `review-head`. Each blocking review must pass. Core forwards configured `ciPaths`, `riskRules`, and `neverAutoMerge` to the Pack's risk assessment. A never-auto-merge hit requires the configured owner. The receipt records the effective mode, risk, matched rules, review completeness, and whether agent approval was used.

Before using contract criteria, G5 checks that the index points to the folder from the latest receipt across all sections. It compares the lock digest and every file listed in the lock. For an older product receipt without a lock digest, G5 compares against the lock at that receipt's merge commit. A missing receipt, moved folder, edited or deleted file, or replayed lock blocks G5 with `contract-drift`. Restore the receipted bytes and index entry on main before opening a new proposal. See [receipt recovery](contract-verification.md).

Freezing a contract holds runs pinned to it. After reassessment, the trusted Host can update pins with the paused run digest. G5 requires a fresh decision, verification attempt, and review after a pin update.

The stock worker polls admitted G5 requests every minute for projects with `implementationMergeEnabled` enabled. Configure `githubApp` and the project's numeric `githubRepositoryId` and `repository`. Inspection requests repository-scoped read access to contents, pull requests, checks and statuses. The merge job also requests contents write access. GitHub branch protection still applies. If updating `main` fails without applying and `main` is still at the approved base, a later tick rechecks authorization and resends the same prepared commit. A changed approval of the same head resends that commit under the new approval. A changed head or a moved `main` prepares a new merge, and the earlier commit stays on record while it can still land. For agent approval, map GitHub logins to Paperclip agent IDs in the project's `githubAuthors`.

Pin `verification@0.1.10` for the eight-round review. The Security Engineer submits the head-specific security findings and the Principal Engineer includes them in the combined review. QA supplies the successful full-suite check name in `verification_manifest.regressionCheck`. Configure the matching project `regressionCheck` and numeric CI publisher `evidenceAppId`. Put the exact product and technical pins (and design pins when applicable) in a single fenced JSON block labeled `polyforge-contract-pins` in the implementation PR body. Every pin has `contractId`, `section` and `commit`. A changed PR or check requires fresh verification. Accepted QA exceptions return to QA for the missing evidence.

For `bug-fast-lane@0.1.1`, configure `defectCheck` on the same trusted CI publisher. The red commit must change the declared test paths, fail the named check and precede the passing fix head. The changed files from red to green must match the fix proof and preserve the frozen tests. For retrospective correction PRs, configure `correctionReplayCheck` with a JSON check summary containing `headSha`, `touchesGovernance` and `historicalChecks`. Each historical check must cite the evidence required by the correction. Both flows verify the current repository and head.
