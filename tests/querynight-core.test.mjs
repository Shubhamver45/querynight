import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FAILURE_CATEGORIES, assertDoctorDiagnosis, assertWatcherOutput, isModelOrToolingFailure } from '../src/contracts.js';
import { measureQuery } from '../src/agents/watcher.js';
import { extractExplainBottlenecks } from '../src/agents/doctor.js';
import { compareResultSets, evaluateProverOutcome, hasExplicitOrderBy, isReadOnlyQuerySql } from '../src/agents/prover.js';
import { findExistingPrForQuery } from '../src/agents/pr.js';
import { invokeTirionWorker, readTirionAuditRecords, redactSecrets } from '../src/tirion-worker.js';
import { fetchLatestAnalysis, fetchQualityGateStatus, formatSonarFeedbackForTirion, sortIssuesByPriority } from '../src/sonar-client.js';
import { buildMorningReportModel } from '../src/report.js';
import { collectDashboardSnapshot, createDashboardRequestListener, renderDashboardHtml } from '../src/dashboard.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 1. Watcher identifies a slow query vs healthy fast query
test('1. Watcher measures median timings and identifies slow queries without mutating DB', async () => {
  const mockConn = {
    async query(sql) {
      const delayMs = sql.includes('SLOW') ? 35 : 2;
      await new Promise((r) => setTimeout(r, delayMs));
      return [[{ id: 1 }, { id: 2 }]];
    },
  };

  const fastMetric = await measureQuery({
    conn: mockConn,
    name: 'fast_01_test',
    sql: 'SELECT /* FAST */ 1;',
    slowThresholdMs: 15,
    repeats: 3,
    warmupRuns: 1,
  });
  const slowMetric = await measureQuery({
    conn: mockConn,
    name: 'slow_01_test',
    sql: 'SELECT /* SLOW */ 1;',
    slowThresholdMs: 15,
    repeats: 3,
    warmupRuns: 1,
  });

  assert.equal(fastMetric.slow, false);
  assert.equal(fastMetric.row_count, 2);
  assert.equal(slowMetric.slow, true);
  assert.equal(slowMetric.optimization_candidate, true);

  const payload = assertWatcherOutput({
    runId: 'unit-1',
    timings: [fastMetric, slowMetric],
    slowQueries: [slowMetric],
  });
  assert.equal(payload.slowQueries.length, 1);
});

// 2. Doctor produces a valid diagnosis
test('2. Doctor extracts full table scans, correlated subqueries, leading wildcards, and non-sargable predicates', () => {
  const sampleExplain = {
    query_plan: {
      operation: 'Sort: total_revenue DESC',
      inputs: [
        {
          operation: 'Table scan on c',
          table_name: 'customers',
          estimated_rows: 5000,
          inputs: [
            {
              dependent: true,
              heading: 'Dependent subquery on orders',
            },
          ],
        },
      ],
    },
  };

  const sql = "SELECT c.id FROM customers c JOIN orders o ON o.customer_id = c.id WHERE YEAR(o.order_date) = 2026 AND c.full_name LIKE '%Ava%'";
  const analysis = extractExplainBottlenecks(sampleExplain, sql);
  const diagnosis = assertDoctorDiagnosis({
    query: 'slow_sample',
    bottlenecks: analysis.bottlenecks,
  });

  const kinds = new Set(diagnosis.bottlenecks.map((b) => b.kind));
  assert.ok(kinds.has('full_table_scan'));
  assert.ok(kinds.has('correlated_subquery'));
  assert.ok(kinds.has('leading_wildcard_like'));
  assert.ok(kinds.has('non_sargable_predicate'));
  assert.ok(kinds.has('filesort'));
});

// 3. Fixer / Tirion worker invokes tirion with prompt and writes transparent audit trail
test('3. Tirion worker executes prompt, redacts secrets, and appends structured audit log', async () => {
  const dir = tmpDir('qn-tirion-ok-');
  const auditPath = path.join(dir, 'tirion-audit.jsonl');
  try {
    let seenPrompt = '';
    const res = await invokeTirionWorker({
      prompt: 'Rewrite slow_01 safely with secret token=ghp_supersecretvalue123456',
      cwd: dir,
      runId: 'r-1',
      cycleId: 'cycle-1',
      queryName: 'slow_01',
      attempt: 1,
      branchName: 'fixer/slow_01-test',
      auditLogPath: auditPath,
      execRunner: async ({ prompt }) => {
        seenPrompt = prompt;
        return {
          exitCode: 0,
          timedOut: false,
          durationMs: 120,
          stdout: 'cost: $0.0042\ntoken=ghp_supersecretvalue123456\ndone',
          stderr: '',
        };
      },
      verifyDiff: async () => ({
        changedFiles: ['src/queries/slow_01.sql', 'migrations/01_idx.sql'],
        noDiff: false,
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.replayed, false);
    assert.equal(res.costUsd, 0.0042);
    assert.ok(seenPrompt.includes('Rewrite slow_01'));

    const records = readTirionAuditRecords(auditPath);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'succeeded');
    assert.ok(!records[0].stdoutPreview.includes('ghp_supersecretvalue123456'));
    assert.ok(redactSecrets('api_key=my_secret_123').includes('[REDACTED]'));

    // Second invocation with identical idempotency key replays without calling execRunner
    let reCalled = false;
    const replay = await invokeTirionWorker({
      prompt: 'Rewrite slow_01',
      cwd: dir,
      runId: 'r-1',
      cycleId: 'cycle-1',
      queryName: 'slow_01',
      attempt: 1,
      auditLogPath: auditPath,
      execRunner: async () => {
        reCalled = true;
        return { exitCode: 0, timedOut: false, durationMs: 1, stdout: '', stderr: '' };
      },
    });
    assert.equal(replay.replayed, true);
    assert.equal(reCalled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 4. Tirion timeout is handled cleanly with bounded retries
test('4. Tirion worker classifies timeout and bounds retries cleanly', async () => {
  const dir = tmpDir('qn-tirion-timeout-');
  const auditPath = path.join(dir, 'tirion-audit.jsonl');
  try {
    let calls = 0;
    const res = await invokeTirionWorker({
      prompt: 'Rewrite slow_02',
      cwd: dir,
      runId: 'r-t',
      cycleId: 'cycle-1',
      queryName: 'slow_02',
      attempt: 1,
      maxRetries: 1,
      baseBackoffMs: 5,
      auditLogPath: auditPath,
      execRunner: async () => {
        calls += 1;
        return { exitCode: 124, timedOut: true, durationMs: 50, stdout: '', stderr: 'Process timed out' };
      },
    });

    assert.equal(calls, 2); // initial + 1 retry
    assert.equal(res.ok, false);
    assert.equal(res.errorCategory, FAILURE_CATEGORIES.TOOL_TIMEOUT);
    assert.equal(isModelOrToolingFailure(res.errorCategory), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 5. Model provider / 429 / 503 failure is handled distinctly from optimization rejections
test('5. Tirion worker distinguishes 429/503 provider failures from SQL optimization rejections', async () => {
  const dir = tmpDir('qn-tirion-429-');
  const auditPath = path.join(dir, 'tirion-audit.jsonl');
  try {
    let calls = 0;
    const res = await invokeTirionWorker({
      prompt: 'Rewrite slow_02',
      cwd: dir,
      runId: 'r-429',
      cycleId: 'cycle-1',
      queryName: 'slow_02',
      attempt: 1,
      maxRetries: 1,
      baseBackoffMs: 5,
      auditLogPath: auditPath,
      execRunner: async () => {
        calls += 1;
        return {
          exitCode: 1,
          timedOut: false,
          durationMs: 10,
          stdout: '',
          stderr: 'HTTP 429 RESOURCE_EXHAUSTED: rate limit exceeded',
        };
      },
    });

    assert.equal(calls, 2);
    assert.equal(res.ok, false);
    assert.equal(res.errorCategory, FAILURE_CATEGORIES.MODEL_RATE_LIMIT);
    assert.equal(isModelOrToolingFailure(FAILURE_CATEGORIES.MODEL_RATE_LIMIT), true);
    assert.equal(isModelOrToolingFailure(FAILURE_CATEGORIES.OPTIMIZATION_REJECTED), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 6. Prover rejects incorrect results (NULL vs '', wrong ORDER BY, duplicate rows, unsafe SQL)
test('6. Prover enforces NULL safety, duplicates, ORDER BY, and read-only SQL', () => {
  // NULL vs '' must NEVER match
  const nullCheck = compareResultSets(
    [{ id: 1, note: null }],
    [{ id: 1, note: '' }],
    { ordered: false },
  );
  assert.equal(nullCheck.match, false);

  // Duplicate multiplicity mismatch rejected even when distinct set matches
  const dupCheck = compareResultSets(
    [{ id: 1, v: 'a' }, { id: 1, v: 'a' }],
    [{ id: 1, v: 'a' }, { id: 2, v: 'b' }],
    { ordered: false },
  );
  assert.equal(dupCheck.match, false);

  // Wrong ordering rejected when ORDER BY exists
  const orderCheck = compareResultSets(
    [{ id: 2 }, { id: 1 }],
    [{ id: 1 }, { id: 2 }],
    { ordered: true },
  );
  assert.equal(orderCheck.match, false);

  assert.equal(hasExplicitOrderBy('SELECT id FROM orders ORDER BY id DESC'), true);
  assert.equal(hasExplicitOrderBy('SELECT COUNT(*) FROM orders'), false);
  assert.equal(isReadOnlyQuerySql('SELECT * FROM orders'), true);
  assert.equal(isReadOnlyQuerySql('DELETE FROM orders WHERE id = 1'), false);

  // Even 10x faster fails when rows differ
  const rejected = evaluateProverOutcome({
    origMedianMs: 1000,
    fixedMedianMs: 100,
    comparison: orderCheck,
    minSpeedup: 2,
  });
  assert.equal(rejected.pass, false);
  assert.equal(rejected.errorCategory, FAILURE_CATEGORIES.OPTIMIZATION_REJECTED);
});

// 7. Prover rejects improvements below 2x
test('7. Prover rejects valid row equivalence when speedup is below 2x', () => {
  const same = compareResultSets([{ id: 1, total: 50 }], [{ id: 1, total: 50 }], { ordered: true });
  assert.equal(same.match, true);

  const outcome = evaluateProverOutcome({
    origMedianMs: 300,
    fixedMedianMs: 200, // 1.50x
    comparison: same,
    minSpeedup: 2,
  });
  assert.equal(outcome.pass, false);
  assert.equal(outcome.speedup, 1.5);
});

// 8. Prover accepts valid improvements >= 2x with identical results
test('8. Prover accepts >= 2x speedup when rows, duplicates, NULLs, and ordering match', () => {
  const rows = [
    { id: 10, label: null },
    { id: 11, label: 'ok' },
    { id: 11, label: 'ok' },
  ];
  const cmp = compareResultSets(rows, rows, { ordered: true });
  assert.equal(cmp.match, true);

  const outcome = evaluateProverOutcome({
    origMedianMs: 760,
    fixedMedianMs: 300,
    comparison: cmp,
    minSpeedup: 2,
  });
  assert.equal(outcome.pass, true);
  assert.equal(outcome.speedup, 2.53);
});

// 9. Duplicate PR prevention
test('9. Duplicate PR prevention detects matching branch or query prefix', () => {
  const prs = [
    { number: 2, state: 'OPEN', headRefName: 'fixer/slow_03_leading_wildcard_product_match-2026-12-20t20-10-39-699z' },
  ];
  const foundByPrefix = findExistingPrForQuery({
    prs,
    fixerBranch: 'fixer/slow_03_leading_wildcard_product_match-2026-12-23t18-00-00-000z',
    queryName: 'slow_03_leading_wildcard_product_match',
  });
  assert.equal(foundByPrefix?.number, 2);

  const notFound = findExistingPrForQuery({
    prs,
    fixerBranch: 'fixer/slow_01_correlated_customer_latest_completed_order-2026-12-23',
    queryName: 'slow_01_correlated_customer_latest_completed_order',
  });
  assert.equal(notFound, null);
});

// 10. SonarQube failure formats prioritized actionable issues and blocks passing gate
test('10. SonarQube client retrieves SHA, rejects ERROR gate, and prioritizes Security over Code Smells', async () => {
  const mockFetch = async (url) => {
    if (url.includes('project_status')) {
      return new Response(
        JSON.stringify({
          projectStatus: {
            status: 'ERROR',
            conditions: [{ metricKey: 'new_security_rating', status: 'ERROR', comparator: 'GT', errorThreshold: '1', actualValue: '3' }],
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes('project_analyses')) {
      return new Response(
        JSON.stringify({
          paging: { total: 1 },
          analyses: [{ key: 'A1', revision: 'deadbeef1234', date: '2026-12-23T10:00:00+0000' }],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };

  const gate = await fetchQualityGateStatus({ projectKey: 'demo', fetchImpl: mockFetch });
  const analysis = await fetchLatestAnalysis({ projectKey: 'demo', fetchImpl: mockFetch });
  assert.equal(gate.passed, false);
  assert.equal(gate.status, 'ERROR');
  assert.equal(analysis.revision, 'deadbeef1234');

  const prioritized = sortIssuesByPriority([
    { type: 'CODE_SMELL', severity: 'MINOR', component: 'demo:src/a.js', line: 10, rule: 'S1', message: 'smell' },
    { type: 'VULNERABILITY', severity: 'CRITICAL', component: 'demo:src/b.js', line: 42, rule: 'S4036', message: 'PATH injection' },
  ]);
  assert.equal(prioritized[0].type, 'VULNERABILITY');

  const promptFeedback = formatSonarFeedbackForTirion({ gateResult: gate, issues: prioritized });
  assert.ok(promptFeedback.includes('Quality Gate ERROR'));
  assert.ok(promptFeedback.includes('VULNERABILITY/CRITICAL'));
});

// 14 & 15. Morning report fixes Fixed: 0 bug, handles missing data cleanly, and tracks regression checks
test('14 & 15. Morning report computes accurate Fixed/Rejected counts from real run-2 log and detects regressions', async () => {
  const realLogPath = path.resolve(import.meta.dirname, '..', 'runs', 'run-2-night-shift.log');
  const rawLog = fs.readFileSync(realLogPath, 'utf8');

  const model = buildMorningReportModel({
    logText: rawLog,
    tirionRecords: undefined, // should parse 26 invocations from log without inventing missing files
    stateData: null,
    proofsByQuery: {},
    prs: [],
  });

  // Never regresses to the old Fixed: 0 bug!
  assert.equal(model.queries.optimizedCount, 1);
  assert.equal(model.queries.optimized[0].query, 'slow_03_leading_wildcard_product_match');
  assert.equal(model.queries.rejectedCount, 2);
  assert.equal(model.cycles.total, 42);
  assert.equal(model.regressionChecks.length, 42);
  assert.equal(model.tirion.executions, 26);

  // Missing telemetry stays null, never fabricated as 0
  const emptyModel = buildMorningReportModel({
    logText: '',
    tirionRecords: null,
    stateData: null,
    proofsByQuery: {},
    sonarEvidence: null,
    prs: [],
  });
  assert.equal(emptyModel.cycles.total, null);
  assert.equal(emptyModel.tirion.executions, null);
  assert.equal(emptyModel.tirion.modelFailures, null);

  // Regression log line triggers repair detection in model
  const regModel = buildMorningReportModel({
    logText: '2026-12-23T01:00:00.000Z REGRESSION CHECK slow_03 speedup=1.42x degraded\n',
    tirionRecords: null,
    stateData: null,
    proofsByQuery: {},
  });
  assert.equal(regModel.regressionChecks[0].status, 'degraded');
  assert.ok(regModel.outstandingRisks.some((r) => r.includes('regression')));
});

// Bonus: Live Dashboard reflects actual runtime store data
test('Runtime dashboard renders live snapshot and JSON API from persisted runs without hardcoded sample data', async () => {
  const dir = tmpDir('qn-dash-');
  const runsDir = path.join(dir, 'runs');
  const artifactsDir = path.join(dir, 'artifacts');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });

  fs.writeFileSync(
    path.join(runsDir, 'night-test.log'),
    [
      '2026-12-23T00:00:00.000Z START runId=test-dash once=true',
      '2026-12-23T00:00:01.000Z CYCLE cycle-1 begin',
      '2026-12-23T00:00:02.000Z QUERY slow_03 time_ms=800 row_count=200',
      '2026-12-23T00:00:03.000Z STEP prover start query=slow_03',
      '2026-12-23T00:00:04.000Z STEP prover done pass=true speedup=2.50x',
      '2026-12-23T00:00:05.000Z CYCLE cycle-1 end summary=done',
    ].join('\n'),
  );

  try {
    const snap = await collectDashboardSnapshot({ runsDir, artifactsDir });
    assert.equal(snap.queriesOptimized, 1);
    assert.equal(snap.cyclesCompleted, 1);
    assert.equal(snap.speedupsAchieved[0].speedup, 2.5);

    const listener = createDashboardRequestListener({ runsDir, artifactsDir });
    let capturedStatus = null;
    let capturedBody = '';
    await listener(
      { url: '/api/status' },
      {
        writeHead(status) { capturedStatus = status; },
        end(body) { capturedBody = String(body); },
      },
    );
    assert.equal(capturedStatus, 200);
    const json = JSON.parse(capturedBody);
    assert.equal(json.queriesOptimized, 1);

    const html = renderDashboardHtml(snap);
    assert.ok(html.includes('QueryNight Live Runtime Dashboard'));
    assert.ok(html.includes('slow_03'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
