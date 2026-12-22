import { execFileSync } from 'child_process';
import path from 'path';
import os from 'os';
import { promises as fs } from 'fs';
import mysql from 'mysql2/promise';

import { promises as childFs } from 'fs';

import { GIT, TIRION } from '../bin-paths.js';

function stripTrailingSlashes(s) {
  let out = s;
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function nowIsoCompact() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function sanitizeBranchName(s) {
  const normalized = s
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/-+/g, '-');
  return stripTrailingSlashes(normalized);
}

async function listArtifactsRuns() {
  const base = path.resolve('artifacts');
  const entries = await fs.readdir(base, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

async function resolveLatestDiagnosisArtifactPath({ queryPrefix }) {
  // Match a queryPrefix like "slow_01" to a full query name in src/queries.
  const queriesDir = path.resolve('src/queries');
  const sqlFiles = await fs.readdir(queriesDir);
  const candidates = sqlFiles
    .filter((f) => f.endsWith('.sql'))
    .map((f) => f.replace(/\.sql$/i, ''))
    .filter((base) => base === queryPrefix || base.startsWith(`${queryPrefix}_`));

  if (candidates.length !== 1) {
    throw new Error(
      `query name ambiguity: provided "${queryPrefix}"; matched ${candidates.length} candidates: ${candidates.join(
        ', ',
      )}`,
    );
  }
  const queryName = candidates[0];

  const runs = await listArtifactsRuns();
  if (runs.length === 0) {
    throw new Error(`no artifacts runs found under ${path.resolve('artifacts')}`);
  }

  // Artifacts subdir names are ISO-ish; lexicographic sort corresponds to time.
  const sortedRuns = runs.sort((a, b) => a.localeCompare(b));

  for (let i = sortedRuns.length - 1; i >= 0; i--) {
    const runId = sortedRuns[i];
    const diagPath = path.resolve('artifacts', runId, `diagnosis_${queryName}.json`);
    try {
      await childFs.access(diagPath);
      return { runId, queryName, diagnosisPath: diagPath };
    } catch {
      // continue
    }
  }

  throw new Error(`no diagnosis found for query ${queryName} under latest artifacts/ run`);
}

async function readJson(p) {
  return JSON.parse(await fs.readFile(p, 'utf8'));
}

function stripSqlSemicolon(sql) {
  const trimmed = sql.trim();
  if (trimmed.endsWith(';')) return trimmed.slice(0, -1);
  return trimmed;
}

async function ensureOnlyAllowedChanges({ worktreePath, allowedFilesAbs }) {
  const allowedRel = new Set(allowedFilesAbs.map((p) => path.relative(worktreePath, p).replace(/\\/g, '/')));

  const diffNameOut = execFileSync(GIT, ['-C', worktreePath, 'diff', '--name-only'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    
  });

  const changed = diffNameOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const disallowed = changed.filter((f) => !allowedRel.has(f));
  if (disallowed.length === 0) return { changed, disallowed: [] };

  // Revert disallowed files back to HEAD.
  for (const f of disallowed) {
    execFileSync(GIT, ['-C', worktreePath, 'checkout', '--', f], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'ignore'],
      
    });
  }

  // Recompute after revert.
  const diffNameOut2 = execFileSync(GIT, ['-C', worktreePath, 'diff', '--name-only'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    
  });
  const changed2 = diffNameOut2
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return { changed: changed2, disallowed };
}

export function createFixerAgent({ repoRoot, queryPrefix, extraPrompt = '' }) {
  return {
    name: 'fixer',
    duty: 'Create a branch in a separate worktree and use tirion --prompt to optimize one slow query.',
    main: async (ctx) => {
      const repoRootAbs = path.resolve(repoRoot);

      const { runId: diagnosisRunId, queryName, diagnosisPath } = await resolveLatestDiagnosisArtifactPath({
        queryPrefix,
      });

      const diagnosis = await readJson(diagnosisPath);

      const sqlFile = path.resolve('src/queries', `${queryName}.sql`);
      const sqlCurrent = stripSqlSemicolon(await fs.readFile(sqlFile, 'utf8'));

      const timestamp = nowIsoCompact();
      const branchNameRaw = `fixer/${queryPrefix}-${timestamp}`;
      const branchName = sanitizeBranchName(branchNameRaw);

      const worktreePath = path.join(ctx.workspace.rootDir, `worktree-${timestamp}`);
      await fs.mkdir(worktreePath, { recursive: true });

      // Create worktree with a new branch.
      // Use the repo root, but write worktree under ctx.workspace.rootDir (outside repo folder).
      execFileSync(
        GIT,
        ['-C', repoRootAbs, 'worktree', 'add', '-b', branchName, worktreePath, 'HEAD'],
        { stdio: ['ignore', 'ignore', 'ignore'],  },
      );

      const allowedFiles = [];
      allowedFiles.push(path.join(worktreePath, 'src', 'queries', `${queryName}.sql`));

      // If the migration directory exists (it may not), allow exactly one migration file.
      const migrationsDir = path.join(worktreePath, 'migrations');
      allowedFiles.push(migrationsDir); // directory itself not used; file-level allowlist checked below

      // tirion prompt: force edits to only the query file + optional single migration.
      function stripSchemaPrefixes(text) {
        return String(text ?? '')
          // qn_sales.orders / `qn_sales`.`orders`
          .replace(/`?qn_sales`?\s*\./g, '')
          // Just in case: qn_sales_ prefix patterns (rare)
          .replace(/\bqn_sales_/g, '');
      }

      function summarizeDiagnosisToLines({ queryName, diagnosis, tableIndexes }) {
        const lines = [];

        const explain = diagnosis?.explain_format_json ?? {};
        const queryPlan = explain?.query_plan;
        const explainTime = diagnosis?.time_ms;
        const rowCount = diagnosis?.row_count;

        lines.push(
          `${queryName}: time_ms=${typeof explainTime === 'number' ? explainTime : 'n/a'} row_count=${typeof rowCount === 'number' ? rowCount : 'n/a'}`,
        );

        const tableScans = [];
        const usedIndexes = [];
        const dependentSubqueries = [];

        const seenScan = new Set();
        const seenIndex = new Set();

        const walk = (node) => {
          if (!node) return;
          if (Array.isArray(node)) {
            for (const x of node) walk(x);
            return;
          }
          if (typeof node !== 'object') return;

          const op = node.operation;
          if (typeof op === 'string') {
            const scanM = /Table scan on\s+([^\s]+)/i.exec(op);
            if (scanM && node.table_name) {
              const t = String(node.table_name);
              const key = `scan:${t}`;
              if (!seenScan.has(key)) {
                seenScan.add(key);
                tableScans.push({ table: t, estimated_rows: node.estimated_rows });
              }
            }

            const isIndex = typeof node.index_name === 'string' && /Index/i.test(op);
            if (isIndex && node.index_name && node.table_name) {
              const idx = String(node.index_name);
              const t = String(node.table_name);
              const key = `idx:${idx}`;
              if (!seenIndex.has(key)) {
                seenIndex.add(key);
                usedIndexes.push({ index: idx, table: t, estimated_rows: node.estimated_rows });
              }
            }
          }

          if (node.dependent === true) {
            const heading = node.heading || node.operation;
            if (heading) dependentSubqueries.push(String(heading));
          }

          if (node.inputs) walk(node.inputs);
          if (node.input) walk(node.input);
        };

        walk(queryPlan);

        const compactTop = (arr, n) => arr.slice(0, n);

        const scanParts = compactTop(tableScans, 3).map((s) => {
          const est = typeof s.estimated_rows === 'number' ? `~${Math.round(s.estimated_rows)}` : '';
          return `${stripSchemaPrefixes(s.table)}${est ? `(${est})` : ''}`;
        });
        lines.push(`Table scans: ${scanParts.length ? scanParts.join(', ') : 'n/a'}`);

        const idxParts = compactTop(usedIndexes, 4).map((i) => {
          const est = typeof i.estimated_rows === 'number' ? `~${Math.round(i.estimated_rows)}` : '';
          return `${stripSchemaPrefixes(i.index)} on ${stripSchemaPrefixes(i.table)}${est ? `(${est})` : ''}`;
        });
        lines.push(`Indexes used: ${idxParts.length ? idxParts.join(', ') : 'n/a'}`);

        // Indexes that exist (from Doctor's table_indexes.json)
        const existParts = [];
        const idxByTable = tableIndexes && typeof tableIndexes === 'object' ? tableIndexes : {};
        for (const t of Object.keys(idxByTable).slice(0, 3)) {
          const rows = idxByTable[t];
          if (!Array.isArray(rows) || rows.length === 0) continue;
          const keyNames = [...new Set(rows.map((r) => r.Key_name).filter(Boolean))].slice(0, 6);
          existParts.push(`${stripSchemaPrefixes(t)}=[${keyNames.join(', ')}]`);
        }
        lines.push(
          `Indexes exist (sample): ${existParts.length ? existParts.join('; ') : 'n/a'}`,
        );

        const depParts = [...new Set(dependentSubqueries)].slice(0, 3).map((d) => stripSchemaPrefixes(d));
        lines.push(`Dependent subqueries: ${depParts.length ? depParts.join(' | ') : 'n/a'}`);

        // Ensure <=8 lines (fits prompt constraint).
        return lines.slice(0, 8);
      }

      // Load table index inventory produced by Doctor (optional).
      let tableIndexes = undefined;
      try {
        const tableIndexesPath = path.resolve('artifacts', diagnosisRunId, 'table_indexes.json');
        if (fs.existsSync(tableIndexesPath)) {
          tableIndexes = JSON.parse(fs.readFileSync(tableIndexesPath, 'utf8'));
        }
      } catch {
        tableIndexes = undefined;
      }

      const diagnosisSummaryLines = summarizeDiagnosisToLines({ queryName, diagnosis, tableIndexes });
      const diagnosisSummary = diagnosisSummaryLines.map((l) => stripSchemaPrefixes(l)).join('\n');

      const sqlCurrentStripped = stripSchemaPrefixes(sqlCurrent);

      const prompt = [
        `Rewrite the SQL in "src/queries/${queryName}.sql" so it returns IDENTICAL rows in IDENTICAL ORDER and is at least 2x faster.`,
        `Allowed files: "src/queries/${queryName}.sql" and optionally exactly one file under "migrations/" containing only CREATE INDEX statements (never "IF NOT EXISTS").`,
        `Rules:`,
        `1) Never prefix table names with a database name (no qn_sales.); use unqualified tables only.`,
        `2) ORDER BY must be deterministic; if you change it, end with a unique tie-breaker column.`,
        `3) Select the same result columns in the same order as the current query.`,
        `4) Do not run migrations, do not run any SQL/tests, and stop immediately after making the edits.`,
        `5) Prefer composite indexes and grouped JOINs or window functions over correlated subqueries.`,
        `6) For slow queries, add exactly one migration file in migrations/ containing CREATE INDEX statements for the join, filter and ORDER BY columns (composite indexes, for example orders(customer_id, status, order_date)), because a rewrite alone rarely reaches 2x.`,
        `Current SQL:`,
        `${sqlCurrentStripped};`,
        `Doctor summary (<=8 lines; no raw EXPLAIN JSON): runId=${diagnosisRunId}`,
        diagnosisSummary,
        ...(extraPrompt ? [``, `Retry context (must address):`, stripSchemaPrefixes(extraPrompt)] : []),
      ].join('\n');

      // Run tirion headlessly inside the new worktree.
      // Capture output to keep our own output minimal; throw on non-zero.
      const sessionDir = path.join(worktreePath, '.tirion-session');
      await fs.mkdir(sessionDir, { recursive: true });

      const tirionArgs = [
        '--access',
        'workspace',
        '--prompt',
        prompt,
        '--no-subagents',
        '--shell-sandbox',
        'off',
        '--session-storage-dir',
        sessionDir,
        '--no-memory-auto-save',
      ];

      const execOpts = {
        cwd: worktreePath,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        
      };

      // Use execFileSync via Node so we don't rely on ctx.exec sandbox path semantics.
      // eslint-disable-next-line no-undef
      // Add an 8-minute timeout: if it stalls, kill it, log, and return a tooling failure.
      execOpts.timeout = 8 * 60 * 1000;
      let tirionExitCode = 0;
      let tirionStdout = '';

      try {
        tirionStdout = execFileSync(TIRION, tirionArgs, execOpts);
        tirionExitCode = 0;
      } catch (e) {
        const code = e?.code;
        if (code === 'ETIMEDOUT') {
          console.log('tirion timeout');
          return { status: 'failed', step: 'tooling_failure', error: 'tirion timeout' };
        }
        // If tirion fails, rethrow with captured stderr when available.
        const stderr = e?.stderr?.toString?.() ?? '';
        throw new Error(`tirion --prompt failed: ${e.message}${stderr ? `\n${stderr}` : ''}`);
      }

      // Enforce allowed changes: only src/queries file and at most one migrations file.
      const changedRel = execFileSync(GIT, ['-C', worktreePath, 'diff', '--name-only'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        
      })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

      const allowedQueryRel = path.posix.join('src/queries', `${queryName}.sql`);

      const migrationFiles = changedRel.filter((f) => f.startsWith('migrations/') && f.endsWith('.sql'));
      const extraMigrations = migrationFiles.slice(1);

      // Revert disallowed files.
      const allowedRelSet = new Set([allowedQueryRel, ...migrationFiles.slice(0, 1)]);
      for (const f of changedRel) {
        if (!allowedRelSet.has(f)) {
          execFileSync(GIT, ['-C', worktreePath, 'checkout', '--', f], {
            encoding: 'utf8',
            stdio: ['ignore', 'ignore', 'ignore'],
            
          });
        }
      }

      // After potential reverts, enforce again and locate the final migration (if any).
      const finalChanged = execFileSync(GIT, ['-C', worktreePath, 'diff', '--name-only'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        
      })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

      const finalMigrationFiles = finalChanged.filter((f) => f.startsWith('migrations/') && f.endsWith('.sql'));

      // If Tirion produced no net changes, treat as a retryable tooling failure.
      // Declare “no diff” only when BOTH:
      //  1) worktree has no uncommitted changes (ignoring .tirion-session), and
      //  2) the branch has no commits ahead of main.
      const worktreeStatusPorcelain = execFileSync(GIT, ['-C', worktreePath, 'status', '--porcelain'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const worktreeStatusLines = String(worktreeStatusPorcelain ?? '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .filter((line) => !line.includes('.tirion-session'));
      const worktreeClean = worktreeStatusLines.length === 0;

      const aheadCountRaw = execFileSync(
        GIT,
        ['-C', repoRootAbs, 'rev-list', '--count', `main..${branchName}`],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const aheadCount = Number(String(aheadCountRaw ?? '').trim());
      const branchNoCommitsAheadOfMain = !Number.isFinite(aheadCount) ? false : aheadCount === 0;

      if (worktreeClean && branchNoCommitsAheadOfMain) {
        const redactPotentialSecrets = (text) =>
          String(text ?? '')
            // Common secret-ish patterns; keep conservative.
            .replace(/\b(token|secret|password|api[_-]?key)\b\s*[:=]\s*[^\s]+/gi, '$1=[REDACTED]');

        const lastLines = String(tirionStdout ?? '')
          .split(/\r?\n/)
          .slice(-15)
          .join('\n');

        console.log(
          `TOOLING FAILURE no diff tirionExitCode=${tirionExitCode}\n${redactPotentialSecrets(lastLines)}`,
        );

        try {
          execFileSync(GIT, ['-C', repoRootAbs, 'worktree', 'remove', '--force', worktreePath], {
            encoding: 'utf8',
            stdio: ['ignore', 'ignore', 'ignore'],
          });
        } catch {
          // ignore
        }

        try {
          execFileSync(GIT, ['-C', repoRootAbs, 'branch', '-D', branchName], {
            encoding: 'utf8',
            stdio: ['ignore', 'ignore', 'ignore'],
          });
        } catch {
          // ignore
        }

        return { status: 'failed', step: 'tooling_failure', error: 'TOOLING FAILURE no diff' };
      }

      // Stage and commit.
      execFileSync(GIT, ['-C', worktreePath, 'add', 'src/queries/' + `${queryName}.sql`], {
        stdio: ['ignore', 'ignore', 'ignore'],
        
      });
      if (finalMigrationFiles.length > 0) {
        execFileSync(GIT, ['-C', worktreePath, 'add', ...finalMigrationFiles], {
          stdio: ['ignore', 'ignore', 'ignore'],
          
        });
      }

      // Commit only if there are staged changes.
      const statusPorcelain = execFileSync(GIT, ['-C', worktreePath, 'status', '--porcelain'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        
      }).trim();

      if (!statusPorcelain) {
        throw new Error('tirion produced no allowed changes; refusing to commit');
      }

      execFileSync(GIT, ['-C', worktreePath, 'commit', '-m', `fix: optimize ${queryName}`], {
        stdio: ['ignore', 'ignore', 'ignore'],
        
      });

      // Produce diff (between parent and HEAD) for output.
      const diff = execFileSync(GIT, ['-C', worktreePath, 'diff', 'HEAD~1', 'HEAD', '--'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        
      });

      return { branchName, queryName, diagnosisRunId, diff };
    },
  };
}
