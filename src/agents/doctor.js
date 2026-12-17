import dotenv from 'dotenv';
dotenv.config();

import mysql from 'mysql2/promise';
import { promises as fs } from 'fs';
import path from 'path';

function nowIso() {
  return new Date().toISOString();
}

function stripSqlSemicolon(sql) {
  const trimmed = sql.trim();
  if (trimmed.endsWith(';')) return trimmed.slice(0, -1);
  return trimmed;
}

async function showIndexes(conn, tableNames) {
  const out = {};
  for (const t of tableNames) {
    // SHOW INDEX returns multiple rows with the same table.
    const [rows] = await conn.query(`SHOW INDEX FROM ${t}`);
    out[t] = rows;
  }
  return out;
}

export function createDoctorAgent({ runId }) {
  return {
    name: 'doctor',
    duty: 'For each slow query: run EXPLAIN FORMAT=JSON and collect table indexes.',
    main: async (ctx) => {
      const {
        DB_HOST = 'localhost',
        DB_PORT = '3306',
        DB_USER = 'root',
        DB_PASSWORD = '',
        DB_NAME = 'qn_sales',
      } = process.env;

      const runsDir = path.resolve('runs', runId);
      const artifactsDir = path.resolve('artifacts', runId);
      await fs.mkdir(runsDir, { recursive: true });
      await fs.mkdir(artifactsDir, { recursive: true });

      const logPath = path.join(runsDir, 'doctor.log');
      const appendLog = async (line) => {
        await fs.appendFile(logPath, line + '\n', 'utf8');
      };

      const watcherJsonPath = path.join(runsDir, 'watcher.json');
      const watcherJson = JSON.parse(await fs.readFile(watcherJsonPath, 'utf8'));
      const slowQueries = watcherJson.slowQueries ?? [];

      const sqlDir = path.resolve('src/queries');
      const tableNames = ['customers', 'products', 'orders', 'order_items', 'payments'];

      const conn = await mysql.createConnection({
        host: DB_HOST,
        port: Number(DB_PORT),
        user: DB_USER,
        password: DB_PASSWORD,
        database: DB_NAME,
      });

      try {
        await appendLog(`${nowIso()} slow_queries_count=${slowQueries.length}`);

        // Read indexes once, reused across all slow queries.
        const indexes = await showIndexes(conn, tableNames);
        await fs.writeFile(
          path.join(artifactsDir, 'table_indexes.json'),
          JSON.stringify(indexes, null, 2),
        );

        const diagnoses = [];

        for (const q of slowQueries) {
          const queryName = q.name;
          await appendLog(`${nowIso()} diagnosing ${queryName}`);

          const sqlPath = path.join(sqlDir, `${queryName}.sql`);
          const sqlRaw = await fs.readFile(sqlPath, 'utf8');
          const sql = stripSqlSemicolon(sqlRaw);

          const explainSql = `EXPLAIN FORMAT=JSON ${sql}`;
          const [rows] = await conn.query(explainSql);

          // MySQL returns a column named 'EXPLAIN'.
          const explainValue = rows?.[0]?.EXPLAIN;
          let explainJson = null;
          try {
            explainJson = typeof explainValue === 'string' ? JSON.parse(explainValue) : explainValue;
          } catch {
            explainJson = { raw: explainValue };
          }

          const diagnosis = {
            runId,
            ts: nowIso(),
            query_name: queryName,
            time_ms: q.time_ms,
            row_count: q.row_count,
            explain_format_json: explainJson,
          };

          diagnoses.push(diagnosis);
          await fs.writeFile(
            path.join(artifactsDir, `diagnosis_${queryName}.json`),
            JSON.stringify(diagnosis, null, 2),
          );
        }

        // Also write one combined summary file.
        await fs.writeFile(
          path.join(artifactsDir, 'diagnoses.json'),
          JSON.stringify(
            {
              runId,
              ts: nowIso(),
              slowQueries,
              diagnoses,
            },
            null,
            2,
          ),
        );

        return { diagnosed: diagnoses.length };
      } finally {
        await conn.end();
      }
    },
  };
}
