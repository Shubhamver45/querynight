# QueryNight — Hackathon Judging Scorecard (Phase 12)

Strict evidence-based self-assessment against all 5 Night Shift hackathon judging categories. No points are assumed without direct code, test, or runtime log backing.

| Category | Max Score | Self-Assessment Range | Confidence Basis |
|---|---:|---:|---|
| 1. Tirion & SonarQube | 25 | 22–24 / 25 | Live Tirion worktree commits + SonarCloud `OK` gate (`32` resolved issues) |
| 2. Omega | 25 | 23–24 / 25 | Genuine `AgentWorkflowRunner` + `FileWorkflowRunStore` + `FileOmegaDurableTaskJournalStore` verified via `SIGKILL` drill & tests |
| 3. Tool Integration | 20 | 18–19 / 20 | Unified 7-step Omega workflow + Sonar feedback loop to Tirion (live PR mutation gated on `gh` auth on this host) |
| 4. Real-World Usefulness | 20 | 18–19 / 20 | 15h+ real run log, NULL/ordering-strict Prover, rollback validation, fixed morning report + live dashboard |
| 5. Demo Video | 10 | 0–10 / 10 (external upload pending on `querynight` README) | Placeholder link ready in `README.md`; separate demo render must be uploaded to YouTube/Loom by user |

---

## 1. Tirion and SonarQube (25 pts)

**Implemented & Verified:**
- **Central Tirion worker ([`src/tirion-worker.js`](../src/tirion-worker.js)):** Async `spawn` using `tirion --prompt`, configurable timeout with `SIGTERM -> SIGKILL` cleanup, secret redaction, error categorization (`model_rate_limit`, `model_provider_error`, `tool_timeout`, `no_optimization_diff`), bounded retries, cost extraction, and `runs/tirion-audit.jsonl`.
- **Isolated Git worktree enforcement ([`src/agents/fixer.js`](../src/agents/fixer.js)):** Enforces edits strictly to `src/queries/<name>.sql`, one forward migration, and one `_rollback.sql` migration. Verified in live drill commit `255ed321b622e942a8ff453a7eec8a822cf563d5` (`slow_03` `2.03x`).
- **SonarQube Cloud client ([`src/sonar-client.js`](../src/sonar-client.js)) & Evidence ([`artifacts/sonarqube-evidence/`](./sonarqube-evidence/)):** Verified live on `Shubhamver45_querynight` commit `9acd2da7b5d0876a9192bc2c3a12f3cc20011d54` (`status=OK`, `0` bugs, `0` vulnerabilities, `0` code smells, `32` resolved historical issues).

**Remaining Weaknesses / Unproven:**
- Live SonarCloud analysis of the upgraded `feat/nightshift-upgrade` branch commits will trigger only after pushing to GitHub.
- `slow_01` and `slow_02` have not yet crossed the strict `2.0x` speedup bar cleanly without lowering gates.

---

## 2. Omega Integration (25 pts)

**Implemented & Verified:**
- **Real Workflow Graph ([`src/omega/cycle-workflow.js`](../src/omega/cycle-workflow.js)):** Uses `@future-agi/omega-core/framework` `defineWorkflow`, `inputStep`, `toolStep`, `outputStep`, `tool`, and `createOmega` across 7 explicit workflow nodes.
- **Persistent Checkpointer ([`src/omega/runtime-store.js`](../src/omega/runtime-store.js)):** Uses `FileWorkflowRunStore` + `createWorkflowCheckpointer({ durability: 'sync' })` (`workflow-runs.json`).
- **Durable Activity Ledger ([`src/omega/journal.js`](../src/omega/journal.js)):** Uses `FileOmegaDurableTaskJournalStore`, `runOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery`, and `replayOmegaDurableTaskEpoch`.
- **Automated Tests + Live Crash Drill:** [`tests/omega-resume.test.mjs`](../tests/omega-resume.test.mjs) and [`tests/omega-idempotency.test.mjs`](../tests/omega-idempotency.test.mjs) pass (`4/4` tests including isolated child `SIGKILL`), backed by real MySQL/Tirion drill [`artifacts/crash-recovery-evidence.md`](./crash-recovery-evidence.md).

**Remaining Weaknesses / Unproven:**
- Omega multi-agent conversation routing (`agentStep` with live LLM model keys) is intentionally avoided inside Coordinator so healthy queries never spend tokens; Tirion remains the dedicated coding model worker inside `toolStep`.

---

## 3. Tool Integration (20 pts)

**Implemented & Verified:**
- [`src/night.js`](../src/night.js) executes Watcher -> Doctor -> Fixer (Tirion + `FileOmegaDurableTaskJournalStore`) -> Prover -> Sonar Validation -> Draft PR -> Morning Report inside a single Omega workflow thread.
- [`src/agents/pr.js`](../src/agents/pr.js) feeds prioritized SonarCloud Security/Reliability issues directly back to Tirion (bounded `<= 2` retries) while checking PR prefixes to avoid duplicate PRs.
- Unit tests 9 and 10 ([`tests/querynight-core.test.mjs`](../tests/querynight-core.test.mjs)) pass.

**Remaining Weaknesses / Unproven:**
- Live `gh` CLI mutations (`gh pr create`, `gh pr ready`) could not be re-executed on this machine because `gh auth status` is unauthenticated; historical PRs `#1`, `#2`, and `#3` on GitHub remain verified proof from earlier authenticated runs.

---

## 4. Would a Real Team Leave This Running? (20 pts)

**Implemented & Verified:**
- **Database Safety:** Read-only sessions & `MAX_EXECUTION_TIME` on Watcher/Doctor (`CREATE TABLE` rejected in [`tests/integration-live.test.mjs`](../tests/integration-live.test.mjs)); isolated `qn_sales_test` clone + rollback validation in Prover.
- **Correctness Proof:** Strict NULL-safe, duplicate-preserving, `ORDER BY`-respecting comparator rejecting false wins regardless of speedup.
- **Morning Report & Dashboard ([`src/report.js`](../src/report.js), [`src/dashboard.js`](../src/dashboard.js)):** Fixed the `Fixed: 0` bug cleanly (now accurately reports `Fixed: 1`, `Rejected: 2` across [`runs/run-2-night-shift.log`](../runs/run-2-night-shift.log)), generates Markdown/JSON/HTML covering all 17 required sections without fabricating zeroes for missing data, and serves a live runtime dashboard (`npm run dashboard`).
- **16/16 Unit Tests & 2/2 Live Integration Tests** passing after final edits.

**Remaining Weaknesses / Unproven:**
- After Tirion edits files inside an isolated worktree without symlinked `node_modules`, Tirion's internal verification attempt fails if it ignores prompts and runs `npm run prove` itself (handled safely by Fixer as `tool_execution_error` on `slow_01`).

---

## 5. Demo Video (10 pts)

- Not scored internally because final judging depends on uploading the <= 3-minute video URL into [`README.md`](../README.md) and the Devpost/hackathon submission form.
