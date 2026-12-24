# QueryNight — Phase 1 Initial Technical Audit

**Repository audited:** `https://github.com/Shubhamver45/querynight` (base commit `8d2ff6a`, branch `feat/nightshift-upgrade`)  
**SonarCloud project:** `Shubhamver45_querynight` (`https://sonarcloud.io/project/overview?id=Shubhamver45_querynight`)  
**Audit date:** 2026-12-23  
**Existing dependencies:** `@future-agi/omega-core@^1.4.2`, `dotenv@^16.4.7`, `mysql2@^3.9.2` (Node.js ESM, `node v24.11.0` observed).

---

## 1. Repository & Inventory Summary

| File / Path | Lines / Size | Current Purpose | Audit Status |
|---|---|---|---|
| `package.json` | 30 lines | ESM manifest + 9 scripts (`queries:run`, `db:seed`, `diagnose`, `fix`, `prove`, `fixprove`, `pr`, `night`, `report`) | **Gap:** No `test` script, no linter script, no dashboard script. |
| `.env.example` | 5 lines | `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | **Gap:** Missing documented optional env vars (`QN_WAIT_MINUTES`, `QN_MAX_CYCLES`, `QN_TIRION_TIMEOUT_MS`, `FIXER_EXTRA_PROMPT`, `SONAR_PROJECT_KEY`, `GITHUB_TOKEN`, `QN_*` binary overrides). |
| `.gitignore` | 5 lines | Ignores `node_modules/`, `.env`, `.DS_Store`, `artifacts/` | **Risk:** Ignoring all of `artifacts/` prevents curated evidence, reports, and architecture docs from being committed cleanly alongside code unless selectively allowlisted or stored separately. |
| `README.md` | 3 lines | Placeholder title + 1 sentence | **Critical Gap:** Completely fails hackathon requirements (missing architecture, agent roles, Omega/Tirion/Sonar integration explanations, setup/env/run/test docs, logs summary, AI tool disclosure). |
| `src/bin-paths.js` | 39 lines | Resolves `GIT`, `GH`, `TIRION`, `NODE`, `NPM` as absolute paths | **Bug / Testability Blocker:** Throws eagerly at module import if `gh`, `tirion`, or `npm` is missing on `PATH` (breaks offline unit tests or hosts without every binary installed unless `QN_*` overrides are injected). |
| `src/seed.js` | 376 lines | Seeds `customers` (5k), `products` (500), `orders` (30k), `order_items`, `payments` into `DB_NAME` (`qn_sales`) and exports `generateOrderBatch` | Working; drops and recreates tables inside `DB_NAME` cleanly, exports batch generator used by `night.js`. |
| `src/run-queries.js` | 61 lines | Runs all `src/queries/*.sql` once and prints JSON timings | Working CLI helper; lacks SQL execution timeout / read-only enforcement. |
| `src/agents/watcher.js` | 126 lines | Runs warm-up + 3 timed runs per `.sql` file, takes median, flags `name.startsWith('slow_') && timeMs > 150` | **Gap:** Hardcodes `slow_` prefix & `150ms` threshold; no query timeout/cancellation; reads prod/source DB without `SET SESSION TRANSACTION READ ONLY` or `MAX_EXECUTION_TIME`. |
| `src/agents/doctor.js` | 135 lines | Inspects `SHOW INDEX` on 5 hardcoded tables + runs `EXPLAIN FORMAT=JSON` on flagged queries | **Gap:** Hardcoded table list `['customers', 'products', 'orders', 'order_items', 'payments']`; assumes MySQL 9 `query_plan` format downstream; no schema/column metadata or bottleneck structured rules. |
| `src/agents/fixer.js` | 485 lines | Creates git worktree/branch, invokes `tirion --prompt` with `execFileSync` (8m timeout), validates allowed diff, commits SQL + 1 migration | **Critical Gaps:** Uses `--shell-sandbox off`; catches `ETIMEDOUT` but throws raw errors on other failures; no retry/backoff inside Fixer itself; duplicated diff-filtering helper (`ensureOnlyAllowedChanges` defined but unused while inline block repeats logic); no request ID / duration / structured audit JSONL; leaves worktree behind on success if caller only cleans on failure; does not generate rollback SQL. |
| `src/agents/prover.js` | 229 lines | Clones `qn_sales` -> `qn_sales_test`, applies `migrations/*.sql`, runs original + fixed 3x, checks `JSON.stringify(rows)` equality + `fixed.median <= orig.median / 2` | **Bugs / Safety Gaps:** `normalizeRows()` sorts only by first column (`colNames[0]`), ignoring tie columns and destroying/ignoring explicit `ORDER BY` semantics; coerces `null`, `undefined`, and `''` identically to `''` (NULL-unsafe comparison!); assumes index migration works blindly without idempotency/rollback test; no query timeout; `multipleStatements: true` enabled unnecessarily. |
| `src/agents/pr.js` | 497 lines | Pushes branch, checks `gh pr list`, creates draft PR, polls `gh pr checks` for SonarCloud (10m), marks `pr ready` on pass, or runs 1 retry via `npm run fix` + `npm run prove` and closes failing PRs | **Critical Gaps:** Retries via nested `npm run fix`/`npm run prove` child processes instead of workflow steps; hardcoded `'main'` base branch; polls `gh pr checks` only (does not query SonarCloud API for exact commit SHA, security/reliability findings, or store evidence); `gh` unauthenticated on this host blocks live execution; temp PR body file in `os.tmpdir()` never unlinked; Sonar retry count is 1 (not bounded/configurable up to 2). |
| `src/night.js` | 1,198 lines | Main 24/7 loop (`--once` or 20m interval), seeds 500 orders per cycle >1, invokes `defineHarness().defineAgentProcess(...)`, tracks progress in `runs/state.json`, runs end-of-cycle regression checks | **Critical Architecture Gap:** **Does NOT run an Omega durable workflow.** Uses a monolithic hand-rolled `runs/state.json` state machine; never imports `src/omega/cycle-workflow.js` or `src/omega/journal.js`. Also has state bug visible in `run-2-night-shift.log` (`slow_03` simultaneously marked `passed` and `given_up` by cycle 40!). |
| `src/omega/cycle-workflow.js` | 39 lines | Defines an Omega workflow via `defineWorkflow` + `toolStep`s (`watcher`, `doctor`, `fixer`, `prover`, `pr`) | **Dead Code:** Never imported anywhere in `src/`. Steps have no bound `tool()` execute handlers, no explicit `workflowEdge` conditional routing, no checkpointer or runner. |
| `src/omega/journal.js` | 79 lines | Wraps `FileOmegaDurableTaskJournalStore` (`runOmegaStepOnce`) | **Dead Code:** Never imported anywhere in `src/`. Does not use `runOmegaDurableTaskEpoch` or `planOmegaDurableTaskRecovery`. |
| `src/fix.js`, `src/prove.js`, `src/fixprove.js`, `src/diagnose.js`, `src/pr.js` | 40–175 lines | Standalone CLI wrappers using `defineHarness()` | Working helpers, though `fixprove.js` mixes `@future-agi/omega-core/harness-os-sdk` without durable workflow recovery. |
| `src/report.js` | 499 lines | Builds `artifacts/morning-report.html` from `runs/state.json`, latest `runs/night-*.log`, and `gh pr list` | **Critical Bugs:** (1) Crashes immediately on a clean repo where `runs/state.json` is absent (`Could not determine activeRunId`), even though `runs/run-2-night-shift.log` exists; (2) **Fixed: 0 bug** — when `gh` is unauthenticated/offline (`prList = []`), every passing query hits `if (pr && isSonarPass(sonar))` -> `false` -> `failed.push({ error: 'No matching PR for fixer branch' })`, turning real optimizations into failures (`Fixed: 0`); (3) No JSON or Markdown report (`artifacts/morning-report.md` / `.json`); (4) Hardcodes `<array>.sort()` fallback concerns & missing data converted awkwardly; (5) No live runtime dashboard. |
| `evidence/run-1-8h.log` | 605 lines | ~8-hour unattended run log (`2026-12-20T20:26Z` to `2026-12-21T03:54Z`) | Preserved intact (read-only evidence). |
| `evidence/pull-the-plug-demo.log` | 3,164 B | Real interrupted run log (`night-2026-12-23T06-00-03-988Z`) showing resume behavior | Preserved intact (read-only evidence). |
| `runs/run-2-night-shift.log` | 1,049 lines | 15h 06m unattended run (`2026-12-22T12:20:31Z` cycle-1 to `2026-12-23T03:26:56Z` cycle-42) | Preserved intact (read-only evidence). Shows `slow_03` passing at `2.01x` (PR #3 reused), `slow_01` and `slow_02` failing `<2x` (`given_up`), later `cycle-40` retrying `slow_01` (still `1.16x`), and `slow_03` regression checks staying `2.12x–2.30x`. |

---

## 2. Live External Telemetry Snapshot (Verified at Audit Time)

### Local MySQL (`127.0.0.1:3306`)
- Accessible cleanly outside sandbox (`root` with blank password).
- Databases present: `qn_sales`, `qn_sales_test` (plus `qn_practice`, `qn_practice_test`, `sales_night_db`, `sales_night_test_db`).
- **Toolchain blockers observed:** `gh auth status` returns `gh: unknown command or unauthenticated` and `GITHUB_TOKEN`/`SONAR_TOKEN` are unset. Git SSH push auth to `git@github.com:Shubhamver45/querynight.git` works, and public GitHub REST API + public SonarCloud API respond over HTTPS.

### GitHub Repository (`Shubhamver45/querynight`)
- Public repo, default branch `main` at `8d2ff6a`.
- PRs observed via API:
  - **PR #1** (`closed`, draft): `Speed up slow_03_leading_wildcard_product_match: 2.23x faster` (`head: fixer/slow_03-2026-12-19t18-03-57-819z`)
  - **PR #2** (`open`, draft): `Speed up slow_03_leading_wildcard_product_match: 2.51x faster` (`head: fixer/slow_03_leading_wildcard_product_match-2026-12-20t20-10-39-699z`)
  - **PR #3** (`closed`, draft): `Speed up slow_03_leading_wildcard_product_match: 2.22x faster` (`head: fixer/slow_03_leading_wildcard_product_match-2026-12-20t20-14-10-222z`)
- Note: PR #2 has remained an open draft rather than marked ready despite passing checks, likely due to `gh`/permission or polling paths.

### SonarQube Cloud (`Shubhamver45_querynight`)
- `projectStatus.status`: `"OK"` on revision `8d2ff6abbb078c003d35091d7288d5d1f73b7d1e` (`2026-12-23T06:08:38+0000`).
- Metrics: `ncloc=3429`, `bugs=0`, `vulnerabilities=0`, `code_smells=0`, `security_hotspots=0`, `duplicated_lines_density=0.8%`.
- Historical issues show **32 closed/resolved issues** already caught and fixed on `main` (e.g., `S2871` missing sort comparator in `report.js`, `S3923` identical conditional branches in `night.js`, `S8786` backtracking regexes in `fixer.js`/`pr.js`, `S4036` PATH vulnerabilities fixed via `bin-paths.js`).

---

## 3. Critical Defects & Risks Found

1. **Simulated/Disconnected Omega Workflow Layer:** `src/omega/cycle-workflow.js` and `src/omega/journal.js` exist in the repository but are dead code. `night.js` runs custom loops around `defineHarness().defineAgentProcess()`, NOT `AgentWorkflowRunner`, `FileWorkflowRunStore`, `createWorkflowCheckpointer`, or `runOmegaDurableTaskEpoch`.
2. **Result-Proofing Correctness Defects in `prover.js`:**
   - `normalizeRows` sorts every query output solely by `colNames[0]`, discarding multi-column `ORDER BY` correctness checks and risking unstable tie ordering.
   - `null`, `undefined`, and `''` all collapse to `''`, masking NULL vs empty-string bugs.
   - No `MAX_EXECUTION_TIME` / statement timeout or query cancellation mechanism.
   - Migrations apply cleanly on `qn_sales_test`, but Fixer/Prover never generate or validate `rollback.sql` scripts.
3. **Slow_01 and Slow_02 Remaining Unsolved:** Inspecting `src/queries/slow_01*.sql` and `slow_02*.sql` + `run-2-night-shift.log` shows Fixer repeatedly failed to hit `>= 2x` (achieving only `0.94x–1.34x`) while PR #2 (`slow_03`) stayed in draft. Fixer did not distinguish index creation syntax errors / missing composite indexes / MySQL `YEAR(order_date)` sargability transformations cleanly across bounded attempts with full telemetry.
4. **`Fixed: 0` Bug & Fragile Report Pipeline (`src/report.js`):**
   - Requires `runs/state.json` (which is untracked and absent after `git clone`), failing to reconstruct run metrics from `runs/*.log`.
   - Even when `runs/state.json` exists, any failure or unauthenticated state in `gh pr list` drops `Fixed` to `0` instead of accurately separating Prover-verified speedups from SonarQube/PR publishing state.
5. **State Inconsistency Across Long Runs:** In `runs/run-2-night-shift.log`, `slow_03_leading_wildcard_product_match` appears in `passed=1` and simultaneously triggers `SKIP ... given_up=true` by `cycle-40` because `given_up` and `passed` flags were checked in separate cycles without canonical state precedence.
6. **Zero Automated Tests:** There are no `.test.js`/`.test.mjs` files in the repository, and no `npm test` script in `package.json`.
7. **Command & Temp File Hygiene:** `fixer.js` invokes `tirion` with `--shell-sandbox off` via blocking `execFileSync` (cannot stream progress or cleanly distinguish rate-limit HTTP `429`/`503` vs model failure vs SQL coding error without regex heuristics on stdout/stderr), and `pr.js` leaks temp files in `os.tmpdir()`.

---

## 4. Gap Analysis vs. All 5 Hackathon Judging Categories

| Category | Max Pts | Current Honest Standing | Specific Gaps Blocking 90+/100 |
|---|---:|---|---|
| **1. Tirion & SonarQube** | 25 | Strong historical git/SonarCloud foundation (`main` passes 0 issues), weak runtime Sonar API automation | Need live SonarCloud API client keyed by commit SHA, structured issue triage, bounded retry loop (up to 2), committed before/after `artifacts/sonarqube-evidence/`, and reliable Tirion worker audit trail (`requestId`, duration, exit code, cost/failure classification). |
| **2. Omega** | 25 | **High Risk (~10/25 as-is)** because `cycle-workflow.js` & `journal.js` are unused dead code | Must execute cycles via real `@future-agi/omega-core@1.4.2` `AgentWorkflowRunner` + `FileWorkflowRunStore` + `createWorkflowCheckpointer({ durability: 'sync' })` + `FileOmegaDurableTaskJournalStore` (`runOmegaDurableTaskEpoch` / `planOmegaDurableTaskRecovery`), plus automated resume/idempotency tests. |
| **3. Tool Integration** | 20 | Moderate — `night.js` couples Fixer -> Prover -> PR, but retry on Sonar failure shells out to `npm run fix/prove` cleanly only once | Unify Watcher -> Doctor -> Fixer -> Prover -> SonarReviewer -> PrAgent -> Report inside explicit Omega workflow edges & step contracts so Tirion + SonarQube + Omega share typed checkpoints. |
| **4. Real-World Usefulness** | 20 | Strong real problem + 15h log, weakened by Prover comparison flaws, missing rollback SQL, `Fixed: 0` report bug, and 3-line README | Fix Prover (`ORDER BY` / NULL-safe / duplicate-preserving comparison, `MAX_EXECUTION_TIME`, rollback validation), fix `morning-report` (`md`/`json`/`html` + live runtime dashboard), write production-grade `README.md`, and add complete test suite. |
| **5. Demo Video** | 10 | Not bundled/referenced in this repo's `README.md` | Document demo video link placeholder and add real reproducible `pull-the-plug` drill evidence (`artifacts/crash-recovery-evidence.md`). |
