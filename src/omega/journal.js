import path from 'path';
import {
  FileOmegaDurableTaskJournalStore,
  createOmegaDurableTaskJournalRecord,
  omegaDurableTaskStepIdempotencyKey,
  planOmegaDurableTaskRecovery,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
} from '@future-agi/omega-core';
import { ensureOmegaEnvironment } from './runtime-store.js';

let singleton = null;
let singletonPath = null;

export function getOmegaJournalStore(storePath = path.resolve('runs', 'omega', 'durable-journal.jsonl')) {
  ensureOmegaEnvironment(path.dirname(storePath));
  const abs = path.resolve(storePath);
  if (singleton && singletonPath === abs) return singleton;
  singleton = new FileOmegaDurableTaskJournalStore(abs);
  singletonPath = abs;
  return singleton;
}

/**
 * Legacy helper preserved for backward-compatible callers, backed directly by
 * FileOmegaDurableTaskJournalStore.
 */
export async function runOmegaStepOnce({
  runId,
  cycleId,
  queryName,
  step,
  attempt = 1,
  input = null,
  fn,
  storePath,
}) {
  const store = getOmegaJournalStore(storePath);
  const taskId = `querynight:${runId}:${cycleId}:${queryName || 'cycle'}`;
  const epochId = `attempt-${attempt}`;
  const stepId = String(step);
  const idempotencyKey = omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId });

  const existing = await store.get(idempotencyKey);
  if (existing && existing.status === 'succeeded') {
    return {
      replayed: true,
      idempotencyKey,
      value: existing.result ?? null,
    };
  }

  await store.save(
    createOmegaDurableTaskJournalRecord({
      taskId,
      epochId,
      stepId,
      idempotencyKey,
      stepKind: 'activity',
      status: 'started',
      input,
      metadata: { startedAt: new Date().toISOString(), step },
    }),
  );

  try {
    const value = await fn();
    await store.save(
      createOmegaDurableTaskJournalRecord({
        taskId,
        epochId,
        stepId,
        idempotencyKey,
        stepKind: 'activity',
        status: 'succeeded',
        input,
        result: value ?? null,
        metadata: { endedAt: new Date().toISOString(), step },
      }),
    );
    return { replayed: false, idempotencyKey, value };
  } catch (err) {
    await store.save(
      createOmegaDurableTaskJournalRecord({
        taskId,
        epochId,
        stepId,
        idempotencyKey,
        stepKind: 'activity',
        status: 'failed',
        input,
        error: err instanceof Error ? err.message : String(err),
        metadata: { endedAt: new Date().toISOString(), step },
      }),
    );
    throw err;
  }
}

/**
 * Executes a multi-step Omega Durable Task Epoch with genuine checkpointing, replay,
 * and orphaned in-progress recovery via `planOmegaDurableTaskRecovery` + `runOmegaDurableTaskEpoch`.
 */
export async function executeDurableQueryEpoch({
  taskId,
  epochId,
  steps,
  journal,
  claimLeaseMs = 600_000,
  staleAfterMs = 0,
  metadata = {},
} = {}) {
  const store = journal ?? getOmegaJournalStore();
  const expectedStepIds = steps.map((s) => s.stepId);

  // Inspect prior attempts under this taskId so succeeded activities replay across retries
  // while failed steps advance cleanly to a fresh epochId without transition conflicts.
  const allTaskRecords = await store.list({ taskId });
  const succeededByStep = new Map();
  for (const rec of allTaskRecords) {
    if (rec.status === 'succeeded') {
      succeededByStep.set(rec.stepId, rec);
    }
  }

  let effectiveEpochId = epochId;
  let suffix = 1;
  while (true) {
    const probePlan = await planOmegaDurableTaskRecovery({
      taskId,
      epochId: effectiveEpochId,
      journal: store,
      expectedStepIds,
      staleAfterMs,
    });
    if ((probePlan.failedStepIds ?? []).length === 0) {
      break;
    }
    suffix += 1;
    effectiveEpochId = `${epochId}-retry-${suffix}`;
  }

  const recoveryPlan = await planOmegaDurableTaskRecovery({
    taskId,
    epochId: effectiveEpochId,
    journal: store,
    expectedStepIds,
    staleAfterMs,
  });

  // In a single-host crash recovery after SIGKILL, steps left in `started` status are explicitly
  // taken over only if the step declares `safeToTakeOver !== false`; otherwise surfaced as needing review.
  const takeOverStepIds = (recoveryPlan.unsafeStartedStepIds ?? []).filter((sid) => {
    const def = steps.find((s) => s.stepId === sid);
    return def?.safeToTakeOver !== false;
  });

  const mappedSteps = steps.map((s) => {
    const priorSucceeded = succeededByStep.get(s.stepId);
    const idempotencyKey =
      s.idempotencyKey ??
      priorSucceeded?.idempotencyKey ??
      omegaDurableTaskStepIdempotencyKey({
        taskId,
        epochId: effectiveEpochId,
        stepId: s.stepId,
      });

    return {
      stepId: s.stepId,
      stepKind: s.stepKind ?? 'activity',
      input: s.input ?? null,
      idempotencyKey,
      metadata: s.metadata,
      handler: async (ctx) => {
        const startedAt = new Date().toISOString();
        const out = await s.run(ctx);
        return {
          result: out?.result ?? out ?? null,
          metadata: {
            startedAt,
            endedAt: new Date().toISOString(),
            ...(out?.metadata ?? {}),
          },
        };
      },
    };
  });

  const receipt = await runOmegaDurableTaskEpoch({
    taskId,
    epochId: effectiveEpochId,
    steps: mappedSteps,
    journal: store,
    claimLeaseMs,
    takeOverStepIds,
    metadata: {
      ...metadata,
      requestedEpochId: epochId,
      effectiveEpochId,
      recoveryDecision: recoveryPlan.decision,
      recoveryStatus: recoveryPlan.status,
      takenOverSteps: takeOverStepIds,
    },
  });

  return {
    recoveryPlan,
    receipt,
    replayedStepIds: receipt.steps.filter((s) => s.replayed).map((s) => s.stepId),
  };
}

export async function inspectEpochRecovery({ taskId, epochId, expectedStepIds, journal }) {
  const store = journal ?? getOmegaJournalStore();
  const plan = await planOmegaDurableTaskRecovery({
    taskId,
    epochId,
    journal: store,
    expectedStepIds,
    staleAfterMs: 0,
  });
  const replay = await replayOmegaDurableTaskEpoch({
    taskId,
    epochId,
    journal: store,
    expectedStepIds,
  });
  return { plan, replay };
}
