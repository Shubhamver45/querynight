import { execFileSync } from 'child_process';
import { promises as fs, existsSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';

import { GIT } from '../bin-paths.js';
import {
  FAILURE_CATEGORIES,
  assertFixerResult,
  isModelOrToolingFailure,
} from '../contracts.js';
import { invokeTirionWorker } from '../tirion-worker.js';

function nowIsoCompact() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function stripTrailingSlashes(s) {
  let out = s;
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

export function sanitizeBranchName(s) {
  const normalized = String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/-+/g, '-');
  return stripTrailingSlashes(normalized);
}

function stripSqlSemicolon(sql) {
  const trimmed = String(sql ?? '').trim();
  return trimmed.endsWith(';') ? trimmed.slice(0, -1) : trimmed;
}

function stripSchemaPrefixes(text, dbName = process.env.DB_NAME || 'qn_sales') {
  const escaped = dbName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(text ?? '')
    .replace(new RegExp('`?' + escaped + '`?\\s*\\.', 'g'), '')
    .replace(new RegExp('\\b' + escaped + '_', 'g'), '');
}

async function resolveLatestDiagnosisArtifactPath({ queryPrefix }) {
  const queriesDir = path.resolve('src/queries');
  const sqlFiles = await fs.readdir(queriesDir);
  const candidates = sqlFiles
    .filter((f) => f.endsWith('.sql'))
    .map((f) => f.replace(/\.sql$/i, ''))
    .filter((base) => base === queryPrefix || base.startsWith(`${queryPrefix}_`));

  if (candidates.length !== 1) {
    throw new Error(
      `query name ambiguity: provided "${queryPrefix}"; matched ${candidates.length} candidates: ${candidates.join(', ')}`,
    );
  }
  const queryName = candidates[0];

  const base = path.resolve('artifacts');
  const entries = await fs.readdir(base, { withFileTypes: true }).catch(() => []);
  const runs = entries
    .filter((e) => e.isDirectory() && !['sonarqube-evidence'].includes(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  for (let i = runs.length - 1; i >= 0; i--) {
    const runId = runs[i];
    const diagPath = path.join(base, runId, `diagnosis_${queryName}.json`);
    if (existsSync(diagPath)) {
      return { runId, queryName, diagnosisPath: diagPath };
    }
  }

  throw new Error(`no diagnosis found for query ${queryName} under artifacts/<runId>`);
}

export function summarizeDiagnosisToLines({ queryName, diagnosis, tableIndexes }) {
  const lines = [];
  const explain = diagnosis?.explain_format_json ?? {};
  const queryPlan = explain?.query_plan ?? explain?.query_block;

  lines.push(
    `${queryName}: time_ms=${typeof diagnosis?.time_ms === 'number' ? diagnosis.time_ms : 'n/a'} row_count=${typeof diagnosis?.row_count === 'number' ? diagnosis.row_count : 'n/a'}`,
  );

  const tableScans = Array.isArray(diagnosis?.tableScans) ? diagnosis.tableScans : [];
  const usedIndexes = Array.isArray(diagnosis?.usedIndexes) ? diagnosis.usedIndexes : [];
  const bottlenecks = Array.isArray(diagnosis?.bottlenecks) ? diagnosis.bottlenecks : [];

  if (tableScans.length > 0) {
    lines.push(
      `Table scans: ${tableScans
        .slice(0, 3)
        .map((s) => `${stripSchemaPrefixes(s.table)}${typeof s.estimated_rows === 'number' ? `(~${Math.round(s.estimated_rows)})` : ''}`)
        .join(', ')}`,
    );
  } else {
    lines.push(`Explain root keys: ${queryPlan ? Object.keys(queryPlan).slice(0, 4).join(', ') : 'n/a'}`);
  }

  lines.push(
    `Indexes used: ${
      usedIndexes.length
        ? usedIndexes.slice(0, 4).map((i) => `${stripSchemaPrefixes(i.index)} on ${stripSchemaPrefixes(i.table)}`).join(', ')
        : 'none/full scan'
    }`,
  );

  if (tableIndexes && typeof tableIndexes === 'object') {
    const existParts = [];
    for (const t of Object.keys(tableIndexes).slice(0, 5)) {
      const rows = tableIndexes[t];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const keyNames = [...new Set(rows.map((r) => r.Key_name).filter(Boolean))].slice(0, 6);
      existParts.push(`${stripSchemaPrefixes(t)}=[${keyNames.join(', ')}]`);
    }
    lines.push(`Existing indexes: ${existParts.join('; ') || 'n/a'}`);
  }

  if (bottlenecks.length > 0) {
    lines.push(`Bottlenecks: ${bottlenecks.slice(0, 4).map((b) => b.kind).join(', ')}`);
  }

  return lines.slice(0, 8);
}

function getWorktreeChangedFiles(worktreePath) {
  const porcelain = execFileSync(GIT, ['-C', worktreePath, 'status', '--porcelain'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return String(porcelain ?? '')
    .split(/\r?\n/)
    .filter((line) => line.length >= 4)
    .filter((line) => !line.includes('.tirion-session') && !line.endsWith('node_modules'))
    .map((line) => {
      const rawPath = line.slice(3).trim();
      const arrowIdx = rawPath.indexOf(' -> ');
      return arrowIdx === -1 ? rawPath : rawPath.slice(arrowIdx + 4).trim();
    })
    .filter(Boolean);
}

function enforceAllowedWorktreeFiles({ worktreePath, queryName, baseRef = 'HEAD' }) {
  const allowedSql = path.posix.join('src/queries', `${queryName}.sql`);
  const allChanged = getWorktreeChangedFiles(worktreePath);

  const forwardMigrations = allChanged
    .filter((f) => f.startsWith('migrations/') && f.endsWith('.sql') && !f.includes('rollback'))
    .slice(0, 1);
  const rollbackMigrations = allChanged
    .filter((f) => f.startsWith('migrations/') && f.endsWith('.sql') && f.includes('rollback'))
    .slice(0, 1);

  const allowedSet = new Set([allowedSql, ...forwardMigrations, ...rollbackMigrations]);

  for (const fileRel of allChanged) {
    if (!allowedSet.has(fileRel)) {
      try {
        execFileSync(GIT, ['-C', worktreePath, 'checkout', '--', fileRel], {
          stdio: ['ignore', 'ignore', 'ignore'],
        });
      } catch {
        execFileSync(GIT, ['-C', worktreePath, 'clean', '-fd', '--', fileRel], {
          stdio: ['ignore', 'ignore', 'ignore'],
        });
      }
    }
  }

  const keptFiles = getWorktreeChangedFiles(worktreePath);
  let aheadCommits = 0;
  try {
    const headAheadRaw = execFileSync(GIT, ['-C', worktreePath, 'rev-list', '--count', `${baseRef}..HEAD`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    aheadCommits = Number.isFinite(Number(headAheadRaw)) ? Number(headAheadRaw) : 0;
  } catch {
    aheadCommits = 0;
  }

  return {
    keptFiles,
    allowedSql,
    forwardMigrations: keptFiles.filter((f) => f.startsWith('migrations/') && f.endsWith('.sql') && !f.includes('rollback')),
    rollbackMigrations: keptFiles.filter((f) => f.startsWith('migrations/') && f.endsWith('.sql') && f.includes('rollback')),
    noDiff: keptFiles.length === 0 && aheadCommits === 0,
  };
}

function cleanupWorktreeAndBranch({ repoRootAbs, worktreePath, branchName, deleteBranch = false }) {
  if (worktreePath && existsSync(worktreePath)) {
    try {
      execFileSync(GIT, ['-C', repoRootAbs, 'worktree', 'remove', '--force', worktreePath], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    } catch {
      // ignore
    }
  }
  if (deleteBranch && branchName) {
    try {
      execFileSync(GIT, ['-C', repoRootAbs, 'branch', '-D', branchName], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    } catch {
      // ignore
    }
  }
}

export function createFixerAgent({
  repoRoot = process.cwd(),
  queryPrefix,
  extraPrompt = '',
  runId = 'ad-hoc',
  cycleId = 'cycle-1',
  attempt = 1,
  tirionRunner,
} = {}) {
  return {
    name: 'fixer',
    duty: 'Create an isolated git branch/worktree and use tirion --prompt to optimize one slow query with optional index & rollback migrations.',
    main: async (ctx) => {
      const repoRootAbs = path.resolve(repoRoot);
      const { runId: diagnosisRunId, queryName, diagnosisPath } = await resolveLatestDiagnosisArtifactPath({
        queryPrefix,
      });
      const diagnosis = JSON.parse(await fs.readFile(diagnosisPath, 'utf8'));

      const sqlFile = path.resolve(repoRootAbs, 'src/queries', `${queryName}.sql`);
      const sqlCurrent = stripSqlSemicolon(await fs.readFile(sqlFile, 'utf8'));

      let tableIndexes;
      try {
        const tiPath = path.resolve('artifacts', diagnosisRunId, 'table_indexes.json');
        if (existsSync(tiPath)) tableIndexes = JSON.parse(readFileSync(tiPath, 'utf8'));
      } catch {
        tableIndexes = undefined;
      }

      const dbName = process.env.DB_NAME || 'qn_sales';
      const diagnosisSummary = summarizeDiagnosisToLines({ queryName, diagnosis, tableIndexes }).join('\n');

      const prompt = [
        `Rewrite the SQL in "src/queries/${queryName}.sql" so it returns IDENTICAL rows (respecting ORDER BY when present) and is at least 2x faster.`,
        `Allowed files:`,
        `- "src/queries/${queryName}.sql"`,
        `- Optional forward migration under "migrations/" containing ONLY CREATE INDEX statements (never use "IF NOT EXISTS" - MySQL rejects it).`,
        `- Optional rollback migration under "migrations/" with "_rollback.sql" suffix containing matching DROP INDEX statements.`,
        `Rules:`,
        `1) Never prefix table names with a database name (no ${dbName}.); use unqualified tables only.`,
        `2) Preserve NULL vs empty-string distinction, column names/order, duplicate rows, and deterministic ORDER BY.`,
        `3) Do NOT run npm scripts, tests, migrations, or SQL commands; stop immediately once file edits are saved.`,
        `4) Prefer sargable date ranges (e.g. >= MAKEDATE(YEAR(NOW()), 1) AND < MAKEDATE(YEAR(NOW()) + 1, 1)), derived tables / window functions (ROW_NUMBER() OVER ...), and covering composite indexes over correlated subqueries.`,
        `Current SQL:`,
        `${stripSchemaPrefixes(sqlCurrent, dbName)};`,
        `Doctor summary (runId=${diagnosisRunId}):`,
        diagnosisSummary,
        ...(extraPrompt ? ['', 'Retry context (must address):', stripSchemaPrefixes(extraPrompt, dbName)] : []),
      ].join('\n');

      const timestamp = nowIsoCompact();
      const branchName = sanitizeBranchName(`fixer/${queryPrefix}-${timestamp}`);
      const workspaceRoot = ctx?.workspace?.rootDir || path.join(os.tmpdir(), 'querynight-worktrees');
      const worktreePath = path.join(workspaceRoot, `worktree-${timestamp}`);
      await fs.mkdir(worktreePath, { recursive: true });

      const baseSha = execFileSync(GIT, ['-C', repoRootAbs, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();

      execFileSync(GIT, ['-C', repoRootAbs, 'worktree', 'add', '-b', branchName, worktreePath, baseSha], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });

      const rootModules = path.join(repoRootAbs, 'node_modules');
      const worktreeModules = path.join(worktreePath, 'node_modules');
      if (existsSync(rootModules) && !existsSync(worktreeModules)) {
        await fs.symlink(rootModules, worktreeModules, 'dir').catch(() => {});
      }

      const sessionDir = path.join(worktreePath, '.tirion-session');
      await fs.mkdir(sessionDir, { recursive: true });

      let verifiedDiff = null;
      try {
        const workerRes = await invokeTirionWorker({
          prompt,
          cwd: worktreePath,
          sessionDir,
          runId,
          cycleId,
          queryName,
          attempt,
          branchName,
          execRunner: tirionRunner,
          verifyDiff: async () => {
            verifiedDiff = enforceAllowedWorktreeFiles({ worktreePath, queryName, baseRef: baseSha });
            return verifiedDiff;
          },
        });

        if (!workerRes.ok) {
          cleanupWorktreeAndBranch({ repoRootAbs, worktreePath, branchName, deleteBranch: true });
          const category = workerRes.errorCategory ?? FAILURE_CATEGORIES.TOOL_EXECUTION_ERROR;
          const legacyStep =
            category === FAILURE_CATEGORIES.NO_OPTIMIZATION_DIFF || isModelOrToolingFailure(category)
              ? 'tooling_failure'
              : 'failed';
          return assertFixerResult({
            status: 'failed',
            step: legacyStep,
            errorCategory: category,
            error: workerRes.error,
            requestId: workerRes.requestId,
            durationMs: workerRes.durationMs,
            exitCode: workerRes.exitCode,
            costUsd: workerRes.costUsd,
            queryName,
          });
        }

        const changes = verifiedDiff ?? enforceAllowedWorktreeFiles({ worktreePath, queryName });
        if (changes.keptFiles.length === 0) {
          cleanupWorktreeAndBranch({ repoRootAbs, worktreePath, branchName, deleteBranch: true });
          return assertFixerResult({
            status: 'failed',
            step: 'tooling_failure',
            errorCategory: FAILURE_CATEGORIES.NO_OPTIMIZATION_DIFF,
            error: 'Tirion produced no allowed SQL/migration changes',
            requestId: workerRes.requestId,
            durationMs: workerRes.durationMs,
            exitCode: workerRes.exitCode,
            costUsd: workerRes.costUsd,
            queryName,
          });
        }

        execFileSync(GIT, ['-C', worktreePath, 'add', ...changes.keptFiles], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        execFileSync(GIT, ['-C', worktreePath, 'commit', '-m', `fix: optimize ${queryName}`], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });

        const diff = execFileSync(GIT, ['-C', worktreePath, 'diff', 'HEAD~1', 'HEAD', '--'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });

        cleanupWorktreeAndBranch({ repoRootAbs, worktreePath, branchName, deleteBranch: false });

        return assertFixerResult({
          status: 'succeeded',
          branchName,
          queryName,
          diagnosisRunId,
          diff,
          changedFiles: changes.keptFiles,
          migrationFiles: changes.forwardMigrations,
          rollbackFiles: changes.rollbackMigrations,
          requestId: workerRes.requestId,
          durationMs: workerRes.durationMs,
          exitCode: workerRes.exitCode,
          costUsd: workerRes.costUsd,
          replayed: workerRes.replayed,
        });
      } catch (err) {
        cleanupWorktreeAndBranch({ repoRootAbs, worktreePath, branchName, deleteBranch: true });
        return assertFixerResult({
          status: 'failed',
          step: 'tooling_failure',
          errorCategory: FAILURE_CATEGORIES.TOOL_EXECUTION_ERROR,
          error: err instanceof Error ? err.message : String(err),
          queryName,
        });
      }
    },
  };
}
