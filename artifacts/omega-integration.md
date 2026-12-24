# QueryNight — Omega Runtime Integration (`@future-agi/omega-core@1.4.2`)

## 1. Installed Version & Verified Primitives
- Package: `@future-agi/omega-core` version `1.4.2`
- Note on package scope: Only `@future-agi/omega-core` (and its subpath exports `/framework`, `/harness-os-sdk`, `/workflow`, `/workflow-runs`) is installed in `package.json`; `@future-agi/omega-sdk` and `@future-agi/omega-memory` are intentionally omitted per repository design.

## 2. Genuine Runtime Architecture

Previously (`8d2ff6a`), `src/omega/cycle-workflow.js` and `src/omega/journal.js` existed as unreferenced dead files while `src/night.js` managed state manually in `runs/state.json`. This upgrade replaces that disconnect with two real, runtime-executed Omega durability layers:

### Layer A — Per-Cycle Durable Workflow Graph (`src/omega/cycle-workflow.js` + `src/omega/runtime-store.js`)
- Built via `@future-agi/omega-core/framework`:
  - `defineWorkflow`, `inputStep`, `toolStep`, `outputStep`, `tool`, and `createOmega()`
  - 7 domain steps executed sequentially as Omega `toolStep` nodes:
    1. `watcher` (`querynight_watcher`)
    2. `doctor` (`querynight_doctor`)
    3. `fixer` (`querynight_fixer`)
    4. `prover` (`querynight_prover`)
    5. `sonar_validation` (`querynight_sonar_validation`)
    6. `draft_pr` (`querynight_draft_pr`)
    7. `morning_report` (`querynight_morning_report`)
- Backed by:
  - `FileWorkflowRunStore` (`runs/omega/workflow-runs.json`) using cross-process file locks and AES encryption keyed via local `OMEGA_HOME` (`runs/omega/omega-home`).
  - `createWorkflowCheckpointer({ store, durability: 'sync', maxCheckpoints: Infinity })`, which flushes every superstep boundary synchronously to disk.
  - `resumeOrRunCycleWorkflow(...)`:
    - Returns stored output immediately (`mode: 'replayed_succeeded'`) if the `(runId, cycleId)` thread already succeeded.
    - Resumes automatically from the last committed `after_superstep` checkpoint via `app.runWorkflow(..., { threadId, checkpointer })` if interrupted mid-flight (`waiting` / `WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY`).
    - Resumes from failed steps via `workflowRunCheckpoint(latest, 'latest')` + `app.resumeWorkflow(...)` + `continueWorkflowRunRecord` + `workflowRunStore.save(...)` without repeating completed upstream nodes.

### Layer B — Per-Query Durable Task Epochs (`src/omega/journal.js`)
- Backed by `FileOmegaDurableTaskJournalStore` (`runs/omega/durable-journal.jsonl`), `runOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery`, and `replayOmegaDurableTaskEpoch`.
- Every query repair attempt runs inside an epoch (`taskId = querynight:<runId>:<queryName>`, `epochId = attempt-<n>` or `<cycleId>-attempt-<n>`) journaling:
  - `fixer`: commits isolated Tirion edit (`tirion --prompt`)
  - `prover`: verifies isolated test DB equivalence & `>= 2x` speedup
  - `sonar_validation`: verifies SonarCloud analysis / PR quality gate
  - `draft_pr`: opens/reuses draft PR (idempotent prefix check)
- Each record stores step kind (`activity`), input, output/error, idempotency key (`dtsk-*`), start/end timestamps, and failure classification.
- On restart after `SIGKILL`, `planOmegaDurableTaskRecovery` identifies completed steps (replayed immediately without re-executing Tirion or creating duplicate PRs) and orphaned `started` steps (`unsafeStartedStepIds`), enabling explicit safe takeover without losing consistency.

## 3. Compatibility & Limitations
- Existing standalone CLI scripts (`npm run diagnose`, `fix`, `prove`, `fixprove`, `pr`) retain `defineHarness` from `@future-agi/omega-core/harness-os-sdk` and preserve CLI stdout/exit contracts.
- Automated verification lives in `tests/omega-resume.test.mjs` and `tests/omega-idempotency.test.mjs`.
