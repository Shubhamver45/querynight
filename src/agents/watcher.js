import dotenv from 'dotenv';
dotenv.config();

import mysql from 'mysql2/promise';
import { promises as fs } from 'fs';
import path from 'path';

const ORDER_BY_ANNOTATION = '/* Omega Watcher: runs queries and flags slow ones */';

function nowIso() {
  return new Date().toISOString();
}

function hrtimeMs(startNs, endNs) {
  return Number(endNs - startNs) / 1e6;
}

function stripSqlSemicolon(sql) {
  const trimmed = sql.trim();
  if (trimmed.endsWith(';')) return trimmed.slice(0, -1);
  return trimmed;
}

export function createWatcherAgent({ runId }) {
  return {
    name: 'watcher',
    duty: 'Run all report queries; flag those taking >150ms as slow.',
    main: async (ctx) => {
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
      const appendLog = async (line) => {
        await fs.appendFile(logPath, line + '\n', 'utf8');
      };

      const sqlDir = path.resolve('src/queries');
      const entries = await fs.readdir(sqlDir);
      const queryFiles = entries
        .filter((f) => f.toLowerCase().endsWith('.sql'))
        .sort((a, b) => a.localeCompare(b));

      const conn = await mysql.createConnection({
        host: DB_HOST,
        port: Number(DB_PORT),
        user: DB_USER,
        password: DB_PASSWORD,
        database: DB_NAME,
      });

      const timings = [];
      try {
        await appendLog(`${nowIso()} ${ORDER_BY_ANNOTATION}`);

        for (const file of queryFiles) {
          const name = file.replace(/\.sql$/i, '');
          const sqlRaw = await fs.readFile(path.join(sqlDir, file), 'utf8');
          const sql = stripSqlSemicolon(sqlRaw);

          await appendLog(`${nowIso()} running ${name}`);

          // Warm-up run (discard result) to reduce first-run variance.
          await conn.query(sql);

          // Run 3 times; record the median timing.
          const timeMsRuns = [];
          let rowCount;
          for (let runIdx = 0; runIdx < 3; runIdx++) {
            const start = process.hrtime.bigint();
            const [rows] = await conn.query(sql);
            const end = process.hrtime.bigint();

            const t = hrtimeMs(start, end);
            timeMsRuns.push(t);
            if (runIdx === 0) {
              rowCount = Array.isArray(rows) ? rows.length : 0;
            }
          }

          timeMsRuns.sort((a, b) => a - b);
          const medianTimeMs = timeMsRuns[1];
          const timeMs = medianTimeMs;

          const slow = name.startsWith('slow_') && timeMs > 150;

          timings.push({
            name,
            time_ms: Math.round(timeMs),
            row_count: rowCount,
            slow,
          });

          await appendLog(
            `${nowIso()} done ${name} time_ms=${Math.round(timeMs)} row_count=${rowCount} slow=${slow}`,
          );
        }
      } finally {
        await conn.end();
      }

      const slowQueries = timings
        .filter((t) => t.slow)
        .map((t) => ({ name: t.name, time_ms: t.time_ms, row_count: t.row_count }));

      const watcherJson = {
        runId,
        ts: nowIso(),
        slowQueries,
        timings,
      };

      await fs.writeFile(path.join(runsDir, 'watcher.json'), JSON.stringify(watcherJson, null, 2));

      // Return slow queries so the orchestrator can include them in its output too.
      return { slowQueries };
    },
  };
}
