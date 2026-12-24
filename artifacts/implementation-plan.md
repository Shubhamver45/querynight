# QueryNight — Implementation Plan (Phases 2–12)

This plan executes all upgrades on branch `feat/nightshift-upgrade` in small, verifiable steps while preserving all historical evidence logs and existing CLI commands.

## Phase 2 — Real Omega Durable Workflow Integration
- **Deliverables:**
  - `src/omega/runtime-store.js`: Factory for persistent `FileWorkflowRunStore` (`runs/omega/workflow-runs.json`), `createWorkflowCheckpointer({ store, durability: 'sync', maxCheckpoints: Infinity })`, and `FileOmegaDurableTaskJournalStore` (`runs/omega/durable-journal.jsonl`).
  - `src/omega/cycle-workflow.js`: Real `defineWorkflow` graph using `tool()` / `toolStep()` / `workflowEdge()` connecting `input -> watcher -> doctor -> fix_prove_pr -> sonar_gate -> report -> output`, executed via `createOmega()` + `app.runWorkflow(...)` with deterministic thread IDs (`${runId}::${cycleId}`).
  - `src/omega/journal.js`: Upgrade around real `runOmegaDurableTaskEpoch`, `replayOmegaDurableTaskEpoch`, and `planOmegaDurableTaskRecovery` (plus recovery action classification for interrupted `started` steps).
  - `src/night.js`: Wire real Omega workflow & epoch execution into each overnight cycle alongside clean resume state (`state.json` kept in sync for backward compatibility and `passed`/`given_up` exclusivity).
  - `artifacts/omega-integration.md`
  - `tests/omega-resume.test.mjs`, `tests/omega-idempotency.test.mjs`

## Phase 3 & Phase 4 — Agent Contracts + Central Tirion Worker
- **Deliverables:**
  - `src/contracts.js`: Shared schemas/validators for Watcher metrics, Doctor diagnosis, Fixer patch + rollback artifact, Prover proof bundle, SonarQube report, and PR result.
  - `src/tirion-worker.js`: Dedicated Tirion CLI wrapper around `tirion --prompt` featuring configurable timeout, stdout/stderr & exit code capture, rate-limit (`429`/`503`/quota) & provider failure classification vs coding/no-diff failure, bounded exponential backoff, idempotency guard across recovery, secret redaction, and JSONL audit log (`runs/tirion-audit.jsonl` recording `requestId`, `durationMs`, `status`, `exitCode`, `costUsd` when reported).
  - `src/agents/watcher.js`: Warm-up + repeated runs, median calculation, configurable threshold/pattern, SQL execution timeout (`MAX_EXECUTION_TIME`), read-only session guarantee.
  - `src/agents/doctor.js`: Dynamic table discovery (`SHOW TABLES`), index/column inspection, `EXPLAIN FORMAT=JSON` bottleneck classification, zero writes.
  - `src/agents/fixer.js`: Uses `tirion-worker.js`, isolated git worktree lifecycle (clean removal on failure & after diff capture if pushed/cleaned properly), supports SQL + optional migration + optional `rollback.sql`, preserves existing `npm run fix` CLI contract.

## Phase 5 & Phase 9 — SonarQube Quality Gate Automation & Cleanup
- **Deliverables:**
  - `src/sonar-client.js`: Real SonarCloud REST API integration (`qualitygates/project_status`, `project_analyses/search`, `issues/search`, `hotspots/search`, plus PR check polling via `gh`), commit SHA correlation, security/reliability prioritization, formatted retry feedback for Tirion (bounded max 2 retries).
  - `src/agents/pr.js`: Reuses existing PRs by branch/query prefix, passes Sonar feedback cleanly without brittle `npm` shelling, never auto-merges, cleans temp body files in `finally`.
  - `artifacts/sonarqube-evidence/`: Initial findings (including SonarCloud's 32 historical closed issues), analysis of remaining code quality/security items across `src/`, fixes applied in Phase 9, final verified main gate status + commit SHA + timestamps.

## Phase 6 — Database Safety & Performance Proof
- **Deliverables:**
  - `src/agents/prover.js`: Clones source DB (`DB_NAME`) -> isolated test DB (`DB_TEST_NAME`, e.g., `qn_sales_test`), applies forward migrations cleanly, tests `rollback.sql` when present (on clean rollback verification step), enforces `MAX_EXECUTION_TIME` / cancellation, checks explicit `ORDER BY` preservation (vs unordered multi-column bag equality when unordered), NULL-safe comparison distinguishing `NULL` from `''` and `'0'` from `0`, duplicate-row cardinality check, `>= 2x` median speedup gate, and regression re-verification.

## Phase 7 — Fix Morning Report & Runtime Dashboard
- **Deliverables:**
  - `src/report.js`: Fixes `Fixed: 0` counting bug and `state.json`-missing crash by parsing persisted `runs/state.json` AND `runs/*.log` (`run-2-night-shift.log`, `evidence/*.log`), plus `runs/tirion-audit.jsonl`, Omega workflow store, and `artifacts/sonarqube-evidence/` when available. Generates `artifacts/morning-report.md`, `artifacts/morning-report.json`, and `artifacts/morning-report.html` containing all 17 required sections without converting missing metrics into zero.
  - `src/dashboard.js`: Lightweight Node HTTP runtime dashboard (`npm run dashboard`) reading persisted `runs/state.json`, `runs/omega/`, `runs/tirion-audit.jsonl`, `artifacts/morning-report.json`, and SonarCloud status dynamically (zero hardcoded sample data).

## Phase 8 — Automated Test Suite (`npm test`)
- **Deliverables:**
  - Use Node's built-in `node --test` runner (`npm test` runs fast deterministic unit/contract/Omega tests in `tests/*.test.mjs`; separate `npm run test:integration` for isolated live MySQL/Tirion checks).
  - Refactor `src/bin-paths.js` to export `resolveBinary()` lazily / override-friendly so offline unit tests never crash at import when optional external CLIs aren't on `PATH`.
  - Tests covering all 15 required scenarios cleanly with explicit separation between mocked unit tests and real isolated integration runs.

## Phase 10, 11, 12 — Documentation, Real Crash-Recovery Drill & Scorecard
- Update `.gitignore` selectively so committed evidence (`artifacts/*.md`, `artifacts/morning-report.*`, `artifacts/sonarqube-evidence/`) stays tracked while raw ephemeral scratch artifacts remain ignored.
- Rewrite `README.md` with all 19 sections + Mermaid diagram + explicit attribution.
- Run a genuine isolated crash-recovery drill (`SIGKILL` mid-run -> restart -> verify skipped steps, resumed work, zero duplicate PRs, consistent Omega store + state) and record raw output in `artifacts/crash-recovery-evidence.md`.
- Compile honest `artifacts/hackathon-scorecard.md` grounded purely in observed code, test outputs, logs, and documented remaining external blockers.
