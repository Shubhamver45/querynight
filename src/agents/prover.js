import { execFileSync } from 'child_process';
import fs from 'fs';
import mysql from 'mysql2/promise';
import path from 'path';

import { GIT } from '../bin-paths.js';
import { FAILURE_CATEGORIES, assertProverResult } from '../contracts.js';
import {
  computeMedian,
  enforceReadOnlyAndTimeout,
  runWithCancellationTimeout,
  stripSqlSemicolon,
} from './watcher.js';

function safeFileName(s) {
  return String(s).replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function hasDbPrefix(sql, prefix = process.env.DB_NAME || 'qn_sales') {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^A-Za-z0-9_])${escaped}\\.`, 'i');
  return re.test(sql);
}

function stripSqlComments(sql) {
  const input = String(sql ?? '');
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input[i] === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      i = end === -1 ? input.length : end + 2;
      out += ' ';
      continue;
    }
    if (input[i] === '-' && input[i + 1] === '-') {
      const end = input.indexOf('\n', i + 2);
      i = end === -1 ? input.length : end + 1;
      out += ' ';
      continue;
    }
    out += input[i];
    i += 1;
  }
  return out;
}

export function isReadOnlyQuerySql(sql) {
  const stripped = stripSqlComments(sql).trim();
  return /^(SELECT|WITH)\b/i.test(stripped) && !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE)\b/i.test(stripped);
}

export function hasExplicitOrderBy(sql) {
  return /\bORDER[ \t]+BY\b/i.test(stripSqlComments(sql));
}

export function normalizeCellValue(val) {
  if (val === null) return 'NULL';
  if (val === undefined) return 'UNDEF';
  if (val instanceof Date) return `DATE:${val.toISOString()}`;
  if (typeof val === 'number') return `NUM:${Number.isNaN(val) ? 'NaN' : val}`;
  if (typeof val === 'bigint') return `INT:${val.toString()}`;
  if (Buffer.isBuffer(val)) return `BIN:${val.toString('hex')}`;
  if (typeof val === 'object') return `OBJ:${JSON.stringify(val)}`;
  return `STR:${String(val)}`;
}

/**
 * Compares two SQL result sets with strict NULL safety, column order check,
 * duplicate-row preservation, and explicit ORDER BY order preservation.
 */
export function compareResultSets(origRows, fixedRows, { ordered = false } = {}) {
  if (!Array.isArray(origRows) || !Array.isArray(fixedRows)) {
    return { match: false, reason: 'Result set must be an array' };
  }
  if (origRows.length !== fixedRows.length) {
    return {
      match: false,
      reason: `Row count mismatch: expected ${origRows.length}, got ${fixedRows.length}`,
    };
  }
  if (origRows.length === 0) {
    return { match: true, reason: null };
  }

  const origCols = Object.keys(origRows[0]);
  const fixedCols = Object.keys(fixedRows[0]);
  if (JSON.stringify(origCols) !== JSON.stringify(fixedCols)) {
    return {
      match: false,
      reason: `Column mismatch: expected [${origCols.join(',')}], got [${fixedCols.join(',')}]`,
    };
  }

  const encodeRow = (row) => JSON.stringify(origCols.map((c) => normalizeCellValue(row[c])));
  const origEncoded = origRows.map(encodeRow);
  const fixedEncoded = fixedRows.map(encodeRow);

  if (ordered) {
    for (let i = 0; i < origEncoded.length; i++) {
      if (origEncoded[i] !== fixedEncoded[i]) {
        return {
          match: false,
          reason: `Ordered row mismatch at index ${i}: expected ${origEncoded[i]}, got ${fixedEncoded[i]}`,
        };
      }
    }
    return { match: true, reason: null };
  }

  const origSorted = [...origEncoded].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const fixedSorted = [...fixedEncoded].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (let i = 0; i < origSorted.length; i++) {
    if (origSorted[i] !== fixedSorted[i]) {
      return {
        match: false,
        reason: `Unordered multiset row mismatch at sorted index ${i}`,
      };
    }
  }
  return { match: true, reason: null };
}

export function evaluateProverOutcome({ origMedianMs, fixedMedianMs, comparison, minSpeedup = 2 }) {
  if (!comparison?.match) {
    return {
      pass: false,
      speedup: null,
      errorCategory: FAILURE_CATEGORIES.OPTIMIZATION_REJECTED,
      error: comparison?.reason || 'Result sets do not match',
    };
  }
  if (!Number.isFinite(origMedianMs) || !Number.isFinite(fixedMedianMs) || fixedMedianMs <= 0) {
    return {
      pass: false,
      speedup: null,
      errorCategory: FAILURE_CATEGORIES.OPTIMIZATION_REJECTED,
      error: 'Invalid benchmark timing measurement',
    };
  }
  const speedup = origMedianMs / fixedMedianMs;
  if (speedup < minSpeedup) {
    return {
      pass: false,
      speedup: Number(speedup.toFixed(2)),
      errorCategory: FAILURE_CATEGORIES.OPTIMIZATION_REJECTED,
      error: `Speedup ${speedup.toFixed(2)}x is below required ${minSpeedup}x threshold`,
    };
  }
  return {
    pass: true,
    speedup: Number(speedup.toFixed(2)),
    errorCategory: null,
    error: null,
  };
}

function gitShow(repoRootAbs, rev, filePathRel) {
  return execFileSync(GIT, ['-C', repoRootAbs, 'show', `${rev}:${filePathRel}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function splitSqlStatements(sqlText) {
  return String(sqlText ?? '')
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createProverAgent({
  repoRoot = process.cwd(),
  fixerBranch,
  baseRef = 'main',
  minSpeedup = 2,
  timeoutMs = Number(process.env.QN_SQL_TIMEOUT_MS || 15_000),
} = {}) {
  return {
    name: 'prover',
    duty: 'Verify a fixer branch on an isolated cloned database produces a >=2x speedup with exact row, NULL, duplicate, and ORDER BY equivalence.',
    main: async () => {
      const repoRootAbs = path.resolve(repoRoot);
      const sourceDb = process.env.DB_NAME || 'qn_sales';
      const targetDb = process.env.DB_TEST_NAME || 'qn_sales_test';

      if (targetDb === sourceDb) {
        return assertProverResult({
          fixerBranch,
          pass: false,
          rowsMatch: false,
          errorCategory: FAILURE_CATEGORIES.OPTIMIZATION_REJECTED,
          error: 'Safety block: DB_TEST_NAME must differ from production DB_NAME',
        });
      }

      const diffNames = execFileSync(
        GIT,
        ['-C', repoRootAbs, 'diff', '--name-only', `${baseRef}...${fixerBranch}`, '--', 'src/queries/*.sql'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      )
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

      if (diffNames.length !== 1) {
        return assertProverResult({
          pass: false,
          rowsMatch: false,
          fixerBranch,
          errorCategory: FAILURE_CATEGORIES.OPTIMIZATION_REJECTED,
          error: `expected exactly 1 changed query SQL in branch; got ${diffNames.length}: ${diffNames.join(',')}`,
        });
      }

      const queryFileRel = diffNames[0];
      const queryName = path.basename(queryFileRel).replace(/\.sql$/i, '');
      const proofPath = path.resolve('artifacts', `proof-${safeFileName(queryName)}.json`);
      fs.mkdirSync(path.dirname(proofPath), { recursive: true });

      let finalResult = {
        query: queryName,
        fixerBranch,
        sourceDb,
        targetDb,
        verifiedAt: new Date().toISOString(),
        pass: false,
        rowsMatch: false,
        orderedCheck: false,
        rollbackVerified: null,
        speedup: null,
        original: null,
        fixed: null,
        diffFiles: diffNames,
        migrationFiles: [],
        rollbackFiles: [],
        errorCategory: null,
      };

      try {
        const originalSql = stripSqlSemicolon(gitShow(repoRootAbs, baseRef, queryFileRel));
        const fixedSql = stripSqlSemicolon(gitShow(repoRootAbs, fixerBranch, queryFileRel));

        if (hasDbPrefix(originalSql, sourceDb) || hasDbPrefix(fixedSql, sourceDb)) {
          finalResult.errorCategory = FAILURE_CATEGORIES.OPTIMIZATION_REJECTED;
          finalResult.error = `rejected SQL containing ${sourceDb}. prefix (query=${queryName})`;
          return assertProverResult(finalResult);
        }

        if (!isReadOnlyQuerySql(fixedSql)) {
          finalResult.errorCategory = FAILURE_CATEGORIES.OPTIMIZATION_REJECTED;
          finalResult.error = 'rejected candidate SQL: only read-only SELECT/WITH statements are permitted';
          return assertProverResult(finalResult);
        }

        const {
          DB_HOST = 'localhost',
          DB_PORT = '3306',
          DB_USER = 'root',
          DB_PASSWORD = '',
        } = process.env;

        const baseConfig = {
          host: DB_HOST,
          port: Number(DB_PORT),
          user: DB_USER,
          password: DB_PASSWORD,
        };

        const serverConn = await mysql.createConnection(baseConfig);
        try {
          await serverConn.query(`DROP DATABASE IF EXISTS \`${targetDb}\``);
          await serverConn.query(`CREATE DATABASE \`${targetDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

          const [tables] = await serverConn.query(
            `SHOW FULL TABLES FROM \`${sourceDb}\` WHERE Table_type = 'BASE TABLE'`,
          );
          const tableNames = tables.map((r) => String(Object.values(r)[0]));

          for (const t of tableNames) {
            await serverConn.query(`CREATE TABLE \`${targetDb}\`.\`${t}\` LIKE \`${sourceDb}\`.\`${t}\``);
            await serverConn.query(`INSERT INTO \`${targetDb}\`.\`${t}\` SELECT * FROM \`${sourceDb}\`.\`${t}\``);
          }

          const allMigrationDiffs = execFileSync(
            GIT,
            ['-C', repoRootAbs, 'diff', '--name-only', `${baseRef}...${fixerBranch}`, '--', 'migrations/*.sql'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
          )
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);

          const forwardMigrations = allMigrationDiffs.filter((f) => !f.includes('rollback'));
          const rollbackMigrations = allMigrationDiffs.filter((f) => f.includes('rollback'));
          finalResult.migrationFiles = forwardMigrations;
          finalResult.rollbackFiles = rollbackMigrations;

          const targetConfig = { ...baseConfig, database: targetDb };
          const targetConn = await mysql.createConnection(targetConfig);

          try {
            // Apply forward migrations inside isolated test DB only
            for (const m of forwardMigrations) {
              const stmts = splitSqlStatements(gitShow(repoRootAbs, fixerBranch, m));
              for (const stmt of stmts) {
                await targetConn.query(stmt);
              }
            }

            // Benchmark both queries in read-only session with execution timeout
            await enforceReadOnlyAndTimeout(targetConn, timeoutMs);

            const ordered = hasExplicitOrderBy(originalSql);
            finalResult.orderedCheck = ordered;

            const runQueryBenchmark = async (sql) => {
              // Warm-up run
              await runWithCancellationTimeout(targetConn, sql, timeoutMs, targetConfig);

              const times = [];
              let capturedRows = null;
              for (let i = 0; i < 3; i++) {
                const start = process.hrtime.bigint();
                const [rows] = await runWithCancellationTimeout(targetConn, sql, timeoutMs, targetConfig);
                const end = process.hrtime.bigint();
                times.push(Number(end - start) / 1e6);

                if (capturedRows === null) {
                  capturedRows = rows;
                } else {
                  const selfCheck = compareResultSets(capturedRows, rows, { ordered });
                  if (!selfCheck.match) {
                    throw new Error(`non-deterministic rows across runs (${queryName}): ${selfCheck.reason}`);
                  }
                }
              }
              return {
                times_ms: times.map((x) => Number(x.toFixed(2))),
                median_ms: Number(computeMedian(times).toFixed(2)),
                rows: capturedRows,
              };
            };

            const orig = await runQueryBenchmark(originalSql);
            const fixed = await runQueryBenchmark(fixedSql);

            const comparison = compareResultSets(orig.rows, fixed.rows, { ordered });
            const outcome = evaluateProverOutcome({
              origMedianMs: orig.median_ms,
              fixedMedianMs: fixed.median_ms,
              comparison,
              minSpeedup,
            });

            let rollbackVerified = null;
            if (rollbackMigrations.length > 0) {
              const ddlConn = await mysql.createConnection(targetConfig);
              try {
                for (const rb of rollbackMigrations) {
                  const stmts = splitSqlStatements(gitShow(repoRootAbs, fixerBranch, rb));
                  for (const stmt of stmts) {
                    await ddlConn.query(stmt);
                  }
                }
                rollbackVerified = true;
              } catch (rbErr) {
                rollbackVerified = false;
                if (outcome.pass) {
                  outcome.pass = false;
                  outcome.errorCategory = FAILURE_CATEGORIES.OPTIMIZATION_REJECTED;
                  outcome.error = `Migration rollback failed in isolated test DB: ${rbErr.message}`;
                }
              } finally {
                await ddlConn.end();
              }
            }

            finalResult = {
              ...finalResult,
              rowsMatch: comparison.match,
              rowCount: Array.isArray(orig.rows) ? orig.rows.length : 0,
              rollbackVerified,
              original: { median_ms: orig.median_ms, times_ms: orig.times_ms },
              fixed: { median_ms: fixed.median_ms, times_ms: fixed.times_ms },
              speedup: outcome.speedup,
              pass: outcome.pass,
              errorCategory: outcome.errorCategory,
              ...(outcome.error ? { error: outcome.error } : {}),
            };
          } finally {
            await targetConn.end();
          }
        } finally {
          await serverConn.end();
        }

        return assertProverResult(finalResult);
      } catch (e) {
        finalResult.errorCategory = FAILURE_CATEGORIES.OPTIMIZATION_REJECTED;
        finalResult.error = e instanceof Error ? e.message : String(e);
        return assertProverResult(finalResult);
      } finally {
        fs.writeFileSync(proofPath, JSON.stringify(finalResult, null, 2), 'utf8');
      }
    },
  };
}
