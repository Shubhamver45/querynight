# QueryNight — Architecture Review

## 1. Current As-Is Runtime Architecture

Today, the runtime splits into disconnected layers:

1. **Imperative Coordinator (`src/night.js`):**
   - Owns a monolithic 1,198-line loop managing `runs/state.json`, cycle scheduling, incremental MySQL order inserts (`generateOrderBatch`), regression checking, and `harness.defineAgentProcess(...)`.
   - Uses `@future-agi/omega-core` (`defineHarness`, `writeFileAtomicSync`) only as a shallow process wrapper; the workflow graph (`src/omega/cycle-workflow.js`) and durable task ledger (`src/omega/journal.js`) are unreferenced dead code.
2. **Agent Modules (`src/agents/*.js`):**
   - Implicit JSON/file conventions (`artifacts/<runId>/diagnosis_*.json`, `artifacts/proof-*.json`, raw `stdout` line parsing between `pr.js` and `npm run fix`).
   - `fixer.js` mixes git worktree orchestration, prompt construction, `tirion` CLI execution, secret redaction, and commit creation inside a single 485-line module.
   - `pr.js` polls only `gh pr checks`, lacks direct SonarCloud REST inspection, and spawns subprocesses (`npm run fix`, `npm run prove`) on retry instead of re-entering workflow steps.
3. **Reporting (`src/report.js`):**
   - Fails hard when `runs/state.json` is absent; cannot summarize `runs/*.log`; marks proven queries as failed (`Fixed: 0`) whenever GitHub CLI (`gh`) cannot resolve PRs.

---

## 2. Verified `@future-agi/omega-core@1.4.2` Capabilities

Inspection of `node_modules/@future-agi/omega-core/dist/*.d.ts` confirms the following **genuinely supported** runtime primitives in the installed version (`1.4.2`):

| Primitive / Class | Exported From | Runtime Behavior |
|---|---|---|
| `createOmega`, `tool`, `defineWorkflow`, `inputStep`, `toolStep`, `decisionStep`, `outputStep`, `workflowEdge` | `@future-agi/omega-core/framework` (`defineWorkflow`, steps & edges also on `@future-agi/omega-core`) | Compiles a validated DAG with conditional/fallback edges and executable tool definitions wired directly into `OmegaApp.runWorkflow` / `AgentWorkflowRunner`. |
| `FileWorkflowRunStore` | `@future-agi/omega-core` / `./workflow-runs` | Single-file locked persistent store supporting atomic `saveIf`, `appendCheckpoint`, thread lookup (`listByThread`), and `workflowRunEvidence`. |
| `createWorkflowCheckpointer({ store, durability: 'sync' })` | `@future-agi/omega-core` / `./workflow-thread-checkpointer` | Persists every superstep checkpoint synchronously through `FileWorkflowRunStore`. When passed with `threadId`, a restarted process calling `app.runWorkflow(workflow, input, { threadId, checkpointer })` detects `WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY` and resumes from the last committed superstep without re-running completed nodes. |
| `workflowRunStoreToolJournal` & `FileOmegaDurableTaskJournalStore` | `@future-agi/omega-core` | Cross-process file-locked idempotency ledger (`dtjr-*` records with identity/payload fingerprints, legal transitions `started -> succeeded | failed | compensated`) paired with `runOmegaDurableTaskEpoch`, `replayOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery`, and `applyOmegaDurableTaskRecoveryPlan`. |
| `defineHarness` | `@future-agi/omega-core/harness-os-sdk` | Lightweight governed agent process wrapper used by single-step scripts (`diagnose`, `fix`, `prove`, `pr`). |

---

## 3. Target Upgraded Architecture

```mermaid
flowchart TD
    Scheduler["Cycle Scheduler (src/night.js)\nIncremental seed + 20m interval / --once"] --> Epoch["Omega Durable Task Epoch\nFileOmegaDurableTaskJournalStore\n(cycle-level step idempotency & recovery plan)"]
    Epoch --> Workflow["Omega Cycle Workflow (AgentWorkflowRunner)\nFileWorkflowRunStore + Sync Checkpointer"]

    subgraph Pipeline ["Explicit Agent Contracts & Omega Tool Steps"]
      direction TB
      W["Watcher Step\nRead-only prod timing\nwarm-up + median + MAX_EXECUTION_TIME"] --> D["Doctor Step\nDynamic schema/indexes + EXPLAIN JSON\nRead-only bottleneck diagnosis"]
      D --> Q["Per-Query Repair Epoch\n(skip fast_* / passed / given_up)"]
      Q --> F["Fixer Step (Tirion Worker)\nIsolated git worktree + tirion --prompt\nSQL rewrite + migration + rollback SQL"]
      F --> P["Prover Step (DB Safety Gate)\nIsolated test DB + ORDER BY / NULL-safe check\n>=2x speedup + migration rollback test"]
      P --> S["Sonar Reviewer Step\nSonarCloud API + commit SHA check\nPrioritize Security/Reliability issues"]
      S -- "Failed (<=2 retries)" --> F
      S -- "Passed" --> PR["PR Agent Step\nDuplicate PR check + Draft PR\nNever auto-merge"]
    end

    Workflow --> Pipeline
    Pipeline --> R["Morning Report + Dashboard Agent\nartifacts/morning-report.{md,json,html}\nUI Server reading persisted runtime stores"]
```

### Architectural Separation of Responsibilities
1. **What Omega provides natively:**
   - Validated workflow graph compilation (`defineWorkflow`, `toolStep`, `workflowEdge`).
   - Superstep checkpointing and automatic interrupted-thread recovery (`AgentWorkflowRunner` + `FileWorkflowRunStore` + `createWorkflowCheckpointer` with `durability: 'sync'`).
   - Step-level side-effect replay protection and recovery planning (`FileOmegaDurableTaskJournalStore`, `runOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery`, `replayOmegaDurableTaskEpoch`).
2. **What Tirion provides:**
   - Autonomous SQL + index migration + rollback SQL editing inside isolated git worktrees via `tirion --prompt`, guided by Doctor diagnoses and SonarCloud feedback.
3. **What SonarQube Cloud provides:**
   - Independent static analysis and quality gate verification on `main` and PR head commits via REST API & GitHub PR checks.
4. **What custom QueryNight code provides:**
   - MySQL seeding, read-only query measurement (`watcher`), dynamic schema/EXPLAIN analyzer (`doctor`), Tirion CLI resilience wrapper (`tirion-worker`), isolated test-DB cloning + deterministic row/timing prover (`prover`), GitHub PR deduplication (`pr`), overnight log + report synthesizer (`report`), and HTTP runtime dashboard (`dashboard`).

---

## 4. Key Safety & Correctness Invariants

- **Database safety:** Watcher and Doctor set session `TRANSACTION READ ONLY` and `MAX_EXECUTION_TIME`; Prover mutates ONLY `DB_TEST_NAME` (`qn_sales_test`), tests rollback SQL cleanly, uses connection-level database selection, and executes queries cleanly without `multipleStatements` during query comparison.
- **Correctness over speed:** Prover rejects any candidate whose exact row count, NULL values, column types/names, duplicate row multiplicities, or `ORDER BY` sequence differ from baseline — regardless of speedup.
- **No fabricated passes / no auto-merge:** If `gh` or `SONAR_TOKEN` is absent, PR creation or Sonar PR triggering fails closed with structured status rather than synthesizing passing results, and PR code never merges automatically.
- **No destructive mutation of historical logs:** `evidence/run-1-8h.log`, `evidence/pull-the-plug-demo.log`, and `runs/run-2-night-shift.log` remain untouched; automated tests and drills run under isolated temporary directories or separate `--run-id` prefixes.
