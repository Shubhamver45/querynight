import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  FileOmegaDurableTaskJournalStore,
  createOmegaDurableTaskJournalRecord,
  omegaDurableTaskStepIdempotencyKey,
} from '@future-agi/omega-core';
import {
  executeDurableQueryEpoch,
  inspectEpochRecovery,
  runOmegaStepOnce,
} from '../src/omega/journal.js';
import { ensureOmegaEnvironment } from '../src/omega/runtime-store.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Omega durable task epoch never repeats succeeded side effects across retries', async () => {
  const tmpDir = makeTempDir('qn-omega-idemp-');
  const prevHome = process.env.OMEGA_HOME;
  const prevJournal = process.env.OMEGA_TOOL_JOURNAL_DIR;
  delete process.env.OMEGA_HOME;
  delete process.env.OMEGA_TOOL_JOURNAL_DIR;

  try {
    ensureOmegaEnvironment(path.join(tmpDir, 'omega'));
    const journal = new FileOmegaDurableTaskJournalStore(path.join(tmpDir, 'omega', 'journal.jsonl'));

    const calls = { fixer: 0, prover: 0, draftPr: 0 };
    let proverFailOnce = true;

    const buildSteps = () => [
      {
        stepId: 'fixer',
        stepKind: 'activity',
        input: { query: 'slow_01', attempt: 1 },
        run: async () => {
          calls.fixer += 1;
          return { result: { branchName: 'fixer/slow_01-1' } };
        },
      },
      {
        stepId: 'prover',
        stepKind: 'activity',
        input: { query: 'slow_01', branchName: 'fixer/slow_01-1' },
        run: async () => {
          calls.prover += 1;
          if (proverFailOnce) {
            throw new Error('Transient MySQL connection reset');
          }
          return { result: { pass: true, speedup: 3.1 } };
        },
      },
      {
        stepId: 'draft_pr',
        stepKind: 'activity',
        input: { query: 'slow_01', branchName: 'fixer/slow_01-1' },
        run: async () => {
          calls.draftPr += 1;
          return { result: { prNumber: 42 } };
        },
      },
    ];

    const first = await executeDurableQueryEpoch({
      taskId: 'querynight:run1:slow_01',
      epochId: 'cycle-1-attempt-1',
      steps: buildSteps(),
      journal,
    });

    assert.equal(first.receipt.status, 'failed');
    assert.deepEqual(calls, { fixer: 1, prover: 1, draftPr: 0 });

    proverFailOnce = false;
    const second = await executeDurableQueryEpoch({
      taskId: 'querynight:run1:slow_01',
      epochId: 'cycle-1-attempt-1',
      steps: buildSteps(),
      journal,
    });

    assert.equal(second.receipt.status, 'succeeded');
    assert.ok(second.replayedStepIds.includes('fixer'));
    // Fixer was replayed from FileOmegaDurableTaskJournalStore; never invoked twice.
    assert.deepEqual(calls, { fixer: 1, prover: 2, draftPr: 1 });
  } finally {
    if (prevHome !== undefined) process.env.OMEGA_HOME = prevHome;
    if (prevJournal !== undefined) process.env.OMEGA_TOOL_JOURNAL_DIR = prevJournal;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Omega recovery planner detects interrupted in-progress steps and allows controlled takeover', async () => {
  const tmpDir = makeTempDir('qn-omega-recovery-');
  const prevHome = process.env.OMEGA_HOME;
  const prevJournal = process.env.OMEGA_TOOL_JOURNAL_DIR;
  delete process.env.OMEGA_HOME;
  delete process.env.OMEGA_TOOL_JOURNAL_DIR;

  try {
    ensureOmegaEnvironment(path.join(tmpDir, 'omega'));
    const journal = new FileOmegaDurableTaskJournalStore(path.join(tmpDir, 'omega', 'journal.jsonl'));
    const taskId = 'querynight:run2:slow_02';
    const epochId = 'cycle-1-attempt-1';

    // Simulate process killed while `prover` was in `started` state and `fixer` already succeeded.
    await journal.save(
      createOmegaDurableTaskJournalRecord({
        taskId,
        epochId,
        stepId: 'fixer',
        idempotencyKey: omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId: 'fixer' }),
        stepKind: 'activity',
        status: 'succeeded',
        input: { query: 'slow_02' },
        result: { branchName: 'fixer/slow_02-1' },
      }),
    );

    await journal.save(
      createOmegaDurableTaskJournalRecord({
        taskId,
        epochId,
        stepId: 'prover',
        idempotencyKey: omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId: 'prover' }),
        stepKind: 'activity',
        status: 'started',
        input: { branchName: 'fixer/slow_02-1' },
      }),
    );

    const inspection = await inspectEpochRecovery({
      taskId,
      epochId,
      expectedStepIds: ['fixer', 'prover', 'draft_pr'],
      journal,
    });

    assert.equal(inspection.plan.decision, 'needs_review');
    assert.deepEqual(inspection.plan.unsafeStartedStepIds, ['prover']);
    assert.equal(inspection.replay.status, 'failed');

    let fixerCount = 0;
    let proverCount = 0;
    let prCount = 0;
    const recovered = await executeDurableQueryEpoch({
      taskId,
      epochId,
      journal,
      staleAfterMs: 0,
      steps: [
        {
          stepId: 'fixer',
          input: { query: 'slow_02' },
          run: async () => {
            fixerCount += 1;
            return { result: { branchName: 'fixer/slow_02-1' } };
          },
        },
        {
          stepId: 'prover',
          input: { branchName: 'fixer/slow_02-1' },
          safeToTakeOver: true,
          run: async () => {
            proverCount += 1;
            return { result: { pass: true } };
          },
        },
        {
          stepId: 'draft_pr',
          input: { query: 'slow_02' },
          run: async () => {
            prCount += 1;
            return { result: { prNumber: 55 } };
          },
        },
      ],
    });

    assert.equal(recovered.receipt.status, 'succeeded');
    assert.equal(fixerCount, 0);
    assert.equal(proverCount, 1);
    assert.equal(prCount, 1);

    // Also verify runOmegaStepOnce legacy API idempotency
    let sideEffectRuns = 0;
    const storePath = path.join(tmpDir, 'omega', 'journal.jsonl');
    const a = await runOmegaStepOnce({
      runId: 'legacy-1',
      cycleId: 'cycle-1',
      queryName: 'slow_03',
      step: 'pr#1',
      fn: async () => {
        sideEffectRuns += 1;
        return { prNumber: 10 };
      },
      storePath,
    });
    const b = await runOmegaStepOnce({
      runId: 'legacy-1',
      cycleId: 'cycle-1',
      queryName: 'slow_03',
      step: 'pr#1',
      fn: async () => {
        sideEffectRuns += 1;
        return { prNumber: 11 };
      },
      storePath,
    });

    assert.equal(sideEffectRuns, 1);
    assert.equal(a.replayed, false);
    assert.equal(b.replayed, true);
    assert.deepEqual(b.value, { prNumber: 10 });
  } finally {
    if (prevHome !== undefined) process.env.OMEGA_HOME = prevHome;
    if (prevJournal !== undefined) process.env.OMEGA_TOOL_JOURNAL_DIR = prevJournal;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
