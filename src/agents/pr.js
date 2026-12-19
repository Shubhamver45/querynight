import { execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';

const SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
function safeEnv(extraEnv = {}) {
  return {
    ...process.env,
    PATH: SAFE_PATH,
    ...extraEnv,
  };
}


function sanitizeBranchName(s) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/\/+$/, '');
}

function resolveQueryNamePrefix({ queryPrefix }) {
  const queriesDir = path.resolve('src/queries');
  const entries = fs.readdirSync(queriesDir);
  const sqlFiles = entries.filter((f) => f.toLowerCase().endsWith('.sql'));
  const candidates = sqlFiles
    .map((f) => f.replace(/\.sql$/i, ''))
    .filter((base) => base === queryPrefix || base.startsWith(`${queryPrefix}_`));
  if (candidates.length !== 1) {
    throw new Error(
      `query name ambiguity: provided "${queryPrefix}"; matched ${candidates.length} candidates: ${candidates.join(', ')}`,
    );
  }
  return candidates[0];
}

function safeFileName(s) {
  return s.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function parsePrNumberFromUrl(url) {
  // Typical: https://github.com/<owner>/<repo>/pull/<n>
  const m = url.match(/\/pull\/(\d+)/);
  if (!m) throw new Error(`could not parse PR number from url: ${url}`);
  return Number(m[1]);
}

function medianStr(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return undefined;
  return Math.round(x);
}

function normalizeMaybeString(x) {
  if (x === null || x === undefined) return '';
  return String(x);
}

function ghJson(args, stepName) {
  try {
    const out = execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: safeEnv(),
    });
    if (!out || !out.trim()) return null;
    return JSON.parse(out);
  } catch (e) {
    const stderr = e?.stderr ? String(e.stderr) : undefined;
    throw new Error(`${stepName || 'gh'} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

function gh(args, stepName) {
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: safeEnv(),
    });
  } catch (e) {
    const stderr = e?.stderr ? String(e.stderr) : undefined;
    throw new Error(`${stepName || 'gh'} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

function git(args, stepName, cwd) {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: safeEnv(),
    });
    return out;
  } catch (e) {
    const stderr = e?.stderr ? String(e.stderr) : undefined;
    throw new Error(`${stepName || 'git'} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

async function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForSonarCheck({ prNumber, pollIntervalMs = 10_000, maxWaitMs = 600_000 }) {
  const started = Date.now();
  while (Date.now() - started < maxWaitMs) {
    // Note: `gh pr checks --json` fields are limited; help reports includes: name,bucket,state,description,link,workflow,completedAt
    const checks = ghJson([
      'pr',
      'checks',
      String(prNumber),
      '--json',
      'name,bucket,state,description,link,workflow,completedAt',
    ]);

    const sonar = Array.isArray(checks)
      ? checks.find((c) => /sonarqube/i.test(c.name || '') || /sonar/i.test(c.workflow || ''))
      : null;

    if (!sonar) {
      await wait(pollIntervalMs);
      continue;
    }

    // bucket roughly: pass|fail|pending|skipping|cancel
    const bucket = sonar.bucket;
    if (bucket && bucket !== 'pending') {
      return sonar;
    }

    await wait(pollIntervalMs);
  }

  throw new Error(`timed out waiting for SonarQube check to complete on PR #${prNumber}`);
}

function safeNum(x) {
  return typeof x === 'number' && Number.isFinite(x) ? x : undefined;
}

function speedupFromProof(proof) {
  const o = safeNum(proof?.original?.median_ms);
  const f = safeNum(proof?.fixed?.median_ms);
  if (o === undefined || f === undefined || f === 0) return undefined;
  return o / f;
}

function buildPrTitleFromProof(proof, queryName) {
  const speedup = speedupFromProof(proof);
  const speedupTxt = speedup === undefined ? 'unknown' : `${speedup.toFixed(2)}x`;
  return `Speed up ${queryName}: ${speedupTxt} faster`;
}

function formatPrBodyFromProof(proof, queryName) {
  const origMedian = safeNum(proof?.original?.median_ms);
  const fixedMedian = safeNum(proof?.fixed?.median_ms);
  const speedup = speedupFromProof(proof);
  const rowsMatch = proof?.rowsMatch === true;

  const speedupTxt = speedup === undefined ? 'n/a' : `${speedup.toFixed(2)}x`;

  return [
    `## Performance proof for \`${queryName}\``,
    '',
    `Fixer branch: ${proof?.fixerBranch ?? 'n/a'}`,
    '',
    '### Median timings (ms; 3 runs)',
    `- Original median_ms: ${origMedian === undefined ? 'n/a' : origMedian}`,
    `- Fixed median_ms: ${fixedMedian === undefined ? 'n/a' : fixedMedian}`,
    `- Speedup: ${speedupTxt}`,
    '',
    '### Row correctness',
    `- Rows match (sorted by first column + stringified): ${rowsMatch ? 'yes' : 'no'}`,
  ].join('\n');
}

function writeBodyToTempFile(body) {
  const file = path.join(
    os.tmpdir(),
    `querynight-pr-body-${Date.now()}-${Math.random().toString(16).slice(2)}.md`,
  );
  fs.writeFileSync(file, body ?? 'n/a', 'utf8');
  return file;
}

export function createPrAgent({ repoRoot, queryPrefix }) {
  return {
    name: 'pr',
    duty: 'Create a draft PR for a passing proof, poll SonarQube check, retry once on failure, and close if still failing.',
    main: async (_ctx) => {
      const repoRootAbs = path.resolve(repoRoot);

      try {
        const queryName = resolveQueryNamePrefix({ queryPrefix });
        const proofPath = path.resolve('artifacts', `proof-${safeFileName(queryName)}.json`);
        if (!fs.existsSync(proofPath)) {
          return { status: 'failed', step: 'load_proof', error: `missing proof file: ${proofPath}` };
        }

        const proof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
        if (!proof.pass) {
          return {
            status: 'rejected',
            step: 'proof_gate',
            error: `proof did not pass for ${queryName}; refusing to open PR`,
          };
        }

        const fixerBranch = sanitizeBranchName(proof.fixerBranch);

        // 1) Ensure branch exists on origin (push only if missing).
        let branchExistsOnOrigin = false;
        try {
          const ls = git(['-C', repoRootAbs, 'ls-remote', '--heads', 'origin', fixerBranch], 'git ls-remote');
          branchExistsOnOrigin = !!(ls && ls.trim());
        } catch {
          branchExistsOnOrigin = false;
        }

        if (!branchExistsOnOrigin) {
          try {
            git(
              ['-C', repoRootAbs, 'push', '--set-upstream', 'origin', fixerBranch],
              'git push',
            );
          } catch (e) {
            return { status: 'failed', step: 'push_branch', error: String(e) };
          }
        }

        // 2) If PR already exists for this head branch, reuse it.
        let existingPr = null;
        try {
          const prs = ghJson(
            ['pr', 'list', '--head', fixerBranch, '--state', 'all', '--json', 'number,url'],
            'gh pr list',
          );
          if (Array.isArray(prs) && prs.length > 0) {
            existingPr = prs[0];
          }
        } catch (e) {
          // If list fails, fall back to create.
          existingPr = null;
        }

        let prUrl = existingPr?.url;
        let prNumber = existingPr?.number;

        if (!prNumber) {
          const prCreateBody = formatPrBodyFromProof({ ...proof, query: queryName }, queryName);
          const prTitle = buildPrTitleFromProof(proof, queryName);
          const prBodyFile = writeBodyToTempFile(prCreateBody);

          try {
            const out = gh(
              [
                'pr',
                'create',
                '--draft',
                '--base',
                'main',
                '--head',
                fixerBranch,
                '--title',
                prTitle,
                '--body-file',
                prBodyFile,
              ],
              'gh pr create',
            );
            prUrl = out.trim().split(/\r?\n/).pop();
            prNumber = parsePrNumberFromUrl(prUrl);
          } catch (e) {
            return { status: 'failed', step: 'pr_create', error: String(e) };
          }
        }

        // Poll SonarQube Cloud check.
        const sonarResult = await waitForSonarCheck({ prNumber });

      const sonarPassed = (sonarResult.bucket === 'pass') || /pass/i.test(sonarResult.state || '');

      if (sonarPassed) {
        try {
          gh(['pr', 'ready', String(prNumber)], 'gh pr ready');
        } catch (e) {
          return { status: 'failed', step: 'pr_ready', prUrl, error: String(e), prNumber };
        }
        return {
          status: 'success',
          step: 'sonar_ready',
          query: queryName,
          prNumber,
          prUrl,
          fixerBranch,
          sonar: sonarResult,
          action: 'marked_ready',
        };
      }

      // Failure path: retry once.
      // Note: provide Sonar's issues back to Fixer.
      // We do NOT modify existing proof file; this agent just performs the workflow.
      const extraPrompt = `SonarQube Cloud Quality Gate failed for this PR. Issues summary (from gh pr checks):\n${sonarIssues}\n\nPlease revise the SQL to address the Sonar findings. Preserve identical rows and deterministic ORDER BY.`;

      // Create a new fixer branch and commit changes.
      // Note: fixer agent itself writes commits and creates a new branch.
      // We run it via ctx.exec? We avoid models here; but since omega-core agent requires harness, we use direct node scripts.
      // For simplicity and determinism, use the existing npm scripts: `npm run fix -- <queryPrefix>` then `npm run prove -- <newBranch>`.
      // However we need the actual branch name. We'll call the fixer agent logic by running node directly.

      // Run fixer again: capture its printed output (branch name + diff). We'll parse the first line as branch.
      const fixerOut = execFileSync(
        'npm',
        ['run', 'fix', '--', queryPrefix],
        {
          cwd: repoRootAbs,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: safeEnv({ FIXER_EXTRA_PROMPT: extraPrompt }),
        },
      );

      const lines = fixerOut.split(/\r?\n/).filter(Boolean);
      const newBranch = lines[0]?.trim();
      if (!newBranch) {
        throw new Error(`could not parse fixer branch from output: ${fixerOut}`);
      }

      // Run prover on new branch.
      const proofOut = execFileSync('npm', ['run', 'prove', '--', newBranch], {
        cwd: repoRootAbs,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: safeEnv(),
      });

      const proofValue = JSON.parse(proofOut.trim().split(/\r?\n/).pop());
      if (!proofValue.pass) {
        // Still fails: close the PR with a comment.
          gh(['pr', 'comment', String(prNumber), '--body', `SonarQube check failed again after retry. Closing.\n\nSonar summary:\n${sonarIssues}`]);
        gh(['pr', 'close', String(prNumber), '--comment', 'SonarQube still failing after one retry.']);
        return {
          query: queryName,
          prNumber,
          fixerBranch,
          action: 'closed_after_retry_failure',
          sonar: sonarResult,
          retryBranch: newBranch,
        };
      }

      // Passed after retry: close the old PR and create a new draft PR.
      gh(['pr', 'close', String(prNumber), '--comment', 'SonarQube failed initially; retry produced a new passing fix. See the new PR.']);

      execFileSync('git', ['-C', repoRootAbs, 'push', '--set-upstream', 'origin', newBranch], {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        env: safeEnv(),
      });

      const retryProofPath = path.resolve('artifacts', `proof-${safeFileName(queryName)}.json`);
      const retryProof = fs.existsSync(retryProofPath)
        ? JSON.parse(fs.readFileSync(retryProofPath, 'utf8'))
        : proofValue;
      const retryBody = formatPrBodyFromProof({ ...retryProof, query: queryName }, queryName);
      const retryTitle = buildPrTitleFromProof(retryProof, queryName);
      const retryBodyFile = writeBodyToTempFile(retryBody);

      const out2 = gh(
        [
          'pr',
          'create',
          '--draft',
          '--base',
          'main',
          '--head',
          newBranch,
          '--title',
          retryTitle,
          '--body-file',
          retryBodyFile,
        ],
        'gh pr create retry',
      );

      const prUrl2 = out2.trim().split(/\r?\n/).pop();
      const prNumber2 = parsePrNumberFromUrl(prUrl2);

      const sonar2 = await waitForSonarCheck({ prNumber: prNumber2 });
      if ((sonar2.bucket === 'pass') || /pass/i.test(sonar2.state || '')) {
        gh(['pr', 'ready', String(prNumber2)]);
        return {
          query: queryName,
          prNumber: prNumber2,
          fixerBranch: newBranch,
          sonar: sonar2,
          action: 'marked_ready_after_retry',
        };
      }

      gh(['pr', 'comment', String(prNumber2), '--body', `SonarQube still failing after retry. Closing.`]);
      gh(['pr', 'close', String(prNumber2), '--comment', 'SonarQube still failing after one retry.']);
      return {
        query: queryName,
        prNumber: prNumber2,
        fixerBranch: newBranch,
        action: 'closed_after_retry_sonar_failure',
        sonar: sonar2,
      };
      } catch (e) {
        return { status: 'failed', step: 'main', prUrl: undefined, error: String(e), queryPrefix };
      }
    },
  };
}
