import fs from 'fs';
import path from 'path';
import {
  FileOmegaDurableTaskJournalStore,
  FileWorkflowRunStore,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY,
  continueWorkflowRunRecord,
  createWorkflowCheckpointer,
  workflowRunCheckpoint,
} from '@future-agi/omega-core';
import { createOmega } from '@future-agi/omega-core/framework';

/**
 * Ensures Omega persistence stores (workflow run store, durable task journal, tool journal)
 * have a writable local OMEGA_HOME and tool journal directory even inside restricted sandboxes.
 */
export function ensureOmegaEnvironment(baseDir = path.resolve('runs', 'omega')) {
  const absBase = path.resolve(baseDir);
  const homeDir = path.join(absBase, 'omega-home');
  const toolJournalDir = path.join(absBase, 'tool-journal');

  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(toolJournalDir, { recursive: true, mode: 0o700 });

  if (!process.env.OMEGA_HOME) {
    process.env.OMEGA_HOME = homeDir;
  }
  if (!process.env.OMEGA_TOOL_JOURNAL_DIR) {
    process.env.OMEGA_TOOL_JOURNAL_DIR = toolJournalDir;
  }

  return { baseDir: absBase, homeDir: process.env.OMEGA_HOME, toolJournalDir: process.env.OMEGA_TOOL_JOURNAL_DIR };
}

export function createOmegaPersistence({ baseDir = path.resolve('runs', 'omega'), durability = 'sync' } = {}) {
  const env = ensureOmegaEnvironment(baseDir);
  const workflowRunsPath = path.join(env.baseDir, 'workflow-runs.json');
  const durableJournalPath = path.join(env.baseDir, 'durable-journal.jsonl');

  const workflowRunStore = new FileWorkflowRunStore(workflowRunsPath);
  const checkpointer = createWorkflowCheckpointer({
    store: workflowRunStore,
    durability,
    maxCheckpoints: Infinity,
  });
  const durableJournalStore = new FileOmegaDurableTaskJournalStore(durableJournalPath);

  return {
    ...env,
    workflowRunsPath,
    durableJournalPath,
    workflowRunStore,
    checkpointer,
    durableJournalStore,
  };
}

/**
 * Runs or safely resumes an Omega workflow on a persistent thread.
 * - Completed threads (`succeeded`) return their stored run output without repeating steps unless `allowRestartCompleted` is set.
 * - Crashed/interrupted runs (with `workflowCheckpointRunning` or `waiting`) resume cleanly via `app.runWorkflow` thread checkpointer.
 * - Failed runs resume from their latest failed checkpoint via `app.resumeWorkflow` + `continueWorkflowRunRecord` without re-running completed prior steps.
 */
export async function resumeOrRunCycleWorkflow({
  workflow,
  input,
  threadId,
  persistence,
  app = createOmega(),
  onEvent,
  allowRestartCompleted = false,
  metadata = {},
} = {}) {
  const { workflowRunStore, checkpointer } = persistence;
  const existingRuns = workflowRunStore.listByThread
    ? await workflowRunStore.listByThread(threadId, { limit: 10 })
    : (await workflowRunStore.list()).filter((r) => r?.metadata?.threadId === threadId);

  const latest = existingRuns[0];

  if (latest && latest.status === 'succeeded' && !allowRestartCompleted) {
    return {
      mode: 'replayed_succeeded',
      resumed: false,
      record: latest,
      output: latest.run,
      events: latest.streamEvents ?? [],
    };
  }

  const events = [];
  const handleEvent = async (ev) => {
    events.push({
      kind: ev.kind,
      nodeId: ev.nodeId ?? null,
      superstep: ev.superstep ?? null,
      timestamp: ev.timestamp,
      error: ev.error ?? null,
    });
    if (typeof onEvent === 'function') {
      await onEvent(ev);
    }
  };

  if (latest && latest.status === 'failed') {
    const checkpoint = workflowRunCheckpoint(latest, 'latest');
    const resumedRun = await app.resumeWorkflow(workflow, input, {
      checkpoint,
      previousSteps: latest.run.steps,
      previousCheckpoints: latest.run.checkpoints,
      runId: latest.id,
      onEvent: handleEvent,
      metadata,
    });

    const continued = continueWorkflowRunRecord({
      record: latest,
      workflow: workflow.workflow ?? workflow,
      input: { input, metadata },
      run: resumedRun,
      streamEvents: events,
      checkpointId: checkpoint.id,
      source: 'querynight-resume',
      metadata: {
        ...latest.metadata,
        threadId,
        resumedFromRunId: latest.id,
        resumedAt: new Date().toISOString(),
        ...metadata,
      },
    });
    const saved = await workflowRunStore.save(continued);
    return {
      mode: 'resumed_failed',
      resumed: true,
      record: saved,
      output: resumedRun,
      events,
    };
  }

  const isCrashInterrupted = Boolean(
    latest &&
      (latest.status === 'waiting' ||
        Boolean(latest.metadata?.[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY])),
  );

  const runOutput = await app.runWorkflow(workflow, input, {
    threadId,
    checkpointer,
    onEvent: handleEvent,
    metadata,
  });

  const updatedRuns = workflowRunStore.listByThread
    ? await workflowRunStore.listByThread(threadId, { limit: 1 })
    : (await workflowRunStore.list()).filter((r) => r?.metadata?.threadId === threadId);

  return {
    mode: isCrashInterrupted ? 'resumed_interrupted' : 'fresh_run',
    resumed: isCrashInterrupted,
    record: updatedRuns[0] ?? null,
    output: runOutput,
    events,
  };
}
