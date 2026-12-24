import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';

import { TIRION, requireBinary } from './bin-paths.js';
import { FAILURE_CATEGORIES } from './contracts.js';

export const DEFAULT_TIRION_TIMEOUT_MS = Number(process.env.QN_TIRION_TIMEOUT_MS || 8 * 60 * 1000);
export const DEFAULT_AUDIT_LOG_PATH = path.resolve('runs', 'tirion-audit.jsonl');

export function redactSecrets(text) {
  return String(text ?? '')
    .replace(/\b(token|secret|password|api[_-]?key|authorization|bearer)[ \t]*[:=][ \t]*[^\s"']{1,512}/gi, '$1=[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{12,128}|sqp_[A-Za-z0-9]{12,128}|sk-[A-Za-z0-9]{12,128})\b/g, '[REDACTED_TOKEN]');
}

export function classifyTirionFailure({ exitCode, timedOut, stdout = '', stderr = '', noDiff = false }) {
  if (timedOut) {
    return FAILURE_CATEGORIES.TOOL_TIMEOUT;
  }

  const combined = `${stdout}\n${stderr}`;
  if (/(\b429\b|\b503\b|rate\s*limit|quota|RESOURCE_EXHAUSTED|too\s+many\s+requests)/i.test(combined)) {
    return FAILURE_CATEGORIES.MODEL_RATE_LIMIT;
  }

  if (/(\b502\b|\b504\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|model\s+not\s+found|provider|authentication|unauthorized|overloaded)/i.test(combined)) {
    return FAILURE_CATEGORIES.MODEL_PROVIDER_ERROR;
  }

  if (exitCode !== 0 && exitCode !== null) {
    return FAILURE_CATEGORIES.TOOL_EXECUTION_ERROR;
  }

  if (noDiff) {
    return FAILURE_CATEGORIES.NO_OPTIMIZATION_DIFF;
  }

  return null;
}

export function isRetryableTirionCategory(category) {
  return (
    category === FAILURE_CATEGORIES.MODEL_RATE_LIMIT ||
    category === FAILURE_CATEGORIES.MODEL_PROVIDER_ERROR ||
    category === FAILURE_CATEGORIES.TOOL_TIMEOUT
  );
}

export function parseTirionCostUsd(stdout = '') {
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const lower = rawLine.toLowerCase();
    const costIdx = lower.indexOf('cost');
    if (costIdx === -1) continue;
    const after = rawLine.slice(costIdx + 4).trim();
    const sepIdx = after.search(/[:=]/);
    if (sepIdx === -1 || sepIdx > 12) continue;
    const numStr = after.slice(sepIdx + 1).trim().replace(/^\$/, '').trim();
    const token = numStr.split(/\s+/)[0];
    if (!token) continue;
    const val = Number(token);
    if (Number.isFinite(val)) return val;
  }
  return null;
}

export function appendTirionAuditRecord(record, auditLogPath = DEFAULT_AUDIT_LOG_PATH) {
  const abs = path.resolve(auditLogPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.appendFileSync(abs, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

export function readTirionAuditRecords(auditLogPath = DEFAULT_AUDIT_LOG_PATH) {
  const abs = path.resolve(auditLogPath);
  if (!fs.existsSync(abs)) return [];
  const raw = fs.readFileSync(abs, 'utf8');
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // ignore malformed trailing line after hard crash
    }
  }
  return records;
}

/**
 * Spawns `tirion --prompt` asynchronously with bounded timeout, full stdout/stderr capture,
 * clean SIGTERM -> SIGKILL termination on timeout, and zero shell injection.
 */
export function spawnTirionOnce({
  tirionBin = TIRION,
  prompt,
  cwd,
  sessionDir,
  timeoutMs = DEFAULT_TIRION_TIMEOUT_MS,
  extraArgs = [],
  env = process.env,
} = {}) {
  const bin = requireBinary(tirionBin, 'tirion', 'QN_TIRION');
  const args = [
    '--access',
    'workspace',
    '--prompt',
    prompt,
    '--no-subagents',
    '--shell-sandbox',
    'off',
    ...(sessionDir ? ['--session-storage-dir', sessionDir] : []),
    '--no-memory-auto-save',
    ...extraArgs,
  ];

  return new Promise((resolve) => {
    const startedMs = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;

    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 3_000);
    }, timeoutMs);

    const finish = (exitCode, signal = null, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (killTimer) clearTimeout(killTimer);
      if (spawnError) {
        stderr = `${stderr}\n${spawnError.message}`.trim();
      }
      resolve({
        exitCode: exitCode ?? (timedOut ? 124 : 1),
        signal,
        timedOut,
        durationMs: Date.now() - startedMs,
        stdout,
        stderr,
      });
    };

    child.on('error', (err) => finish(1, null, err));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

/**
 * Reliable, bounded-retry Tirion worker with exponential backoff, idempotency check,
 * failure classification, and structured JSONL audit trail.
 */
export async function invokeTirionWorker({
  prompt,
  cwd,
  sessionDir,
  runId = 'ad-hoc',
  cycleId = 'cycle-1',
  queryName,
  attempt = 1,
  branchName = null,
  timeoutMs = DEFAULT_TIRION_TIMEOUT_MS,
  maxRetries = 2,
  baseBackoffMs = 5_000,
  maxBackoffMs = 60_000,
  auditLogPath = DEFAULT_AUDIT_LOG_PATH,
  execRunner = spawnTirionOnce,
  verifyDiff,
} = {}) {
  const idempotencyKey = `${runId}:${cycleId}:${queryName}:attempt:${attempt}`;

  // Avoid duplicate invocations if this exact idempotencyKey already succeeded in audit log.
  const prior = readTirionAuditRecords(auditLogPath).find(
    (r) => r.idempotencyKey === idempotencyKey && r.status === 'succeeded',
  );
  if (prior) {
    return {
      ok: true,
      replayed: true,
      requestId: prior.requestId,
      durationMs: prior.durationMs,
      exitCode: prior.exitCode,
      costUsd: prior.costUsd ?? null,
      status: 'succeeded',
      errorCategory: null,
      branchName: prior.branchName ?? branchName,
      changedFiles: prior.changedFiles ?? [],
    };
  }

  let retryCount = 0;
  while (true) {
    const requestId = `tirion-${crypto.randomUUID()}`;
    const startedAt = new Date().toISOString();

    const execResult = await execRunner({
      prompt,
      cwd,
      sessionDir,
      timeoutMs,
    });

    const redactedStdout = redactSecrets(execResult.stdout);
    const redactedStderr = redactSecrets(execResult.stderr);
    const costUsd = parseTirionCostUsd(execResult.stdout);

    let category = classifyTirionFailure({
      exitCode: execResult.exitCode,
      timedOut: execResult.timedOut,
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      noDiff: false,
    });

    let diffInfo = null;
    if (!category && typeof verifyDiff === 'function') {
      diffInfo = await verifyDiff();
      if (diffInfo?.noDiff) {
        category = FAILURE_CATEGORIES.NO_OPTIMIZATION_DIFF;
      }
    }

    const ok = category === null;
    const status = ok ? 'succeeded' : 'failed';

    const record = appendTirionAuditRecord(
      {
        requestId,
        idempotencyKey,
        timestamp: startedAt,
        endedAt: new Date().toISOString(),
        runId,
        cycleId,
        queryName,
        attempt,
        retryIndex: retryCount,
        status,
        exitCode: execResult.exitCode,
        timedOut: execResult.timedOut,
        durationMs: execResult.durationMs,
        errorCategory: category,
        costUsd,
        branchName,
        worktreePath: cwd,
        changedFiles: diffInfo?.changedFiles ?? [],
        stdoutPreview: redactedStdout.split(/\r?\n/).slice(-12).join('\n'),
        stderrPreview: redactedStderr.split(/\r?\n/).slice(-12).join('\n'),
      },
      auditLogPath,
    );

    if (ok) {
      return {
        ok: true,
        replayed: false,
        requestId,
        durationMs: execResult.durationMs,
        exitCode: execResult.exitCode,
        costUsd,
        status: 'succeeded',
        errorCategory: null,
        branchName,
        changedFiles: diffInfo?.changedFiles ?? [],
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        record,
      };
    }

    if (retryCount < maxRetries && isRetryableTirionCategory(category)) {
      const waitMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** retryCount);
      retryCount += 1;
      await sleep(waitMs);
      continue;
    }

    return {
      ok: false,
      replayed: false,
      requestId,
      durationMs: execResult.durationMs,
      exitCode: execResult.exitCode,
      timedOut: execResult.timedOut,
      costUsd,
      status: 'failed',
      errorCategory: category,
      error: redactedStderr || redactedStdout.split(/\r?\n/).slice(-5).join('\n') || `Tirion failed (${category})`,
      stdout: redactedStdout,
      stderr: redactedStderr,
      record,
    };
  }
}
