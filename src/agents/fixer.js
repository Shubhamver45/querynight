import { execFileSync } from 'child_process';
import path from 'path';
import os from 'os';
import { promises as fs } from 'fs';
import mysql from 'mysql2/promise';

import { promises as childFs } from 'fs';

const SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
function safeEnv(extraEnv = {}) {
  return {
    ...process.env,
    PATH: SAFE_PATH,
    ...extraEnv,
  };
}

function nowIsoCompact() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function sanitizeBranchName(s) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/\/+$/, '');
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
  const sortedRuns = runs.sort();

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

  const diffNameOut = execFileSync('git', ['-C', worktreePath, 'diff', '--name-only'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: safeEnv(),
  });

  const changed = diffNameOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const disallowed = changed.filter((f) => !allowedRel.has(f));
  if (disallowed.length === 0) return { changed, disallowed: [] };

  // Revert disallowed files back to HEAD.
  for (const f of disallowed) {
    execFileSync('git', ['-C', worktreePath, 'checkout', '--', f], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'ignore'],
      env: safeEnv(),
    });
  }

  // Recompute after revert.
  const diffNameOut2 = execFileSync('git', ['-C', worktreePath, 'diff', '--name-only'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: safeEnv(),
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
        'git',
        ['-C', repoRootAbs, 'worktree', 'add', '-b', branchName, worktreePath, 'HEAD'],
        { stdio: ['ignore', 'ignore', 'ignore'], env: safeEnv() },
      );

      const allowedFiles = [];
      allowedFiles.push(path.join(worktreePath, 'src', 'queries', `${queryName}.sql`));

      // If the migration directory exists (it may not), allow exactly one migration file.
      const migrationsDir = path.join(worktreePath, 'migrations');
      allowedFiles.push(migrationsDir); // directory itself not used; file-level allowlist checked below

      // tirion prompt: force edits to only the query file + optional single migration.
      const prompt = [
        `You are a code fixer for a MySQL performance regression in QueryNight.`,
        `Task: produce a faster SQL query that returns IDENTICAL rows and identical ORDER (same ordering) as the current query.`,
        `Constraints:`,
        `- Edit ONLY: "src/queries/${queryName}.sql" and, if strictly needed, add EXACTLY ONE migration file under "migrations/". That migration must contain CREATE INDEX statements only (never "IF NOT EXISTS").`,
        `- Do NOT apply/run migrations against the database. Do NOT change data; only read EXPLAIN/SELECT as needed.`,
        `- Never prefix table names with a database name (no qn_sales.). Use unqualified table names only, e.g. orders / order_items (never qn_sales.orders or qn_sales.order_items).`,
        `- ORDER BY must be deterministic: do not use RAND(); if you change ORDER BY, always end it with a unique tie-breaker column (e.g. id or primary key).`,
        `- Never use "IF NOT EXISTS" with CREATE INDEX; migrations must be deterministic and written without it.`,
        `- Keep the result column set and column order identical to the current query.`,
        `- For slow queries, indexes are usually required. Prefer creating composite indexes on the join columns and filter columns that Doctor's diagnosis shows are unindexed (or only weakly indexed).`,
        `- Replace correlated subqueries with set-based rewrites: use JOINs to grouped derived tables (GROUP BY) or window functions where appropriate (MySQL 8+).`,
        ``,
        `Doctor diagnosis (latest): runId=${diagnosisRunId}`,
        JSON.stringify(diagnosis, null, 2),
        ``,
        `Current query SQL (replace it with a faster equivalent):`,
        `${sqlCurrent};`,
        ``,
        `Output requirements:`,
        `1) Modify only the allowed files.`,
        `2) Ensure the rewritten query is deterministic and should keep identical ordering.`,
        ...(extraPrompt ? [``, `Retry context from Prover (must address):`, extraPrompt] : []),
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
        env: safeEnv(),
      };

      // Use execFileSync via Node so we don't rely on ctx.exec sandbox path semantics.
      // eslint-disable-next-line no-undef
      try {
        execFileSync('tirion', tirionArgs, execOpts);
      } catch (e) {
        // If tirion fails, rethrow with captured stderr when available.
        const stderr = e?.stderr?.toString?.() ?? '';
        throw new Error(`tirion --prompt failed: ${e.message}${stderr ? `\n${stderr}` : ''}`);
      }

      // Enforce allowed changes: only src/queries file and at most one migrations file.
      const changedRel = execFileSync('git', ['-C', worktreePath, 'diff', '--name-only'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: safeEnv(),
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
          execFileSync('git', ['-C', worktreePath, 'checkout', '--', f], {
            encoding: 'utf8',
            stdio: ['ignore', 'ignore', 'ignore'],
            env: safeEnv(),
          });
        }
      }

      // After potential reverts, enforce again and locate the final migration (if any).
      const finalChanged = execFileSync('git', ['-C', worktreePath, 'diff', '--name-only'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: safeEnv(),
      })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

      const finalMigrationFiles = finalChanged.filter((f) => f.startsWith('migrations/') && f.endsWith('.sql'));

      // Stage and commit.
      execFileSync('git', ['-C', worktreePath, 'add', 'src/queries/' + `${queryName}.sql`], {
        stdio: ['ignore', 'ignore', 'ignore'],
        env: safeEnv(),
      });
      if (finalMigrationFiles.length > 0) {
        execFileSync('git', ['-C', worktreePath, 'add', ...finalMigrationFiles], {
          stdio: ['ignore', 'ignore', 'ignore'],
          env: safeEnv(),
        });
      }

      // Commit only if there are staged changes.
      const statusPorcelain = execFileSync('git', ['-C', worktreePath, 'status', '--porcelain'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: safeEnv(),
      }).trim();

      if (!statusPorcelain) {
        throw new Error('tirion produced no allowed changes; refusing to commit');
      }

      execFileSync('git', ['-C', worktreePath, 'commit', '-m', `fix: optimize ${queryName}`], {
        stdio: ['ignore', 'ignore', 'ignore'],
        env: safeEnv(),
      });

      // Produce diff (between parent and HEAD) for output.
      const diff = execFileSync('git', ['-C', worktreePath, 'diff', 'HEAD~1', 'HEAD', '--'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: safeEnv(),
      });

      return { branchName, queryName, diagnosisRunId, diff };
    },
  };
}
