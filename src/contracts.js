/**
 * Explicit typed contracts and lightweight runtime validators for QueryNight agent handoffs.
 * Avoids implicit string/file assumptions between Watcher, Doctor, Fixer, Prover, SonarReviewer, and PrAgent.
 */

export const FAILURE_CATEGORIES = Object.freeze({
  MODEL_RATE_LIMIT: 'model_rate_limit',
  MODEL_PROVIDER_ERROR: 'model_provider_error',
  TOOL_TIMEOUT: 'tool_timeout',
  TOOL_EXECUTION_ERROR: 'tool_execution_error',
  NO_OPTIMIZATION_DIFF: 'no_optimization_diff',
  OPTIMIZATION_REJECTED: 'optimization_rejected',
  SONAR_GATE_FAILED: 'sonar_gate_failed',
  EXTERNAL_AUTH_UNAVAILABLE: 'external_auth_unavailable',
});

export function isModelOrToolingFailure(category) {
  return (
    category === FAILURE_CATEGORIES.MODEL_RATE_LIMIT ||
    category === FAILURE_CATEGORIES.MODEL_PROVIDER_ERROR ||
    category === FAILURE_CATEGORIES.TOOL_TIMEOUT ||
    category === FAILURE_CATEGORIES.TOOL_EXECUTION_ERROR ||
    category === FAILURE_CATEGORIES.NO_OPTIMIZATION_DIFF
  );
}

export function assertWatcherOutput(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new TypeError('Watcher contract violation: payload must be an object');
  }
  if (typeof payload.runId !== 'string' || !payload.runId) {
    throw new TypeError('Watcher contract violation: runId is required');
  }
  if (!Array.isArray(payload.timings)) {
    throw new TypeError('Watcher contract violation: timings array is required');
  }
  if (!Array.isArray(payload.slowQueries)) {
    throw new TypeError('Watcher contract violation: slowQueries array is required');
  }
  return payload;
}

export function assertDoctorDiagnosis(diagnosis) {
  if (!diagnosis || typeof diagnosis !== 'object') {
    throw new TypeError('Doctor contract violation: diagnosis must be an object');
  }
  if (typeof diagnosis.query !== 'string' || !diagnosis.query) {
    throw new TypeError('Doctor contract violation: query name is required');
  }
  if (!Array.isArray(diagnosis.bottlenecks)) {
    throw new TypeError('Doctor contract violation: bottlenecks array is required');
  }
  return diagnosis;
}

export function assertFixerResult(result) {
  if (!result || typeof result !== 'object') {
    throw new TypeError('Fixer contract violation: result must be an object');
  }
  if (result.status === 'failed') {
    if (typeof result.errorCategory !== 'string') {
      throw new TypeError('Fixer contract violation: failed result requires errorCategory');
    }
    return result;
  }
  if (typeof result.branchName !== 'string' || !result.branchName) {
    throw new TypeError('Fixer contract violation: branchName is required on success');
  }
  if (typeof result.queryName !== 'string' || !result.queryName) {
    throw new TypeError('Fixer contract violation: queryName is required on success');
  }
  return result;
}

export function assertProverResult(result) {
  if (!result || typeof result !== 'object') {
    throw new TypeError('Prover contract violation: result must be an object');
  }
  if (typeof result.pass !== 'boolean') {
    throw new TypeError('Prover contract violation: boolean pass flag is required');
  }
  if (typeof result.rowsMatch !== 'boolean') {
    throw new TypeError('Prover contract violation: boolean rowsMatch flag is required');
  }
  return result;
}

export function assertSonarResult(result) {
  if (!result || typeof result !== 'object') {
    throw new TypeError('Sonar contract violation: result must be an object');
  }
  if (typeof result.status !== 'string') {
    throw new TypeError('Sonar contract violation: status string is required');
  }
  return result;
}

export function buildStepRecord({
  stepId,
  agent,
  input,
  output,
  status,
  startedAt,
  endedAt,
  attempt = 1,
  errorCategory = null,
  error = null,
}) {
  return {
    stepId,
    agent,
    attempt,
    status,
    startedAt,
    endedAt: endedAt ?? new Date().toISOString(),
    input: input ?? null,
    output: output ?? null,
    errorCategory,
    error,
  };
}
