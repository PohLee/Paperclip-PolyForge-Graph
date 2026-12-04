# Bounded Pack provisioning � 2026-12-03

## Diagnosis

Measured Graph f58112d with Packs 17f3a9b on an isolated Docker project, polyforge-provision-probe, port 3340. The other Docker projects were left running and untouched. Temporary instrumentation wrapped the actual plugin worker's managed skill/agent reconcile calls; client instrumentation measured the complete company RPC. Neither recorded credentials or agent configuration. Instrumentation was removed by rebuilding before verification.

ADLC is the largest installed Pack by resource count (39 skills, 11 roles); creative-team has the most roles (26 skills, 14 roles). Both also provision the company CEO and recovery agent.

| Before | Complete RPC (ms) | Skill calls total (ms) | Agent calls total (ms) | Slowest host call (ms) |
|---|---:|---:|---:|---:|
| ADLC fresh 1 | 16399 | 14437 | 1817 | 2545 |
| ADLC unchanged | 721 | 161 | 410 | 40 |
| ADLC fresh 2 | 16677 | 14935 | 1625 | 2287 |
| ADLC fresh 3 | 25879 | 22700 | 3025 | 2599 |
| Creative fresh | 24401 | 19240 | 4937 | 4806 |
| Creative unchanged | 2133 | 350 | 1255 | 130 |

Verdict: a product latency defect amplified by machine load. Existing supported Packs consume 24�26 seconds of a 30-second deadline. No individual host call approached that deadline (maximum 4.806 seconds). The third ADLC run and Creative measurements overlapped the PostgreSQL test suite; the first two ADLC fresh runs did not. The original 502 was not reproduced in these six calls, so attribution of that individual failure remains uncertain. The aggregate request is nevertheless inherently proportional to Pack size and has inadequate headroom.

## Change and API contract

The company provision-pack operation now requires cursor: 0 and returns nextCursor. Call again with the returned cursor and selected version until nextCursor is null. Each request reconciles at most one managed resource. The shared provisionPack(command, pack) helper in src/plugin/alignment.mjs collects all pages for the UI organization flow and both maintained E2E provisioning scripts. Independent API consumers must adopt this helper or the explicit continuation protocol; omitted cursors fail clearly instead of silently provisioning only the CEO.

Each page reauthorizes the owner and rechecks Pack activation. Before host effects it reserves its request key with an approved pack_provisioning intent, fingerprinting company, actor, reason, Pack, resolved version and cursor. It saves role bindings immediately and records an applied decision linked to that intent, including the returned page. The stored and returned page carries native resource identifiers and status only; Agent and skill records, which hold native configuration, are omitted. A changed request using the same key is rejected before host effects. A completed request returns its stored page without reconciliation or binding writes. An interrupted request retains its intent and can reconcile again with the same key; a lost response after completion replays the saved result. Failed calls propagate; invoking provisioning with new keys reconciles already-created resources and resumes safely. Concurrent provisioning requests for the same company are rejected immediately by the single plugin worker, with the guard released on success or failure. No host writes are parallelized, and no RPC timeout is changed. Existing identity conflicts and native custom-manager checks remain in place.

The helper rejects empty or malformed responses, mismatched Pack/version, and missing continuations. Every page requires agent and skill arrays and either an advancing integer nextCursor or explicit null. The unvalidated legacy single-shot fallback is removed; alignment cannot proceed after an incomplete response. Keys used by the earlier applied-only implementation cannot replay a stored result and are rejected before host effects; use a new key after upgrading. Each successful new page now records two decisions rather than one.

This bounds resource work, not the duration of an individual stalled host operation. Multi-worker deployments beyond Paperclip's single-worker plugin model were not tested. The native browser button was not clicked; its shared alignment implementation was tested and built.

The reporting fixture also excludes the host-maintained lifecycleError diagnostic from configuration hashes. Paperclip's lifecycle adapter updates that field asynchronously, including for the unmanaged sentinel. Lifecycle state, pause status, adapter configuration, budget and reporting remain checked.

## Per-resource baseline measurements

Values below are actual milliseconds for every host call, in request order. The columns for ADLC are fresh 1, unchanged, fresh 2, fresh 3; Creative columns are fresh and unchanged.

| Resource | ADLC fresh 1 / unchanged / fresh 2 / fresh 3 (ms) |
|---|---|
| company:ceo | 169 / 28 / 95 / 94 |
| adlc:product-memory | 2545 / 5 / 2287 / 2599 |
| adlc:conflict-resolution | 278 / 5 / 317 / 342 |
| adlc:review-handoff | 337 / 5 / 308 / 355 |
| adlc:versioned-evidence | 267 / 4 / 328 / 411 |
| adlc:product-direction | 294 / 4 / 387 / 504 |
| adlc:lifecycle-orchestration | 315 / 4 / 338 / 450 |
| adlc:product-discovery | 301 / 4 / 313 / 469 |
| adlc:verification-review | 281 / 4 / 321 / 448 |
| adlc:autonomous-investigation | 301 / 4 / 300 / 521 |
| adlc:epic-hypothesis-probe | 306 / 5 / 306 / 614 |
| adlc:competitive-intel-watch | 282 / 4 / 300 / 503 |
| adlc:feature-investment-advisor | 294 / 5 / 291 / 475 |
| adlc:backlog-github-projects | 287 / 4 / 315 / 450 |
| adlc:backlog-jira | 346 / 4 / 316 / 487 |
| adlc:target-product-workflow | 382 / 5 / 316 / 444 |
| adlc:technical-writing | 371 / 4 / 291 / 548 |
| adlc:temporary-agent-snapshot | 350 / 5 / 337 / 554 |
| adlc:research-brief | 336 / 4 / 352 / 494 |
| adlc:requirements-discovery | 301 / 3 / 357 / 465 |
| adlc:request-triage | 296 / 3 / 491 / 577 |
| adlc:product-definition | 318 / 4 / 350 / 574 |
| adlc:ticket-planning | 322 / 3 / 315 / 529 |
| adlc:incoming-request-advisor | 293 / 6 / 329 / 468 |
| adlc:requirements-handoff | 303 / 4 / 307 / 534 |
| adlc:to-spec | 276 / 4 / 300 / 496 |
| adlc:release-process | 356 / 4 / 347 / 505 |
| adlc:architecture-baseline | 299 / 4 / 320 / 484 |
| adlc:engineering-delivery | 315 / 4 / 302 / 622 |
| adlc:production-monitoring | 354 / 3 / 420 / 673 |
| adlc:code-delivery | 364 / 4 / 336 / 660 |
| adlc:check-execution | 320 / 4 / 333 / 619 |
| adlc:technical-design-review | 326 / 4 / 322 / 680 |
| adlc:design-drift | 338 / 5 / 320 / 528 |
| adlc:engineering-principles | 315 / 4 / 358 / 593 |
| adlc:security-audit | 290 / 4 / 363 / 576 |
| adlc:development-loop | 300 / 4 / 380 / 530 |
| adlc:systematic-debugging | 271 / 4 / 334 / 492 |
| adlc:correction-guardrails | 294 / 4 / 344 / 714 |
| adlc:application-verification | 313 / 3 / 284 / 713 |
| adlc:cpo | 134 / 30 / 123 / 256 |
| adlc:internal-product-analyst | 142 / 37 / 140 / 285 |
| adlc:external-product-analyst | 148 / 30 / 129 / 265 |
| adlc:product-manager | 136 / 33 / 133 / 224 |
| adlc:product-owner | 163 / 31 / 139 / 227 |
| adlc:cto-caio | 156 / 33 / 124 / 287 |
| adlc:principal-engineer | 139 / 35 / 142 / 232 |
| adlc:lead-engineer | 153 / 39 / 136 / 229 |
| adlc:qa-engineer | 155 / 40 / 143 / 279 |
| adlc:security-engineer | 134 / 29 / 154 / 285 |
| adlc:cto | 140 / 36 / 129 / 275 |
| company:graph-recovery | 48 / 9 / 38 / 87 |

| Resource | Creative fresh / unchanged (ms) |
|---|---|
| company:ceo | 173 / 71 |
| creative-team:decision-and-versioning | 4806 / 20 |
| creative-team:concept-sprint | 553 / 17 |
| creative-team:design-system-evolution | 498 / 15 |
| creative-team:product-design-discovery | 599 / 11 |
| creative-team:ui-candidate-sprint | 531 / 10 |
| creative-team:ui-prototype-experiment | 637 / 12 |
| creative-team:minor-ui-change | 589 / 11 |
| creative-team:brand-guidelines | 769 / 12 |
| creative-team:brand-asset-adoption | 606 / 13 |
| creative-team:hallmark-design-review | 517 / 10 |
| creative-team:web-design-expansion | 507 / 13 |
| creative-team:saas-feature-design | 505 / 12 |
| creative-team:design-assurance | 503 / 13 |
| creative-team:brand-foundation | 455 / 13 |
| creative-team:brand-campaign-assets | 519 / 13 |
| creative-team:brand-architecture-naming | 486 / 13 |
| creative-team:logo-concept-design | 552 / 15 |
| creative-team:brand-identity-kit | 460 / 13 |
| creative-team:brand-packaging-brief | 533 / 11 |
| creative-team:brand-rollout-measurement | 456 / 15 |
| creative-team:creative-intake | 475 / 15 |
| creative-team:design-handoff | 538 / 15 |
| creative-team:brand-context | 742 / 11 |
| creative-team:research-synthesis | 880 / 14 |
| creative-team:visual-direction-adapter | 968 / 16 |
| creative-team:brand-verbal-identity | 556 / 17 |
| creative-team:head-of-design | 190 / 86 |
| creative-team:design-director | 221 / 82 |
| creative-team:creative-director | 255 / 76 |
| creative-team:design-ops-producer | 180 / 123 |
| creative-team:design-researcher | 204 / 130 |
| creative-team:product-designer | 219 / 78 |
| creative-team:interaction-designer | 183 / 66 |
| creative-team:design-systems-designer | 167 / 65 |
| creative-team:design-engineer | 203 / 69 |
| creative-team:design-qa-accessibility | 430 / 65 |
| creative-team:brand-strategist | 1106 / 66 |
| creative-team:brand-identity-designer | 381 / 76 |
| creative-team:art-director | 432 / 84 |
| creative-team:brand-voice-content | 481 / 89 |
| company:graph-recovery | 112 / 29 |

## Verification and retest

| Final ADLC run | Provisioning requests | Sum of RPC time (ms) | Slowest RPC (ms) | Result |
|---|---:|---:|---:|---|
| fresh-1 | 52 | 30236 | 4702 | passed |
| fresh-2 | 52 | 35042 | 4582 | passed |
| fresh-3 | 52 | 30233 | 4093 | passed |
| unchanged | 52 | 13759 | 747 | passed |

32 focused tests passed. The two API regressions were also run against f58112d's original company API: both failed (unbounded host work and lost partial role bindings). Final-source npm test with PostgreSQL enabled on 127.0.0.1:3331: 1,076 tests, 1,075 passed, zero failed, one intended Docker skip; duration 336.480 seconds. Build and git diff --check also passed.

All three final fresh-company runs and the unchanged re-provision verified native reporting, a single Board root, no custom-manager conflicts, no duplicate managed identities, and preservation of existing agent configuration. Provisioning uses more wall time overall because every page independently authenticates, checks activation, and records progress; the relevant bound is each host RPC. A readiness-related 503 before the worker started and the asynchronous lifecycleError assertion were diagnosed before these final runs.

Retest from D:/Projects/00.Own/05.AI-Ops/PolyForge-Council-local/Paperclip-PolyForge-Graph:

```powershell
$env:POLYFORGE_PACKS_SOURCE_DIR = 'C:/Users/pohle/.t3/worktrees/Paperclip-PolyForge-Graph-Packs/t3-5a645e98-0c3dbcb1300f9e39'
$env:PINNED_CORE_ARTIFACT = (Get-Location).Path
npm run build
# Only this task's isolated stack, if refreshing the build:
docker compose --project-directory . -p polyforge-provision-probe -f .e2e/provision-compose.yml restart paperclip
node .e2e/wait-ready.mjs
$env:POLYFORGE_E2E_BASE_URL = 'http://localhost:3340'
$env:NODE_OPTIONS = '--import=./.e2e/timing.mjs'
1..3 | ForEach-Object { node scripts/e2e-reporting-new.mjs; if ($LASTEXITCODE) { throw 'Reporting failed' } }
$fixture = Get-Content .e2e/reporting-new-fixture.json -Raw | ConvertFrom-Json
$env:POLYFORGE_ORG_COMPANY_ID = $fixture.companyId
node scripts/reconcile-adlc-reporting.mjs --provision
Remove-Item Env:POLYFORGE_ORG_COMPANY_ID
Remove-Item Env:NODE_OPTIONS
node --test tests/e2e/provision-pages.test.mjs tests/e2e/company-reporting.test.mjs tests/e2e/alignment.test.mjs tests/e2e/docker-fixture-setup.test.mjs tests/plugin/agent-profile.test.mjs
$env:POLYFORGE_RUN_POSTGRES_TESTS = '1'
$env:POLYFORGE_TEST_POSTGRES_MODULE = 'D:/Projects/00.Own/05.AI-Ops/polyforge-e2e-20261203-r2/test-deps/node_modules/postgres/src/index.js'
$compose = Get-Content 'D:/Projects/00.Own/05.AI-Ops/polyforge-e2e-20261203-r2/Paperclip-PolyForge-Graph/compose.e2e.yml' -Raw
$testPassword = [regex]::Match($compose, 'POSTGRES_PASSWORD: ([^\r\n]+)').Groups[1].Value.Trim()
$env:POLYFORGE_TEST_DATABASE_URL = 'postgres://polyforge:' + $testPassword + '@127.0.0.1:3331/polyforge_unit'
npm test
```

The ignored .e2e directory retains authenticated synthetic fixture state and timing logs; do not print or commit auth.json. The 3340 stack is retained for retesting. To remove only that stack after retesting, use docker compose --project-directory . -p polyforge-provision-probe -f .e2e/provision-compose.yml down (add --volumes only when its disposable data is no longer needed). No protected Docker projects were stopped or modified.

Stage scripts such as the retest stage's verify-install.mjs still using a single direct provision-pack command must be updated to await provisionPack(command, pack), or loop nextCursor with a fresh idempotency key per page and a pinned version. No page may be treated as complete until nextCursor is null.

Creative verification also passed: 42 requests per provisioning invocation. fresh total 30514 ms, maximum RPC 7408 ms; unchanged total 11989 ms, maximum RPC 958 ms; all returned HTTP 200.

## Review fixes (local verification)

Regression tests first reproduced 15 failures on the pre-fix implementation. They cover changed company, actor, Pack, version and cursor with zero host effects; completed-page replay; interruption after persisted binding but before applied audit followed by same-key resume; and missing/malformed continuations on both first and subsequent pages, with alignment blocked.

Focused verification: 55 passed, zero failed. Full `npm test -- --test-concurrency=2`, with the required Packs source and this worktree as PINNED_CORE_ARTIFACT, and PostgreSQL/Docker switches unset: 1,079 tests, 957 passed, 122 skipped, zero failed (60.670 seconds). `git diff --check` passed. Docker-fixture setup tests mock HTTP and do not access containers. This review-fix pass does not use Docker or PostgreSQL. The historical live timings above predate these fixes; live host RPC latency with the extra intent decision, PostgreSQL persistence/restart behavior, and the native browser flow require separate retesting.
