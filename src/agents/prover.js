import { execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import mysql from 'mysql2/promise';

const SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
function safeEnv(extraEnv = {}) {
  return {
    ...process.env,
    PATH: SAFE_PATH,
    ...extraEnv,
  };
}

function median(nums) {
  const arr = [...nums].sort((a, b) => a - b);
  return arr[Math.floor(arr.length / 2)];
}

function normalizeRows(rows) {
  if (!Array.isArray(rows)) return [];
  if (rows.length === 0) return [];

  const colNames = Object.keys(rows[0]);
  const firstCol = colNames[0];

  const normalized = rows
    .map((r) => {
      const keyVal = r[firstCol] === null || r[firstCol] === undefined ? '' : String(r[firstCol]);
      const values = colNames.map((c) => (r[c] === null || r[c] === undefined ? '' : String(r[c])));
      return { key: keyVal, values };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  return normalized.map((n) => n.values);
}

function hasDbPrefix(sql, prefix = 'qn_sales') {
  // Reject qn_sales. prefix in any form like `qn_sales`.`table` or qn_sales.table.
  const re = new RegExp(`(^|[^A-Za-z0-9_])${prefix}\\.`, 'g');
  return re.test(sql);
}

function stripSqlSemicolon(sql) {
  const trimmed = sql.trim();
  if (trimmed.endsWith(';')) return trimmed.slice(0, -1);
  return trimmed;
}

function safeFileName(s) {
  return s.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function gitShow(repoRootAbs, rev, filePathRel) {
  return execFileSync('git', ['-C', repoRootAbs, 'show', `${rev}:${filePathRel}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: safeEnv(),
  });
}

export function createProverAgent({ repoRoot, fixerBranch }) {
  return {
    name: 'prover',
    duty: 'Verify a fixer branch produces a >=2x speedup while returning identical rows/order.',
    main: async (_ctx) => {
      const repoRootAbs = path.resolve(repoRoot);

      // Identify the query file changed by the fixer branch.
      const diffNames = execFileSync(
        'git',
        ['-C', repoRootAbs, 'diff', '--name-only', 'main...' + fixerBranch, '--', 'src/queries/*.sql'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: safeEnv() },
      )
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

      if (diffNames.length !== 1) {
        return {
          pass: false,
          fixerBranch,
          error: `expected exactly 1 changed query SQL in branch; got ${diffNames.length}: ${diffNames.join(',')}`,
        };
      }

      const queryFileRel = diffNames[0];
      const queryName = path.basename(queryFileRel).replace(/\.sql$/i, '');

      const proofPath = path.resolve('artifacts', `proof-${safeFileName(queryName)}.json`);
      fs.mkdirSync(path.dirname(proofPath), { recursive: true });

      const sourceDb = 'qn_sales';
      const targetDb = 'qn_sales_test';

      let finalResult = {
        query: queryName,
        fixerBranch,
        sourceDb,
        targetDb,
        pass: false,
        rowsMatch: false,
        original: null,
        fixed: null,
        diffFiles: diffNames,
      };

      try {
        const originalSqlRaw = gitShow(repoRootAbs, 'main', queryFileRel);
        const fixedSqlRaw = gitShow(repoRootAbs, fixerBranch, queryFileRel);

        const originalSql = stripSqlSemicolon(originalSqlRaw);
        const fixedSql = stripSqlSemicolon(fixedSqlRaw);

        // Reject qn_sales. prefix so MySQL selects DB by connection.
        if (hasDbPrefix(originalSql, 'qn_sales') || hasDbPrefix(fixedSql, 'qn_sales')) {
          finalResult.error = `rejected SQL containing qn_sales. prefix (query=${queryName})`;
          return finalResult;
        }

        const {
          DB_HOST = 'localhost',
          DB_PORT = '3306',
          DB_USER = 'root',
          DB_PASSWORD = '',
        } = process.env;

        const serverConn = await mysql.createConnection({
          host: DB_HOST,
          port: Number(DB_PORT),
          user: DB_USER,
          password: DB_PASSWORD,
          multipleStatements: true,
        });

        try {
          // Clone DB qn_sales -> qn_sales_test without modifying qn_sales.
          await serverConn.query('DROP DATABASE IF EXISTS `' + targetDb + '`');
          await serverConn.query(
            'CREATE DATABASE `' +
              targetDb +
              '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci',
          );

          const [tables] = await serverConn.query(
            `SHOW FULL TABLES FROM \`${sourceDb}\` WHERE Table_type = 'BASE TABLE'`,
          );
          const tableNames = tables.map((r) => Object.values(r)[0]);

          const targetConn = await mysql.createConnection({
            host: DB_HOST,
            port: Number(DB_PORT),
            user: DB_USER,
            password: DB_PASSWORD,
            database: targetDb,
            multipleStatements: true,
          });

          try {
            for (const t of tableNames) {
              await serverConn.query(
                `CREATE TABLE \`${targetDb}\`.\`${t}\` LIKE \`${sourceDb}\`.\`${t}\``,
              );
              await serverConn.query(`INSERT INTO \`${targetDb}\`.\`${t}\` SELECT * FROM \`${sourceDb}\`.\`${t}\``);
            }

            // Apply migrations from the fixer branch to the test DB only.
            const changedMigrations = execFileSync(
              'git',
              ['-C', repoRootAbs, 'diff', '--name-only', `main...${fixerBranch}`, '--', 'migrations/*.sql'],
              { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: safeEnv() },
            )
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);

            for (const m of changedMigrations) {
              const migrationSqlRaw = gitShow(repoRootAbs, fixerBranch, m);
              const migrationSql = stripSqlSemicolon(migrationSqlRaw);
              if (migrationSql.trim().length === 0) continue;
              await targetConn.query(migrationSql);
            }

            const runQuery3x = async (sql) => {
              const times = [];
              let normalizedRows = null;

              for (let i = 0; i < 3; i++) {
                const start = process.hrtime.bigint();
                const [rows] = await targetConn.query(sql);
                const end = process.hrtime.bigint();

                const ms = Number(end - start) / 1e6;
                times.push(ms);

                const norm = normalizeRows(rows);
                if (normalizedRows === null) normalizedRows = norm;
                else {
                  if (JSON.stringify(normalizedRows) !== JSON.stringify(norm)) {
                    throw new Error(`non-deterministic rows across runs for query: ${queryName}`);
                  }
                }
              }

              return { times, median: median(times), rows: normalizedRows };
            };

            const orig = await runQuery3x(originalSql);
            const fixed = await runQuery3x(fixedSql);

            const rowsMatch = JSON.stringify(orig.rows) === JSON.stringify(fixed.rows);
            const speedupOk = fixed.median <= orig.median / 2;

            finalResult = {
              ...finalResult,
              rowsMatch,
              original: { median_ms: orig.median, times_ms: orig.times },
              fixed: { median_ms: fixed.median, times_ms: fixed.times },
              pass: rowsMatch && speedupOk,
            };
          } finally {
            await targetConn.end();
          }
        } finally {
          await serverConn.end();
        }

        return finalResult;
      } catch (e) {
        finalResult.error = e instanceof Error ? e.message : String(e);
        return finalResult;
      } finally {
        fs.writeFileSync(proofPath, JSON.stringify(finalResult, null, 2), 'utf8');
      }
    },
  };
}
