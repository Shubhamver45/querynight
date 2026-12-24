import dotenv from 'dotenv';
dotenv.config();

import mysql from 'mysql2/promise';
import { promises as fs } from 'fs';
import path from 'path';

import { assertWatcherOutput } from '../contracts.js';

const WATCHER_ANNOTATION = '/* Omega Watcher: read-only warm-up + median benchmark */';

function nowIso() {
  return new Date().toISOString();
}

export function stripSqlSemicolon(sql) {
  const trimmed = String(sql ?? '').trim();
  if (trimmed.endsWith(';')) return trimmed.slice(0, -1);
  return trimmed;
}

export function computeMedian(nums) {
  if (!Array.isArray(nums) || nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export async function enforceReadOnlyAndTimeout(conn, timeoutMs = 15_000) {
  try {
    await conn.query('SET SESSION TRANSACTION READ ONLY');
  } catch {
    // Non-MySQL / mocked connections may omit session variables
  }
  const safeTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.floor(Number(timeoutMs)) : 15_000;
  try {
    await conn.query('SET SESSION MAX_EXECUTION_TIME = ?', [safeTimeout]);
  } catch {
    // Ignore on MySQL variants/mocks without MAX_EXECUTION_TIME
  }
}

export async function runWithCancellationTimeout(conn, sql, timeoutMs, serverConfig = null) {
  const safeTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.floor(Number(timeoutMs)) : 15_000;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(async () => {
      try {
        if (conn.threadId && serverConfig) {
          const killer = await mysql.createConnection(serverConfig);
          try {
            await killer.query('KILL QUERY ?', [conn.threadId]);
          } finally {
            await killer.end();
          }
        }
      } catch {
        // best-effort cancellation
      }
      reject(new Error(`SQL query timed out after ${safeTimeout}ms`));
    }, safeTimeout);
  });

  try {
    return await Promise.race([conn.query(sql), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

export async function measureQuery({
  conn,
  name,
  sql,
  slowThresholdMs = Number(process.env.QN_SLOW_THRESHOLD_MS || 150),
  repeats = 3,
  warmupRuns = 1,
  timeoutMs = Number(process.env.QN_SQL_TIMEOUT_MS || 15_000),
  serverConfig = null,
}) {
  const cleanSql = stripSqlSemicolon(sql);
  for (let w = 0; w < warmupRuns; w++) {
    await runWithCancellationTimeout(conn, cleanSql, timeoutMs, serverConfig);
  }

  const samples = [];
  let rowCount = 0;
  for (let i = 0; i < repeats; i++) {
    const start = process.hrtime.bigint();
    const [rows] = await runWithCancellationTimeout(conn, cleanSql, timeoutMs, serverConfig);
    const end = process.hrtime.bigint();
    samples.push(Number(end - start) / 1e6);
    if (i === 0) {
      rowCount = Array.isArray(rows) ? rows.length : 0;
    }
  }

  const medianMs = computeMedian(samples);
  const roundedMedian = Math.round(medianMs);
  const isSlow = medianMs > slowThresholdMs;

  return {
    name,
    time_ms: roundedMedian,
    median_ms: Number(medianMs.toFixed(2)),
    min_ms: Number(Math.min(...samples).toFixed(2)),
    max_ms: Number(Math.max(...samples).toFixed(2)),
    runs_ms: samples.map((s) => Number(s.toFixed(2))),
    row_count: rowCount,
    slow: isSlow,
    optimization_candidate: isSlow && !name.startsWith('fast_'),
  };
}

export function createWatcherAgent({
  runId,
  slowThresholdMs = Number(process.env.QN_SLOW_THRESHOLD_MS || 150),
  timeoutMs = Number(process.env.QN_SQL_TIMEOUT_MS || 15_000),
  queriesDir = path.resolve('src/queries'),
} = {}) {
  return {
    name: 'watcher',
    duty: 'Measure all report queries in read-only mode (warm-up + median of 3) and flag slow queries.',
    main: async () => {
      const {
        DB_HOST = 'localhost',
        DB_PORT = '3306',
        DB_USER = 'root',
        DB_PASSWORD = '',
        DB_NAME = 'qn_sales',
      } = process.env;

      const runsDir = path.resolve('runs', runId);
      await fs.mkdir(runsDir, { recursive: true });
      const logPath = path.join(runsDir, 'watcher.log');

      const entries = await fs.readdir(queriesDir);
      const queryFiles = entries
        .filter((f) => f.toLowerCase().endsWith('.sql'))
        .sort((a, b) => a.localeCompare(b));

      const dbConfig = {
        host: DB_HOST,
        port: Number(DB_PORT),
        user: DB_USER,
        password: DB_PASSWORD,
        database: DB_NAME,
      };
      const conn = await mysql.createConnection(dbConfig);
      await enforceReadOnlyAndTimeout(conn, timeoutMs);

      const timings = [];
      try {
        await fs.appendFile(logPath, `${nowIso()} ${WATCHER_ANNOTATION}\n`, 'utf8');

        for (const file of queryFiles) {
          const name = file.replace(/\.sql$/i, '');
          const sqlRaw = await fs.readFile(path.join(queriesDir, file), 'utf8');
          await fs.appendFile(logPath, `${nowIso()} running ${name}\n`, 'utf8');

          const metric = await measureQuery({
            conn,
            name,
            sql: sqlRaw,
            slowThresholdMs,
            timeoutMs,
            serverConfig: dbConfig,
          });
          timings.push(metric);

          await fs.appendFile(
            logPath,
            `${nowIso()} done ${name} time_ms=${metric.time_ms} row_count=${metric.row_count} slow=${metric.slow}\n`,
            'utf8',
          );
        }
      } finally {
        await conn.end();
      }

      const slowQueries = timings
        .filter((t) => t.slow && (t.optimization_candidate || t.name.startsWith('slow_')))
        .map((t) => ({
          name: t.name,
          time_ms: t.time_ms,
          median_ms: t.median_ms,
          row_count: t.row_count,
        }));

      const watcherJson = assertWatcherOutput({
        runId,
        ts: nowIso(),
        database: DB_NAME,
        slowThresholdMs,
        readOnlySession: true,
        slowQueries,
        timings,
      });

      await fs.writeFile(path.join(runsDir, 'watcher.json'), JSON.stringify(watcherJson, null, 2));
      return watcherJson;
    },
  };
}
