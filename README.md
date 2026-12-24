# QueryNight

**Autonomous agents that detect, diagnose, rewrite, formally prove, quality-gate, and open draft PRs for slow nightly MySQL report queries.**

---

## 1. Project Overview
QueryNight runs unattended overnight shifts on a MySQL database (`qn_sales`). Every cycle appends realistic order growth, benchmarks report queries in read-only mode, diagnoses slow queries with `EXPLAIN FORMAT=JSON` and schema inspection, invokes **Tirion** (`tirion --prompt`) inside an isolated Git worktree to rewrite SQL and author index/rollback migrations, formally verifies row equivalence and `>= 2x` speedup on an isolated cloned database (`qn_sales_test`), validates code quality on **SonarQube Cloud**, and opens non-duplicate **draft GitHub PRs** without ever auto-merging.

---

## 2. Real-World Problem
Production analytics and operational MySQL reports frequently degrade slowly over days or weeks as order/item tables grow. A query that ran in 40 ms on day 1 quietly becomes a multi-second nightly bottleneck once customer/order counts double—or fails subtly under non-sargable predicates (`YEAR(order_date) = ...`), leading wildcards (`LIKE '%...'`), or correlated subqueries. Engineering teams need a trustworthy overnight workflow that:
- Never mutates production schema or merges unreviewed SQL automatically.
- Rejects faster queries if even a single `NULL`, duplicate row count, or `ORDER BY` position diverges.
- Recovers cleanly from power loss or `SIGKILL` without repeating completed LLM calls or opening duplicate PRs.

---

## 3. Architecture Diagram

```mermaid
flowchart TD
    Night["src/night.js\nOvernight Cycle Orchestrator"] --> OmegaWF["Omega Workflow Graph\nsrc/omega/cycle-workflow.js\nFileWorkflowRunStore + Sync Checkpointer"]
    Night --> OmegaEpoch["Omega Durable Task Epochs\nsrc/omega/journal.js\nFileOmegaDurableTaskJournalStore"]

    OmegaWF --> Watcher["1. Watcher Agent\nsrc/agents/watcher.js\nRead-only + MAX_EXECUTION_TIME\nWarm-up + Median(3)"]
    Watcher --> Doctor["2. Doctor Agent\nsrc/agents/doctor.js\nDynamic tables/indexes\nEXPLAIN JSON bottleneck classifier"]
    Doctor --> Fixer["3. Fixer Agent + Tirion Worker\nsrc/agents/fixer.js + src/tirion-worker.js\nIsolated Git worktree + tirion --prompt\nSQL rewrite + forward & rollback SQL"]
    Fixer --> Prover["4. Prover Agent\nsrc/agents/prover.js\nClones qn_sales -> qn_sales_test\nNULL/Duplicate/ORDER BY check + >=2x gate + rollback test"]
    Prover --> Sonar["5. SonarQube Validation\nsrc/sonar-client.js\nSonarCloud API + Commit SHA verification\nSecurity/Reliability priority feedback"]
    Sonar -- "Gate Failed (<=2 retries)" --> Fixer
    Sonar -- "Gate Passed" --> PR["6. Draft PR Agent\nsrc/agents/pr.js\nPrefix duplicate check + Draft PR\nNever auto-merges"]
    PR --> Report["7. Morning Report & Dashboard\nsrc/report.js + src/dashboard.js\nartifacts/morning-report.{md,json,html}"]
```

### Component Attribution Matrix
| Layer | Provided By | Concrete Runtime Role in QueryNight |
|---|---|---|
| **Omega (`@future-agi/omega-core@1.4.2`)** | Framework SDK | `defineWorkflow`, `inputStep`, `toolStep`, `outputStep`, `tool`, `createOmega`, `FileWorkflowRunStore`, `createWorkflowCheckpointer({ durability: 'sync' })`, `FileOmegaDurableTaskJournalStore`, `runOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery`, `defineHarness`. |
| **Tirion (`tirion --prompt`)** | Coding CLI Agent | Generates SQL query rewrites, composite index `CREATE INDEX` migrations, and matching `_rollback.sql` migrations inside isolated Git worktrees. |
| **SonarQube Cloud (`Shubhamver45_querynight`)** | Static Analysis & Quality Gate | Analyzes `main` and PR head commits via Automatic Analysis; exposed through `src/sonar-client.js` and `gh pr checks`. |
| **QueryNight Custom Runtime** | Repository Source (`src/`) | MySQL seeding/benchmarks, read-only `EXPLAIN` parsing, `tirion` timeout/rate-limit worker, NULL/ordering-strict result verifier, PR deduplicator, overnight report & HTTP dashboard. |

---

## 4. Agent Responsibilities

| Agent | Source File | Explicit Contract |
|---|---|---|
| **Watcher** | [`src/agents/watcher.js`](src/agents/watcher.js) | Sets session `TRANSACTION READ ONLY` + `MAX_EXECUTION_TIME`, executes warm-up + 3 timed runs per `.sql` query, computes median/min/max, flags `slow_*` candidates. Never touches schema or invokes AI models for healthy queries. |
| **Doctor** | [`src/agents/doctor.js`](src/agents/doctor.js) | Discovers tables via `SHOW FULL TABLES`, inspects indexes & columns, runs read-only `EXPLAIN FORMAT=JSON`, extracts full table scans, dependent subqueries, non-sargable predicates, leading wildcards, and sorts. |
| **Fixer** | [`src/agents/fixer.js`](src/agents/fixer.js) | Creates an isolated branch & git worktree, enforces file allowlist (`src/queries/<name>.sql`, 1 forward migration, 1 `_rollback.sql`), invokes Tirion via `src/tirion-worker.js`, commits candidate diff cleanly. |
| **Prover** | [`src/agents/prover.js`](src/agents/prover.js) | Clones `DB_NAME` to isolated `DB_TEST_NAME`, runs forward migrations, validates deterministic read-only queries, compares results (NULL-safe, duplicate-preserving, exact sequence when `ORDER BY` exists), requires `>= 2x` median speedup, validates rollback SQL cleanly. |
| **Sonar Reviewer** | [`src/sonar-client.js`](src/sonar-client.js) | Polls PR checks and verifies SonarCloud REST API metrics/issues tied to the exact commit SHA; prioritizes Security/Vulnerability/Bug findings back to Fixer (bounded `<= 2` retries). |
| **PR Agent** | [`src/agents/pr.js`](src/agents/pr.js) | Verifies existing PRs by branch & query prefix before creating a draft PR; attaches timings & proof summary; never auto-merges. |

---

## 5. Omega Integration
QueryNight executes every overnight cycle through [`src/omega/cycle-workflow.js`](src/omega/cycle-workflow.js) and [`src/omega/runtime-store.js`](src/omega/runtime-store.js):
- A validated 7-step `defineWorkflow` graph (`watcher -> doctor -> fixer -> prover -> sonar_validation -> draft_pr -> morning_report`) executed by `createOmega().runWorkflow(...)` on a deterministic thread ID (`<runId>::<cycleId>`).
- Superstep checkpoints persist synchronously via `FileWorkflowRunStore` (`runs/omega/workflow-runs.json`) + `createWorkflowCheckpointer({ durability: 'sync' })`.
- Per-query repair attempts (`fixer` and `prover`) execute inside `executeDurableQueryEpoch(...)` backed by `FileOmegaDurableTaskJournalStore` (`runs/omega/durable-journal.jsonl`) and `planOmegaDurableTaskRecovery`, preventing duplicate Tirion runs or duplicate PRs if interrupted mid-cycle.
- See [`artifacts/omega-integration.md`](artifacts/omega-integration.md) for API verification details.

---

## 6. Tirion Integration
[`src/tirion-worker.js`](src/tirion-worker.js) wraps headless `tirion --prompt` invocations with:
- Async process spawning via resolved absolute binary path (`shell: false`).
- Configurable execution timeout (`QN_TIRION_TIMEOUT_MS`, default `480000` ms) with `SIGTERM` -> `SIGKILL` escalation.
- Secret redaction (`token`, `secret`, `password`, `ghp_*`, `sqp_*`, `sk-*`).
- Error classification distinguishing retryable model/tooling failures (`model_rate_limit` 429/503, `model_provider_error`, `tool_timeout`, `tool_execution_error`, `no_optimization_diff`) from SQL optimization rejections.
- Bounded exponential backoff (`maxRetries = 2` inside worker, plus cycle-level `toolingBackoffByQuery`).
- Structured JSONL audit log at `runs/tirion-audit.jsonl` recording `requestId`, `idempotencyKey`, `durationMs`, `exitCode`, `costUsd`, `changedFiles`, and `errorCategory`.

---

## 7. SonarQube Integration
[`src/sonar-client.js`](src/sonar-client.js) integrates directly with SonarCloud (`https://sonarcloud.io/api/*`) for project `Shubhamver45_querynight`:
- Checks `api/qualitygates/project_status`, `api/project_analyses/search` (capturing exact commit `revision`), `api/issues/search`, `api/hotspots/search`, and `api/measures/component`.
- Formats actionable remediation prompts ordered by Security (`VULNERABILITY`, `SECURITY_HOTSPOT`) -> Reliability (`BUG`) -> Maintainability (`CODE_SMELL`) for bounded Tirion retries.
- Stores timestamped evidence snapshots in [`artifacts/sonarqube-evidence/`](artifacts/sonarqube-evidence/).

---

## 8. Database Safety Model
1. **Read-Only Production Observation:** Watcher and Doctor enforce `SET SESSION TRANSACTION READ ONLY` and `SET SESSION MAX_EXECUTION_TIME` with best-effort query cancellation (`KILL QUERY`).
2. **Isolated Clone Validation:** Prover always drops/recreates `DB_TEST_NAME` (`qn_sales_test` by default) from `DB_NAME` (`qn_sales`) and refuses to run if `DB_TEST_NAME === DB_NAME`.
3. **Read-Only Candidate SQL Guard:** Rejects table-qualified `qn_sales.` references and non-`SELECT`/`WITH` statements in `src/queries/*.sql`.
4. **Reversibility Check:** When Fixer includes a `_rollback.sql` migration, Prover verifies rollback execution inside `qn_sales_test` cleanly.

---

## 9. Performance Proof Methodology
- **Measurement:** 1 warm-up execution + 3 timed runs via `process.hrtime.bigint()`, computing exact median runtime.
- **Equivalence Check:**
  - Strict column list and row count equality.
  - Type- and NULL-aware serialization (`NULL` never collapses to `""`, `0` vs `"0"` preserved).
  - Duplicate multiplicity preserved across rows.
  - Ordered comparison enforced whenever the original query specifies `ORDER BY`; full-row canonical multiset sort when unordered.
- **Acceptance Bar:** Pass requires **100% row equivalence** AND **`fixed.median_ms <= orig.median_ms / 2`** (`>= 2.00x` speedup).

---

## 10. Recovery & Checkpoint Architecture
1. **Workflow Superstep Checkpoints:** Every Omega workflow superstep flushes synchronously to `runs/omega/workflow-runs.json`. Restarting calls `app.runWorkflow` / `app.resumeWorkflow`, skipping completed upstream nodes (`watcher`, `doctor`).
2. **Activity Idempotency Journal:** Succeeded `fixer` and `prover` epochs replay from `runs/omega/durable-journal.jsonl` via Omega's `runOmegaDurableTaskEpoch` + `planOmegaDurableTaskRecovery`.
3. **Coordinator State & PR Guards:** `runs/state.json` is written atomically via Omega `writeFileAtomicSync`; prior `passed` and `given_up` states remain mutually exclusive; PR creation checks existing PRs by branch & query prefix before calling `gh pr create`.

---

## 11. Installation
```bash
git clone https://github.com/Shubhamver45/querynight.git
cd querynight
npm ci
cp .env.example .env
# Edit .env with local MySQL credentials (DB_PASSWORD can be blank for passwordless root)
```
**Prerequisites:** Node.js `>= 20` (tested on `v24.11.0`), MySQL `8.0+`/`9.x`, Git, Tirion CLI (`tirion`), GitHub CLI (`gh`, authenticated for PR creation/polling).

---

## 12. Environment Variables
| Variable | Default | Purpose |
|---|---|---|
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | `localhost`, `3306`, `root`, `""`, `qn_sales` | Primary MySQL target inspected by Watcher & Doctor. |
| `DB_TEST_NAME` | `qn_sales_test` | Isolated MySQL database cloned/mutated exclusively by Prover. |
| `QN_WAIT_MINUTES`, `QN_MAX_CYCLES` | `20`, unlimited | Inter-cycle wait interval and optional cycle cap. |
| `QN_SLOW_THRESHOLD_MS`, `QN_SQL_TIMEOUT_MS` | `150`, `15000` | Slow query detection threshold & query cancellation timeout. |
| `QN_TIRION_TIMEOUT_MS`, `QN_TIRION_MAX_RETRIES` | `480000`, `2` | Per-invocation Tirion timeout & retry cap for transient failures. |
| `QN_SONAR_MAX_RETRIES`, `QN_SONAR_PROJECT_KEY` | `2`, `Shubhamver45_querynight` | Sonar retry bound and SonarCloud project identifier. |
| `SONAR_TOKEN`, `GITHUB_TOKEN` | unset | Optional auth tokens for non-public API queries / PR automation. |
| `QN_GIT`, `QN_GH`, `QN_TIRION`, `QN_NPM` | auto-resolved | Optional absolute binary path overrides. |

---

## 13. Commands to Run
```bash
npm run db:seed       # Create & populate qn_sales tables (~30,000 orders)
npm run queries:run   # Execute all 6 SQL queries once
npm run diagnose      # Run Watcher + Doctor with read-only EXPLAIN inspection
npm run fix -- slow_03        # Run Fixer (Tirion) in isolated worktree for slow_03
npm run prove -- <branch>     # Run Prover against a candidate branch on qn_sales_test
npm run fixprove -- slow_03   # Bounded Fixer + Prover loop
npm run pr -- slow_03         # Open/poll Draft PR with SonarQube Cloud checks
npm run night -- --once       # Execute 1 full durable Omega overnight cycle
npm run report                # Generate artifacts/morning-report.{md,json,html}
npm run dashboard             # Serve live runtime dashboard at http://127.0.0.1:4320
```

---

## 14. Test Instructions
**Unit & Omega Durability Suite (mocked external CLIs/DB + real `SIGKILL` Omega child-process drill):**
```bash
npm test
```
Covers 16 test cases across `tests/omega-idempotency.test.mjs`, `tests/omega-resume.test.mjs`, and `tests/querynight-core.test.mjs`. No live credentials required.

**Live Isolated Integration Verification (requires local MySQL with `qn_sales` seeded):**
```bash
node --test tests/integration-live.test.mjs
```
Mocks are never misrepresented as live runs: unit tests explicitly mock external network/DB boundaries, whereas `integration-live.test.mjs` queries real local MySQL read-only endpoints and live public SonarCloud read endpoints when reachable.

---

## 15. Actual Observed Results (Unattended Run Logs)
Persisted overnight logs and evidence files remain untouched in the repository:
- **Run 1 (`evidence/run-1-8h.log`):** 605 log lines across ~7.5 hours (`2026-12-20T20:26Z` – `2026-12-21T03:54Z`).
- **Pull-the-plug Demo (`evidence/pull-the-plug-demo.log`):** Interrupted mid-job at `2026-12-23T06:07:34Z` (`RESUMED from` verified on restart without re-running completed upstream steps).
- **Run 2 (`runs/run-2-night-shift.log`):** 1,049 log lines spanning **15h 6m 25s** (`2026-12-22T12:20:31Z` cycle-1 to `2026-12-23T03:26:56Z` cycle-42):
  - **Optimized:** `slow_03_leading_wildcard_product_match` (`760 ms -> 349 ms`, `2.18x` speedup; cycle-1 prover `2.01x`, 42 regression checks passing at `2.12x–2.30x`).
  - **Rejected:** `slow_01_correlated_customer_latest_completed_order` (`1.16x < 2x`), `slow_02_function_on_order_date_with_expensive_math` (`0.94x < 2x`).
  - **GitHub PRs:** PR #1 (`closed`, `2.23x`), PR #2 (`open` draft, `2.51x`, SonarCloud check passed), PR #3 (`closed`, `2.22x`).
  - **SonarQube Cloud (`main`):** Quality Gate `OK` (`0` bugs, `0` vulnerabilities, `0` code smells, `0` hotspots, `32` historical issues resolved).

See full machine-generated [`artifacts/morning-report.md`](artifacts/morning-report.md) and [`artifacts/crash-recovery-evidence.md`](artifacts/crash-recovery-evidence.md).

---

## 16. Runtime Dashboard & Visuals
Run `npm run dashboard` and open `http://127.0.0.1:4320` (and `/api/status` for JSON telemetry). The dashboard computes live KPIs directly from persisted logs, Omega `FileWorkflowRunStore`, `runs/tirion-audit.jsonl`, `runs/state.json`, and `artifacts/sonarqube-evidence/evidence-report.json` with zero placeholder/sample data.

### Live Runtime Dashboard
![QueryNight Live Runtime Dashboard](docs/screenshots/runtime-dashboard.png)

### Morning Report
![QueryNight Morning Report](docs/screenshots/morning-report.png)

---

## 17. Demo Video
- **Demo Video Link Placeholder:** `[Add 3-minute YouTube/Loom unlisted URL here]`
- Shows Tirion creating fixes, Omega running unattended overnight, and a live pull-the-plug interruption & resume drill.

---

## 18. Known Limitations
1. **`slow_01` and `slow_02` remain rejected:** On this synthetic schema, `tirion` attempts in Run 1/Run 2 improved them only to `0.94x–1.34x`, correctly rejected by the `2x` proof gate rather than relaxing quality standards.
2. **GitHub CLI (`gh`) / Token dependency for live PR mutations:** Pushing branches via SSH works without tokens, while creating/marking PRs ready requires authenticated `gh` or `GITHUB_TOKEN`. Without auth, the PR agent fails closed and does not fake PR success.
3. **Branch SonarCloud scan triggers on PR/push:** Local edits on `feat/nightshift-upgrade` pass local tests & static checks; SonarCloud cloud metrics update automatically once pushed to GitHub.

---

## 19. Other AI Tools Used
- **Tirion (`tirion` CLI v0.5.0.983):** Core runtime code/SQL optimization agent invoked autonomously inside isolated worktrees via `src/tirion-worker.js` and `src/agents/fixer.js`.
- **Antigravity Coding Agent:** Used interactively by the developer during setup, architecture auditing (`artifacts/initial-audit.md`), Omega runtime integration (`src/omega/`), safety hardening, test suite authoring, and documentation review.
