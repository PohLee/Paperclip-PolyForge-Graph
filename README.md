# Paperclip PolyForge Graph

A versioned Graph engine and [Paperclip](https://github.com/paperclipai/paperclip) plugin. Core `0.8.13` executes Pack rules and records decisions; Paperclip supplies company scoped issues, agents, run identity, durable plugin storage, and the UI. The sibling [PolyForge-Stacks](https://github.com/PohLee/PolyForge-Stacks) repository supplies `adlc@1.0.0` and `creative-team@1.0.0`. Check it out alongside Core before building. See the [architecture follow-up and verification](docs/architecture-followup-2026-10-30.md), [enhancement operations guide](docs/enhancement-operations.md), and [Shadow runtime and recovery](docs/shadow-runtime-2026-10-30.md) before using it. Core `0.8.10` is the workflow-composition release candidate; Docker acceptance is required before publication.

New evidence contracts enforce criterion coverage, human exceptions for unverified criteria, accepted architecture references, and final PR-head report consistency. Implementation can choose backend, frontend, fullstack or parallel and hand off one integrated candidate. Architecture and code delivery are optional graphs. The executable [host check runner](docs/host-check-runner.md) supplies setup, bounded feedback, command/agent checks and logs. Release remains process-only with pipeline unselected. See [implementation and validation notes](docs/evidence-contracts-0.4.0.md) for migration and test limits.

Core 0.5.0 adds an isolated initial review view, dispatch context size inventory, durable handoff snapshots, an adapter-driven behavior comparison harness, an observable human intervention ledger, and background check handles.

Core 0.6.0 adds validated request triage and follow-up links, acyclic ticket plans with `readyWorkTickets` and integrated completion proof, optional project-local verification profiles, and evidence requirements before a repeated-error improvement is graduated.

Core 0.7.0 adds optional technical design, comprehension, multi-axis audit and pinned-code drift contracts. The design gate requires each finding's disposition; implementation can reference the accepted design version. The host authenticates fresh review sessions, source reads, the repository SHA and code observations. See the [ADLC evidence contracts](https://github.com/PohLee/PolyForge-Stacks/blob/main/shared/adlc/policies/evidence.md).

Delivery scheduling is under development and remains disabled pending the paired release and verified project baseline. See the [delivery optimization index](docs/delivery-optimization.md).

Codebase grooming (`codebase-grooming@0.1.0` in `adlc@1.1.0`) is experimental and off by default. Review the [Paperclip installation constraint](docs/grooming-installation.md) and [activation requirements](docs/grooming-activation.md) first. [Codebase grooming on Graph](docs/codebase-grooming-host.md) covers the audit, maintenance, merge and closure checks.

See [hosted implementation delivery](docs/hosted-delivery.md) for the 0.1.16 Spike, developer assignment, scoped rework, CI and timing contracts.

## Install into an existing Paperclip instance

Use Node.js 24.11 or newer, npm, and Git. On Windows, run the commands in Git Bash. The Paperclip server must be able to read the checkout, and its CLI profile must have permission to install plugins.

```sh
git clone https://github.com/PohLee/Paperclip-PolyForge-Graph.git
cd Paperclip-PolyForge-Graph
sh ./install.sh
```

The script installs the locked dependencies, builds the plugin, and calls the Paperclip `2026.1117.0` CLI to register the local directory. It builds with `POLYFORGE_PACKS_SOURCE_DIR` if set, otherwise with the adjacent `PolyForge-Stacks` checkout if present. If neither is available, it uses Git to fetch the pinned Stacks revision into a temporary directory. Keep the Graph checkout at its installed path. In Paperclip, confirm the plugin is **Ready**, then enable the Packs you need under **Company operations → Packs**.

Pass Paperclip CLI options after `--` to select a different profile or API base, for example `sh ./install.sh -- --profile local`. For a container or remote server, run `sh ./install.sh --build-only`, make the built package visible to the server, and enter the server-side directory in Paperclip's Plugin Manager. The included Compose demo uses `/opt/polyforge/plugin`.

## Package for npm distribution

From a Graph checkout with the matching Stacks source, run `npm ci` and `npm pack`. The `prepack` hook builds the plugin and its embedded catalog. The archive includes `dist/`, SQL migrations, and the license. End users of the published package will not need a Stacks checkout.

After the Docker acceptance and distribution review are complete, remove `"private": true` from `package.json` in the release checkout. Rebuild and inspect the archive with `npm pack --dry-run`. Log in with an npm account authorized to publish under `@pohlee` and run `npm publish --access public`. See [npm's scoped publishing guide](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages/).

Once the package is published, install the version from Paperclip's Plugin Manager or run the [Paperclip CLI](https://docs.paperclip.ing/reference/cli/plugin/):

```sh
paperclipai plugin install @pohlee/paperclip-polyforge-graph --version 0.8.13
```

## First access to the local demo

The Docker demo at [http://localhost:3310/auth](http://localhost:3310/auth) requires a Paperclip login. If you ran the E2E harness, its synthetic owner login is saved locally in ignored `.e2e/auth.json` (`email` and `password`); read that file on your own machine and do not share its contents. After signing in, open [Graph runs](http://localhost:3310/POLAAAA/graph-runs) for the validated demo company. The latest harness company and root issue IDs are in ignored `.e2e/result.json`.

A newly registered personal account has no organization access until an existing company owner or admin invites it. In Paperclip, use **Settings → Members → Invites** to create a single-use invitation link, then accept the link with that account and complete any required approval. Seeing **No organization access** after sign-in means that account has no active company membership; signing in with a different account does not transfer membership.

## Workflow composition (feature branch)

Opt-in workflow input/output contracts, the shared `createWorkflowRuntime` entry point,
the Paperclip `workflow-run` Agent tool, and exact-version child workflow nodes are
described in [Workflow composition](docs/workflow-composition.md). UI/API starts and
Agent starts retain the existing identity, evidence and approval checks. Long-running
calls return a run handle; a human wait is not completion. Try the local fixture with
`node examples/workflow-composition/run.mjs`. This fixture does not run real engineering
checks or prove acceptance on a live Paperclip instance. Existing ADLC Packs require a
new reviewed release to opt in; their trusted adapter requirements remain in force.

## November P0 hardening candidate

The [implementation and verification ledger](docs/p0-hardening-completion-2026-11-19.md)
records approval snapshot guards, assigned-issue effect recovery, lifecycle admission,
workspace lease primitives and the MCP inventory checker. Human gate and rework-limit
resolutions require the displayed `expectedDecisionId` and `expectedRunDigest`.
Declared exclusive workspace writes require physical Host fencing and currently fail
closed; undeclared legacy work remains unmanaged. This source candidate needs its own
target Host and PostgreSQL acceptance before release.

## Temporary agents

Core 0.8.5 implements [Sub-Agent and Shadow-Agent rules](docs/temporary-agents.md). Sub-Agents use fresh task sessions; Shadow-Agents use independent sessions with a frozen parent context snapshot and Core-selected decision records. Both are temporary executions and never create organizational positions. Independent review uses Sub-Agent; snapshot research and analysis use Shadow-Agent. Native fork and write delegation remain unavailable, native Agent permissions are inherited, and native cancellation is unsupported. See the [snapshot validation record](docs/shadow-agent-snapshot-acceptance-2026-10-30.md) for tested behavior and remaining host limitations.

## What is included

The [architecture deepening record](docs/architecture-deepening-2026-10-30.md)
describes the durable Shadow lifecycle, Core-owned Work Plan reconciliation and
Pack registry, together with their regression and Docker acceptance evidence.

Core 0.8.6 concentrates human Decision Handoff and Context Receipt checks.
The [ADLC Creative Team Pack](https://github.com/PohLee/PolyForge-Stacks/tree/main/shared/adlc-creative-team)
enforces exact reviewed Artifact Lineage, including rejecting older campaign
assets and reviews with the same IDs. See the
[follow-up record](docs/architecture-followup-2026-10-30.md) for tests and limits.

- `src/core`: host independent Graph engine with pinned Pack snapshots, bounded review and rework, versioned evidence, product memory, human escalation, and append only decision records.
- `src/plugin`: Paperclip SDK v2026.1106.0 adapter. It installs managed skills and agents, binds roles to real actors, and creates assigned child issues for ready nodes. Paperclip's issue-assignment wakeup starts execution; the plugin verifies authenticated callbacks against the matching issue checkout and current Graph attempt.
- `migrations`: company scoped PostgreSQL state with compare and swap revision writes, dispatch reservations, and the company default decision mode.
- `src/plugin/ui.jsx`: a routed Graph page with a sidebar link, a task detail Graph panel, run list, searchable run and company decisions, waiting work, explicit failed-work retry, and company settings inside Paperclip.
- `compose.e2e.yml`: isolated local Paperclip and PostgreSQL at `http://localhost:3310`, using named volumes and a pinned Paperclip image digest.
- `compose.real.yml`: a separate local instance at `http://localhost:3311` for actual Codex agent work, with its own database and project workspace.

The deterministic Docker acceptance proves host dispatch, checkout, callback, persistence and Graph control flow. Actual model acceptance runs separately and requires runnable artifacts and independently checked test results. See the [current acceptance ledger](docs/acceptance-2026-10-28.md) for the evidence and remaining checks. Outside E2E, provisioned agents default to paused `codex_local` adapters with zero budgets until an operator configures a genuine runtime.

The added lifecycle workflows coordinate discovery, release preparation, release observation and production monitoring. They do not deploy code or collect telemetry. Their host prerequisites include authentic candidate/authorization/execution links and fresh observations; the current plugin checks input structure, not the truth of externally supplied release or monitoring evidence. Registering or completing one of these Graphs therefore does not establish a production release or healthy production service.

## Build

Requires Node 24.11 or newer. Install the exact SDK dependency, then build:

```sh
npm ci
npm run build
npm run test:core
```

Builds use the adjacent `PolyForge-Stacks` checkout by default; set `POLYFORGE_PACKS_SOURCE_DIR` to select one explicit Pack root for catalog data and trusted adapters. The resulting `dist/packs-catalog.json` supplies the built-in catalog without an adjacent checkout. Explicit `POLYFORGE_PACK_ENTRIES` (or `POLYFORGE_PACKS_ENTRY`), legacy `POLYFORGE_ADLC_PACK_ENTRY`, or package-root `polyforge.runtime.json` `packEntries` override that snapshot and must point to valid deployed sources. Publish a changed Pack under a new `id@version`; an existing version is immutable. Build output includes `dist/manifest.js`, `dist/worker.js`, `dist/ui/index.js`, `dist/core/index.js`, `dist/host/experiment.js`, and standalone `dist/check-runner.js`. The UI still relies on the Host's React and SDK UI bridge.

Core verifies the reviewed Stacks definitions before embedding trusted adapters. Run the portable build and checks in the sibling checkout after changing a shared rule. The [Stacks architecture guide](https://github.com/PohLee/PolyForge-Stacks/blob/main/docs/architecture.md) describes the G1 stop rule and the operator-owned `adlcProjects[projectId].modelIdentities` map. Independent review prefers distinct vendors. A same-vendor pair needs verified differences in family or version when a complete vendor split is unavailable. Explicit judge exclusions remain in force.

## Local Docker run

Place the Pack collection as the sibling directory named `PolyForge-Stacks`. The Compose file mounts this repository and the Pack read only. It uses Paperclip release `2026.1117.0`, Git revision `c0f132898d2a2677312d8c72096187b27a3d9a38`, image digest `sha256:bdf38d10544dc6c831e16dc027f23ad586353ef3be1a1b2c6979e63b956aceb1`.

```sh
node scripts/prepare-e2e-env.mjs
docker compose -f compose.e2e.yml up -d
docker compose -f compose.e2e.yml exec -T --user 1000:1000 paperclip node /opt/polyforge/plugin/scripts/write-e2e-paperclip-config.mjs
docker compose -f compose.e2e.yml exec -T paperclip npx --yes paperclipai@2026.1117.0 auth bootstrap-ceo --data-dir /paperclip --base-url http://localhost:3310
```

The config helper writes an authenticated config for the **existing external PostgreSQL** connection. It pins a missing local secrets key path to `PAPERCLIP_HOME/instances/PAPERCLIP_INSTANCE_ID/secrets/master.key` (instance defaults to `default`) so restart uses the same key as initial startup; explicit providers and key paths are preserved. It refuses a mismatched existing database or authentication config. Paperclip's pinned CLI requires this config to mint the initial invitation even when its server can start from environment variables. Do not run onboarding with embedded database defaults for this Compose project. Save the printed invite under ignored `.e2e/bootstrap.txt` for the E2E harness, or accept it with a real owner account through the UI.

Install/enable the built plugin from `/opt/polyforge/plugin` through Paperclip’s official plugin flow. In **Company operations → Packs**, enable the desired versions and select **Provision roles & align organization** for each Pack. The button provisions agents and skills and verifies their reporting links in Paperclip. If alignment is pending, finish provisioning the enabled Packs and retry in **Organization & readiness**. Use the native Agent/project configuration links to set model connections, budgets and repositories. The plugin records the reporting plan and verifies the applied result; conflicting custom managers are preserved for review. See the [enhancement operations guide](docs/enhancement-operations.md) for configuration and current approval limits.

Run `node --test tests/e2e/e2e.test.mjs` with `POLYFORGE_RUN_DOCKER_E2E=1` to exercise the current `request-triage`, `implementation` and `verification` Graphs, including authenticated agent callbacks, bounded native Shadow review before QA, manual waiting, a human acceptance decision, QA retry and restart persistence. The fixture supplies an explicit synthetic no-visual-impact identity for implementation because the retired visual-design Graph is absent from the current Pack; implementation-to-verification candidate handoff uses real Graph artifacts and decisions. This is deterministic orchestration evidence. The harness keeps its owner session and output under ignored `.e2e/` by default; set `POLYFORGE_E2E_STATE_DIR` to isolate `bootstrap.txt`, `auth.json` and `result.json`, and set `POLYFORGE_E2E_BASE_URL` for an alternate host. Restart honors `COMPOSE_PROJECT_NAME` and `COMPOSE_FILE` (defaults: `polyforge-graph-e2e` and `compose.e2e.yml`), which must identify the same disposable stack as the base URL. For the default state directory, open the local `/auth` page and read `.e2e/auth.json` on your own machine for the synthetic test login, and use `.e2e/result.json` for company, issue, and run IDs. Never paste those credentials into a report. The harness uses real Paperclip agent executions with a deterministic fixture script at `scripts/e2e-fixture-agent.mjs`. The fixture adapter is selected only when `POLYFORGE_FIXTURE_AGENT_SCRIPT` is set in the E2E host. A normal deployment must configure genuine agent runtimes and authorize budgets deliberately.

**Graph settings** is available in Settings → Plugins → PolyForge Graph and Company operations → Graph settings. It saves directly in company scope; no issue UUID is needed. Execution & limits groups the company default decision mode and all delivery limits, with defaults and maximum values supplied by Core. New runs retain their selected mode; new deliveries pin limits on their first run. Saves automatically record a change summary, accept an optional note, and reject stale configuration revisions.

Sequential Graphs on the same root issue share a delivery clock. By default, 30 active minutes without a fresh accepted milestone stop the delivery. Time in which only a person can move a run does not count, and a composed parent workflow follows its child’s clock and milestones. ADLC 0.3.8 records reviewed intake, published requirements and reviewed architecture baselines as progress. A request for rework leaves the clock running. Accepting a reviewed architecture baseline records progress while its architecture approval gate is still pending. Graph runs retain the Pack version they started with.

ADLC 0.3.9 adds three research milestones to product discovery. The Product Manager accepts the internal findings and the external evidence pair. The CPO accepts the synthesized evidence, options, brief and versioned intent together. A scoped, documented negative investigation result can count as a finding. Planning, self-review, unchanged artifacts and the final human routing decision leave the progress clock unchanged. [Discovery beta acceptance](docs/product-discovery-beta-acceptance.md)

From ADLC 0.3.10, the discovery brief cites the exact internal and external report versions accepted by the Product Manager. In Graph runs, open **Discovery brief → Cited research** to inspect either source and its supervisor decision. Missing or stale citations require CPO rework before synthesis can count as a milestone.

**Roles & people** uses named agent selectors and member role checkboxes. Fill managed mappings proposes only verified plugin-managed identities and preserves existing assignments; review and save to apply. It does not infer human permissions from names. Historical roles remain visible and may be preserved or removed, but cannot be newly granted. Company owners and administrators retain their native human-owner authority.

**Agent documents** reads and edits the native Paperclip instruction bundle, including decision_model.md, goal.md, instruction.md, role.md, soul.md and AGENTS.md. Saves carry the current content hash so concurrent edits are rejected. These are agent-specific files: changing them does not publish a new Pack or change a running Graph's pinned goal snapshot. AGENTS.md remains the entry point; supporting document edits do not automatically replace its contents. Provisioning can reconcile Pack templates, so preserve custom agent edits before re-provisioning.

**Packs & updates** refreshes locally deployed releases and imports public GitHub Pack JSON. Provide a repository, branch/tag/commit and JSON path, preview the validated release, then import the exact resolved commit. JSON is data-only; remote JavaScript is not executed. Export a trusted local JavaScript Pack with:

```sh
node scripts/export-pack.mjs ../PolyForge-Stacks/index.mjs adlc ./pack.json
```

Publish the resulting JSON in your own GitHub repository before importing it. Imports are immutable by id/version within a company, persist in the plugin database, and are available only to the importing company; that company explicitly enables a version under Company operations → Packs. Imported IDs cannot shadow built-in Packs. Existing runs keep their snapshots. Map new roles to existing agents through the UI; automatic provisioning of agents and skills requires their declarations in the installed plugin manifest. Private GitHub repositories and release-asset downloads are not supported by this importer. The importer limits JSON to 5 MB and bounds network requests to 15 seconds.

Core upgrades use Paperclip's native instance-admin upgrade endpoint. The optional `runtime-artifact.json` check in Company settings is a metadata compatibility check for the selected company and its unfinished runs; it does not verify candidate bytes or other companies. Run `scripts/runtime-preflight.mjs --candidate <root>` to verify the candidate bytes and check every company returned by the instance-admin API. The v5 manifest covers the built entry points, including both contract Host bundles, the Pack snapshot and the full migration inventory. Use the v5 verifier and rebuild candidates created with an older format. Local-path installations must have their new package deployed and built on the host first; Request Core upgrade does not perform a Git pull. Registry installations may specify a target package version.

Company operations separates Packs, organization/readiness and routine company work. CEO delegation, temporary-agent policies, channels and evidence providers retain their existing UI editors; native model, budget, tool and workspace settings link to Paperclip's own editors. Core safety ceilings, protocol versions and infrastructure job schedules remain deployment constraints rather than company-editable values.

Telegram replies relay a native issue comment. A known failure before that comment is attempted can be retried. If comment delivery or completion persistence has an uncertain outcome, the inbound message remains `unknown`; an expired reply claim is also not automatically reclaimed. Inspect the native issue before operator recovery, because the host comment API provides no idempotency key and replay could post the same reply twice.

If a Paperclip heartbeat fails or is interrupted, inspect the host run ID shown in the Graph run detail, then use **Retry node** with a reason on the root issue. This requires an authorized human owner, records the abandoned attempt, and creates a new dispatch attempt while retaining prior records. The worker does not silently replay a failed callback.

Each node attempt reserves its assigned issue atomically. Paperclip confirms the exact checkout owner and run before a callback may bind the execution ID; another execution cannot overwrite that binding. Issue creation and execution start are separate facts. Inspect host activity before recovery: an uncertain external request must be reconciled before any repeat that could create a second effect.

Normal authenticated Graph commands and callbacks dispatch eligible next work. After an interruption leaves ready work undispatched, an authorized owner can use **Dispatch ready work**; this records a recovery request and preserves existing attempts. The equivalent POST operation is `dispatch` with a nonempty `reason` on the run's root issue. Migration `003_dispatch_requests.sql` stores these requests separately so concurrent recovery requests retain individual audit records without rewriting the whole company snapshot. Run and company decision histories include those records. Background timers do not invoke host writes because this Paperclip version requires an active invocation scope.

If Paperclip blocks the agent while completed runs await accounting, resolve that host accounting condition before retrying. Changing the role binding does not resolve a missing accounting receipt.

For an installed development plugin, preflight the enabled Pack versions and active runs, rebuild the package, and use Paperclip's plugin upgrade endpoint (`POST /api/plugins/pohlee.polyforge-graph/upgrade`) to preserve Graph data. Migration `002_default_mode.sql` adds the default mode and `003_dispatch_requests.sql` adds the owner dispatch audit table; the host applies missing migrations in order. Restart the local Paperclip service before upgrading a mounted local plugin if it has cached the old manifest module. The Graph runs page uses a compact run list and puts current work and human decisions above the expandable node and decision records. It also adds a sidebar contribution and an issue task detail panel because Paperclip's current task chat shell does not show legacy detail tabs.

## API and operation boundary

For issue `<issueId>`, the plugin registers:

```text
GET  /api/plugins/pohlee.polyforge-graph/api/issues/<issueId>/graph?runId=<runId>
POST /api/plugins/pohlee.polyforge-graph/api/issues/<issueId>/graph
```

The POST body has an `operation` and relevant Graph fields. Operations include `provision`, `org-reporting-plan`, `org-reporting-confirm`, `configure`, `reload-pack`, `start`, `record-work-decision`, `submit`, `self-review`, `review`, `decide`, `escalate`, `resolve-human-gate`, `pause`, `resume`, `record-conflict-position`, `open-conflict`, `resolve-conflict`, `resolve-rework-limit`, `retry-node`, `invalidate-evidence`, `product-decision`, and `dispatch`. A standalone approved product decision can be recorded before starting a feature run, then its ID is supplied in `input.product_decision_refs`. A run uses `manual`, `assisted`, or `autonomous` mode; omitted `mode` uses the company default. Its start input must include versioned requirements and product decision references; implementation and verification also require the preceding Graph's final versioned identity.

New Pack artifact tasks require a prior explicit work decision. Record its question, chosen option, reason and source evidence through `record-work-decision`, then pass the returned ID in `submit.decisionIds`. The record must belong to the same actor, execution and current node attempt. A single-option application of a pinned rule uses `ruleRef`; it does not need invented alternatives. Feature work also declares its product behavior impact. An unknown impact blocks submission; a behavior change requires a matching approved product decision replacement. Existing pinned tasks without this requirement remain compatible.

The conflict protocol records CPO and CTO positions separately. Human options have an explicit `continue`, `rework` or `stop` disposition. Resolving a conflict executes that disposition; a later gate must cite the human resolution and still satisfy its normal evidence requirements. The company and run decision histories expose the complete records and version context.

Pack `0.1.6` / Design Graph `0.1.2` require the final design decision to name exactly one current frozen finalist. The core validates the selected artifact ID and version against both the current shortlist and completed frozen candidates. The comparison and reasons remain in the experiment artifact and Decision Record. Existing runs keep their original selection contract.

The body does not supply actor identity. The host's authenticated user or agent run is mapped to core `actor`; company membership and configured role bindings are checked. Agent node callbacks are restricted to their current child issue, checkout owner, dispatch phase, attempt, and Paperclip run ID. All mutations support `idempotencyKey` for retries. Decision and review evidence can include `subjectRefs:[{artifactId,version}]` bound to the exact candidate version.

The core's full Pack and runtime contract is in [src/core/contract.md](src/core/contract.md). Domain terms are in [GLOSSARY.md](GLOSSARY.md). The baseline scope and acceptance requirements are in [docs/requirements-baseline.md](docs/requirements-baseline.md). Upstream API references: [Plugin authoring guide](https://github.com/paperclipai/paperclip/blob/v2026.1023.0/doc/plugins/PLUGIN_AUTHORING_GUIDE.md), [SDK README](https://github.com/paperclipai/paperclip/blob/v2026.1023.0/packages/plugins/sdk/README.md), and [process adapter](https://github.com/paperclipai/paperclip/blob/v2026.1023.0/server/src/adapters/process/execute.ts).

This repository retains its LGPL-2.1 license. The ADLC Pack is a separate repository with its own licensing decision.

See [Docker and browser validation](docs/e2e-validation.md) for the pinned host build, exact fixture results, restart checks, and UI screenshots saved in the ignored local `.e2e/` directory.

The [beta freeze acceptance record](docs/beta-freeze-acceptance.md) identifies the tested candidate and evidence. The [post-beta backlog](docs/beta-backlog.md) records the six deferred features and the user feedback that would justify starting each one.

See the [ADLC beta pilots](docs/adlc-beta-pilots.md) for security readiness, run lessons, skill evaluation and the isolated small-change trial.

## Unreleased

- Added trusted G5 risk assessment, assisted G3 approval, explicit full-auto opt-in and [project automation baselines](docs/adlc-seats-and-confirmation.md#automation-baselines).

- Added GitHub App verification and receipt recording for G2 product contract PRs merged by a human or GitHub auto-merge. See [G2 verification and receipts](docs/contract-verification.md).

- Added G5 implementation merges and contract pin enforcement with emergency freeze. See [contract publication and G5 merges](docs/contract-merge.md).
- Added [revision-bound confirmations and dispatch model seats](docs/adlc-seats-and-confirmation.md).


### Unattended recovery and storage upgrades

Provision the enabled Pack once per company after upgrading. Provisioning creates the **Graph recovery** managed process agent. Leave its native timer enabled and the agent idle. Each minute Paperclip gives the worker a fresh company-scoped event. The worker retries eligible runs even if the original command has expired or the server restarted. The worker checks up to four runs per heartbeat and interleaves runnable work with paused approvals. After five minutes without a verified heartbeat, the scheduler logs the affected company and the provisioning action. Human approval gates still wait for their decision. Run `node scripts/e2e.mjs --unattended` against the disposable Docker fixture to exercise a failed first dispatch and a full host restart.

Migration 023 moves Graph runs, packs, deliveries, decisions, audit history, idempotency receipts and company control histories into separate PostgreSQL records. A company revision still commits cross-run changes atomically. Hot reads fetch the run's lineage or active delivery, and cold snapshots page through history.

Migrations 024 and 025 retain a single merge receipt per GitHub repository ID and PR number. The winning company owns the operation. Another company may use a different PR in the same repository. A competing request for the same PR records `ownership-conflict` and its execution reason in the Graph merge requests. A legacy receipt is attributed only when its recorded run identifies one company. Investigate unattributed receipts against the original run and GitHub history before any operator repair.
### Observe implementation tickets

For a new pilot run, the coordinator can keep a shadow ledger alongside the
project's Git repository. Run the CLI from any worktree of that repository
with Node 24.11 or later. Set `LEDGER` below to the absolute path to
`scripts/ticket-ledger.mjs` in the Graph checkout or installed package.
The ledger records observations only. It has no connection to the dispatcher
and an event confers no approval, assignment or completion.

```sh
node "$LEDGER" init --run pilot-1 --plan technical-tickets.json
node "$LEDGER" record --run pilot-1 --event ready.json --evidence dependency-check.log
node "$LEDGER" show --run pilot-1
node "$LEDGER" extract --run pilot-1 --sha256 DIGEST --out restored.log
```

Use the reviewed `technical_tickets` payload with its `tickets[].id` and
`blockedBy` lists. Its exact bytes bind the run's dependency graph. A new
plan revision needs its own ledger ID. A minimal `ready.json` looks like this:

```json
{"eventId":"T1-ready-1","ticketId":"T1","kind":"ready","actor":"coordinator","source":"dependency-review/7","observedAt":"2026-12-10T04:00:00Z"}
```

Record `ready` when all dependencies and required resources are available,
`dispatch` on assignment, and `blocked` or `unblocked` with a `reason`.
Record `red`, `green` and `merge` with a full Git `commit`. Use `review`
for the observed review and cite its source. Retries reuse the same event ID
and contents. Omit `observedAt` for live capture, supply a UTC timestamp for
an evidenced earlier observation, or use JSON null when the historical time
is unknown. The ledger adds a separate `recordedAt`. Exclude unknown times
from duration estimates.

Repeat `--evidence` for each file whose bytes must survive worktree cleanup.
Receipts carry the filename and SHA-256. Events and deduplicated evidence bytes
commit together in SQLite under the Git common directory's
`polyforge-ticket-ledgers/`. Include this directory in local backups. An
ordinary clone does not carry the ledger.

### Check shared prerequisites before dispatch

From the project repository, run the packaged `scripts/project-readiness.mjs`
with `--base FULL_COMMIT --catalog knowledge/readiness.json`. Add `--plan FILE`
once per proposed plan to group all affected tickets, including downstream
consumers, under the same blocker. This read-only check also works before any
ledger is initialized. Use each plan's own ID and set `tickets[].requires`
to the exact catalog IDs needed for that ticket.

The committed catalog has an `entries` array. Each entry declares a unique
`id`, `kind` (`capability` or `ddl`), `status` (`available`, `missing` or
`deferred`), `owner`, `trackingRef`, and nonempty `evidence` containing
`{path, sha256}` pairs for committed files. For a DDL object, cite the reviewed
schema inventory or migration and its deferral record. The checker verifies
exact Git blob bytes. The project reviewer determines whether those documents
establish the object's semantics. Unknown references are reported as blockers.

The output includes a reusable `projectReadiness` start input for a supporting
Stacks release. Keep the plan's `baseCommit` and `catalogPath` alongside the
tickets. After ledger initialization, `brief --run ID --target origin/main`
shows the last dated observation, owner and outstanding dependencies per
ticket, plus target-side commits and changed paths since the merge base.
It intersects those changes with declared ticket paths and relevant catalog
evidence. Choose an up-to-date local target ref before running the comparison.

### Experiment with automatic slot refill

Run `node scripts/concurrency-pilot.mjs` to exercise the slot selector against
four real, fixed CPU jobs, one dependency and one exclusive runner. It warms
both configurations, alternates their order across six paired rounds, checks
each output against its expected bytes and reports median elapsed time with
one and two slots. All work lives in the process. This measures the fixture
on the current machine, independently of any project or workflow.

For a project-specific estimate use the read-only replay:

```sh
node "$LEDGER" replay --run pilot-1 --slots 4
```

Before collecting observations, declare each ticket's developer in `assignee`,
its distinct `experimentReviewer`, `experimentLocks` (named exclusive resources),
literal repository-relative `likelyFiles`, `blockedBy`, `requires` and
`blockedPrerequisites`. Use empty arrays for known empty sets. Capacity checks
need a named runner lock. Supply a pinned readiness catalog for shared
requirements. Record one dated ready, dispatch, review and merge per ticket,
using the reviewer's actual identity. Keep external or human waits visible.
Missing observations, unresolved readiness, rework with ambiguous timings or
an external hold make this version ineligible for a percentage estimate.

Replay keeps the observed earliest ready time and dispatch-to-merge duration.
It reserves the developer, reviewer, paths and named resources for the whole
interval. At each completion it fills available slots in reviewed plan order.
The report compares ceilings from one to the requested maximum, picks the
smallest ceiling attaining the shortest makespan, and applies a predeclared
5% minimum improvement over **both** the observed timeline and one-slot
replay. Fixed durations cannot account for increased contention. A qualifying
replay supports a separately authorized isolated pilot. Neither replay nor
the CPU fixture submits a project task or produces an approval.

For the Stacks revision evidence experiment, export each run with
`show --run ID --revision-input`. This read-only variant includes the exact
plan bytes alongside their digest. Supply the old green event's evidence
with `extract`. A new plan has its own run ID and pinned base commit.

## PolyForge Juries for implementation PRs

With ADLC `implementation@0.1.14`, Paperclip dispatches three independent child assignments when the integrated project PR has completed its independent implementation review. Configure the CTO, QA and security reviewer role bindings and model inventory for `council-a`, `council-b` and `council-c`. Each seat receives the pinned PR and contracts. The dispatcher excludes implementation authors and the preceding independent reviewer. Missing eligible seats use the graph's existing seat-wait and escalation policy.

Configure the project GitHub App with pull-request write access to the bound repository. The publisher submits one comment review containing all three opinions and records its receipt for implementation acceptance. A standalone PolyForge agent harness accepts an explicit chat request using `jury` or `juries`. Use `PolyForge Juries GitHub PR#12` for the current PR head or `PolyForge Juries <run-id>` for a specific implementation run. Existing graph versions keep their original dispatch paths.

## Updating a pull request after main advances

Apply migration 041 before enabling branch updates. In the GitHub App project enable `implementationMergeEnabled` and `implementationBranchSyncEnabled` only when the installation can write Contents and Pull requests. This permits conditional updates of the PR branch. The worker records a generation for the repository and PR, verifies parents and the integration tree, then starts a linked verification run for the new head. A conflict returns to engineering. An unresolved merge receipt blocks another write.

The default owner choice covers the exact candidate. To offer a second choice on a manual run, set `syncApprovalEnabled` on a project whose automation ceiling permits assisted verification. The owner must explicitly select the one-merge option. Its 24-hour window starts when G5 is escalated. Only non-overlapping changes to README.md, CHANGELOG.md and Markdown under docs qualify. New checks, independent review, QA, current contracts and an independent low-risk CTO decision are required. No repair, verification exception, policy change, risk increase or release is delegated. Add the recorded grant ID to `revokedSyncGrants` through expiry to revoke the additional permission.

For a scheduled lineage, `scheduleEvidencePublicKey` is the PEM Ed25519 public key of an independent evidence service. The G5 evidence entry `scheduled_candidate_receipts` must contain its signed, short-lived `polyforge.scheduled-candidate/1` snapshot matching the approved plan, exact PR, candidate, members and review obligations. Missing proof blocks the merge. This verifier does not enable scheduling or replace the scheduler's baseline and legacy exclusion checks.

## Owner-facing decisions

Agents use the language of the owner’s message. Native decision and confirmation cards use adlcProjects[projectId].ownerLocale, then the run input locale, then the instance ownerLocale (zh or en, with English fallback). Company decisions use the instance setting. The run view uses browser language for supported labels. Evidence, custom choices and technical fields retain their original text. Existing cards keep their original wording.

## Risk decisions

Before asking for a risk downgrade, verification waiver, exception or deferral of technical debt, explain the failure scenario, who could be affected and how. Show the evidence and remaining uncertainty. State which checks would change and why this reviewer has authority. A scheduled engineering review belongs to the assigned engineer. Escalate to the project owner only under an applicable decision rule.

Use one item per decision. Write the values in the reader's language. For example, a request after work started might contain the following illustrative data.

```json
{
  "id": "T1",
  "risk": "Contact details may appear in events",
  "impact": "Unintended disclosure",
  "affected": "Customers whose contacts are edited",
  "safeguards": "Event field allowlist",
  "evidence": "Privacy test report #42",
  "residualRisk": "Historical events were not checked",
  "approveEffect": "Omit the separate regression check",
  "declineEffect": "Revise the test plan",
  "recommendation": "Keep the check",
  "rationale": "Historical coverage is missing",
  "approver": "Lead engineer",
  "whyAsked": "The plan assigns this review to you",
  "started": true,
  "workDone": "The change is in a pull request",
  "missedApprovalImpact": "Implementation began before agreement on the privacy test",
  "retest": "Run the privacy regression against the proposed commit"
}
```

Set started to false for prospective decisions. The final three fields are required for work already started. Record the actual timing and do not claim prior authorization.

For new ADLC runs linked to a Paperclip issue, send one evidence entry of kind risk_brief whose summary is the JSON string of the item when escalating to a human. Merge, technical debt and verification exception escalations, including decisions offering exceptions or unverified acceptance criteria, require this before pausing. Identify other risk escalations explicitly with the same entry. Direct document confirmation uses a riskBrief object in the current document. Existing runs keep their original behavior. This policy covers owner requests and leaves direct engine decisions and existing evidence requirements intact.

For a normal-risk exclusion list, use the authoritative current ticket plan. Run this read-only check before asking for any approvals.

```sh
node scripts/check-risk.mjs technical_tickets.json risk.json en
```

The second file contains a count and an items array covering every ticket marked normal in the plan, exactly once. The optional choices object maps individual ticket IDs to accept, decline or defer. Omitted choices remain pending. Present every item and route each decision independently. A decline requires revisiting that ticket and the applicable plan before proceeding. The check never records approval. Do not apply a mixed reply to an entire workflow.

These checks verify structure and matching IDs. Reviewers must still verify sources, actual work status, the plan revision and the named reviewer's authority. Free-form conversations outside the dispatcher depend on the agent following these instructions.
