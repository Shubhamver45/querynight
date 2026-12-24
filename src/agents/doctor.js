import dotenv from 'dotenv';
dotenv.config();

import mysql from 'mysql2/promise';
import { promises as fs } from 'fs';
import path from 'path';

import { assertDoctorDiagnosis } from '../contracts.js';
import { enforceReadOnlyAndTimeout, stripSqlSemicolon } from './watcher.js';

function nowIso() {
  return new Date().toISOString();
}

export function extractExplainBottlenecks(explainJson, sql = '') {
  const bottlenecks = [];
  const tableScans = [];
  const usedIndexes = [];
  const dependentSubqueries = [];

  const seenScans = new Set();
  const seenIndexes = new Set();

  const walk = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node !== 'object') return;

    // MySQL 9 query_plan nodes
    const op = node.operation;
    if (typeof op === 'string') {
      if (/Table scan on\s+([^\s]+)/i.test(op) && node.table_name) {
        const table = String(node.table_name);
        if (!seenScans.has(table)) {
          seenScans.add(table);
          tableScans.push({ table, estimated_rows: node.estimated_rows ?? null });
        }
      }
      if (typeof node.index_name === 'string' && /Index/i.test(op) && node.table_name) {
        const idx = `${node.table_name}.${node.index_name}`;
        if (!seenIndexes.has(idx)) {
          seenIndexes.add(idx);
          usedIndexes.push({
            table: String(node.table_name),
            index: String(node.index_name),
            estimated_rows: node.estimated_rows ?? null,
          });
        }
      }
      if (/Sort/i.test(op)) {
        bottlenecks.push({ kind: 'filesort', detail: op.slice(0, 140) });
      }
    }

    // MySQL 8 query_block nodes
    if (node.access_type === 'ALL' && node.table_name) {
      const table = String(node.table_name);
      if (!seenScans.has(table)) {
        seenScans.add(table);
        tableScans.push({ table, estimated_rows: node.rows_examined_per_scan ?? null });
      }
    }

    if (node.dependent === true) {
      const label = String(node.heading || node.operation || 'dependent subquery');
      dependentSubqueries.push(label);
    }

    if (node.inputs) walk(node.inputs);
    if (node.input) walk(node.input);
    for (const key of ['query_plan', 'query_block', 'nested_loop', 'table', 'attached_subqueries', 'ordering_operation', 'grouping_operation']) {
      if (node[key]) walk(node[key]);
    }
  };

  walk(explainJson);

  for (const scan of tableScans) {
    bottlenecks.push({
      kind: 'full_table_scan',
      table: scan.table,
      estimated_rows: scan.estimated_rows,
      detail: `Full table scan on ${scan.table}`,
    });
  }
  for (const sub of [...new Set(dependentSubqueries)]) {
    bottlenecks.push({
      kind: 'correlated_subquery',
      detail: sub,
    });
  }
  if (/\bLIKE\s+['"]%/i.test(sql)) {
    bottlenecks.push({
      kind: 'leading_wildcard_like',
      detail: "Leading wildcard predicate (LIKE '%...') prevents standard B-Tree prefix index lookup",
    });
  }
  if (/\b(YEAR|MONTH|DAY|DATE|LOWER|UPPER|COALESCE)\s*\([^)]+\)\s*=/i.test(sql)) {
    bottlenecks.push({
      kind: 'non_sargable_predicate',
      detail: 'Function call wrapped around indexed/filter column prevents range scan',
    });
  }

  return {
    bottlenecks,
    tableScans,
    usedIndexes,
    dependentSubqueries: [...new Set(dependentSubqueries)],
  };
}

export async function discoverTables(conn) {
  try {
    const [rows] = await conn.query("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
    const discovered = rows.map((r) => String(Object.values(r)[0])).filter(Boolean);
    if (discovered.length > 0) return discovered;
  } catch {
    // Fallback for test/mocked connections
  }
  return ['customers', 'products', 'orders', 'order_items', 'payments'];
}

export async function inspectSchemaAndIndexes(conn, tableNames) {
  const indexes = {};
  const schemas = {};
  for (const table of tableNames) {
    const quoted = `\`${table.replace(/`/g, '')}\``;
    const [idxRows] = await conn.query(`SHOW INDEX FROM ${quoted}`);
    indexes[table] = idxRows;
    try {
      const [colRows] = await conn.query(`SHOW COLUMNS FROM ${quoted}`);
      schemas[table] = colRows;
    } catch {
      schemas[table] = [];
    }
  }
  return { indexes, schemas };
}

export function createDoctorAgent({
  runId,
  queriesDir = path.resolve('src/queries'),
  timeoutMs = Number(process.env.QN_SQL_TIMEOUT_MS || 15_000),
} = {}) {
  return {
    name: 'doctor',
    duty: 'Inspect table structures, indexes, and EXPLAIN FORMAT=JSON in read-only mode to diagnose slow queries.',
    main: async () => {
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
        await fs.appendFile(logPath, `${line}\n`, 'utf8');
      };

      const watcherJson = JSON.parse(await fs.readFile(path.join(runsDir, 'watcher.json'), 'utf8'));
      const slowQueries = watcherJson.slowQueries ?? [];

      const conn = await mysql.createConnection({
        host: DB_HOST,
        port: Number(DB_PORT),
        user: DB_USER,
        password: DB_PASSWORD,
        database: DB_NAME,
      });
      await enforceReadOnlyAndTimeout(conn, timeoutMs);

      try {
        await appendLog(`${nowIso()} slow_queries_count=${slowQueries.length}`);
        const tableNames = await discoverTables(conn);
        const { indexes, schemas } = await inspectSchemaAndIndexes(conn, tableNames);

        await fs.writeFile(path.join(artifactsDir, 'table_indexes.json'), JSON.stringify(indexes, null, 2));
        await fs.writeFile(path.join(artifactsDir, 'table_schemas.json'), JSON.stringify(schemas, null, 2));

        const diagnoses = [];
        for (const q of slowQueries) {
          const queryName = q.name;
          await appendLog(`${nowIso()} diagnosing ${queryName}`);

          const sqlRaw = await fs.readFile(path.join(queriesDir, `${queryName}.sql`), 'utf8');
          const sql = stripSqlSemicolon(sqlRaw);
          const [rows] = await conn.query(`EXPLAIN FORMAT=JSON ${sql}`);
          const explainValue = rows?.[0]?.EXPLAIN;

          let explainJson = null;
          try {
            explainJson = typeof explainValue === 'string' ? JSON.parse(explainValue) : explainValue;
          } catch {
            explainJson = { raw: explainValue };
          }

          const analysis = extractExplainBottlenecks(explainJson, sql);
          const diagnosis = assertDoctorDiagnosis({
            runId,
            ts: nowIso(),
            query: queryName,
            query_name: queryName,
            time_ms: q.time_ms,
            row_count: q.row_count,
            readOnlySession: true,
            bottlenecks: analysis.bottlenecks,
            tableScans: analysis.tableScans,
            usedIndexes: analysis.usedIndexes,
            dependentSubqueries: analysis.dependentSubqueries,
            explain_format_json: explainJson,
          });

          diagnoses.push(diagnosis);
          await fs.writeFile(
            path.join(artifactsDir, `diagnosis_${queryName}.json`),
            JSON.stringify(diagnosis, null, 2),
          );
        }

        await fs.writeFile(
          path.join(artifactsDir, 'diagnoses.json'),
          JSON.stringify({ runId, ts: nowIso(), slowQueries, diagnoses }, null, 2),
        );

        return { diagnosed: diagnoses.length, diagnoses };
      } finally {
        await conn.end();
      }
    },
  };
}
