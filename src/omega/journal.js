import path from 'path';
import fs from 'fs';

import {
  FileOmegaDurableTaskJournalStore,
  createOmegaDurableTaskJournalRecord,
} from '@future-agi/omega-core';

const OMEGA_JOURNAL_DIR = path.resolve('runs', 'omega-journal');
let singleton;

function isoNow() {
  return new Date().toISOString();
}

function logLine(logPath, line) {
  if (!logPath) return;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${isoNow()} ${line}\n`, 'utf8');
}

function makeIdempotencyKey({ runId, cycleId, queryName, step, attempt }) {
  const q = queryName ?? '';
  const a = attempt ?? 1;
  return `${runId}|${cycleId}|${q}|${step}|attempt:${a}`;
}

export function openOmegaJournalStore() {
  if (singleton) return singleton;
  fs.mkdirSync(OMEGA_JOURNAL_DIR, { recursive: true });
  const storePath = path.join(OMEGA_JOURNAL_DIR, 'omega-journal.jsonl');
  singleton = new FileOmegaDurableTaskJournalStore(storePath);
  return singleton;
}

/**
 * Run a side-effectful step once with a durable idempotency key.
 *
 * - If the journal already has a succeeded record for the key, calls `applyStoredResult(storedResult)` and skips `handler()`.
 * - Otherwise, runs `handler()`, persists its return value as the journal result, and returns it.
 */
export async function runOmegaStepOnce({
  journalStore,
  logPath,
  runId,
  cycleId,
  queryName,
  step,
  attempt,
  handler,
  applyStoredResult,
}) {
  const store = journalStore ?? openOmegaJournalStore();
  const idempotencyKey = makeIdempotencyKey({ runId, cycleId, queryName, step, attempt });

  const existing = await store.get(idempotencyKey);
  if (existing?.status === 'succeeded') {
    const storedResult = existing.result;
    logLine(logPath, `OMEGA journal hit runId=${runId} cycle=${cycleId} query=${queryName ?? ''} step=${step} attempt=${attempt ?? 1}`);
    if (applyStoredResult) await applyStoredResult(storedResult);
    return storedResult;
  }

  const result = await handler();

  // Save after successful completion.
  const recordInput = createOmegaDurableTaskJournalRecord({
    taskId: runId,
    epochId: cycleId,
    stepId: step,
    idempotencyKey,
    stepKind: 'activity',
    status: 'succeeded',
    result,
  });

  await store.save(recordInput);
  return result;
}
