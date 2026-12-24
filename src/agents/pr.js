import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { GH, GIT, requireBinary } from '../bin-paths.js';
import { FAILURE_CATEGORIES, assertSonarResult } from '../contracts.js';
import { formatSonarFeedbackForTirion, pollPrSonarCheck } from '../sonar-client.js';
import { createFixerAgent, sanitizeBranchName } from './fixer.js';
import { createProverAgent } from './prover.js';

function resolveQueryNamePrefix({ queryPrefix }) {
  const queriesDir = path.resolve('src/queries');
  const entries = fs.readdirSync(queriesDir);
  const candidates = entries
    .filter((f) => f.toLowerCase().endsWith('.sql'))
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
  return String(s).replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function parsePrNumberFromUrl(url) {
  const m = String(url ?? '').match(/\/pull\/(\d+)/);
  if (!m) throw new Error(`could not parse PR number from url: ${url}`);
  return Number(m[1]);
}

function ghJson(args) {
  const bin = requireBinary(GH, 'gh', 'QN_GH');
  const out = execFileSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out && out.trim() ? JSON.parse(out) : null;
}

function gh(args) {
  const bin = requireBinary(GH, 'gh', 'QN_GH');
  return execFileSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function git(args, cwd) {
  return execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function getBranchSha(repoRootAbs, branchName) {
  return git(['rev-parse', branchName], repoRootAbs).trim();
}

export function findExistingPrForQuery({ prs = [], fixerBranch, queryName }) {
  const fb = String(fixerBranch ?? '');
  const exact = prs.find((pr) => String(pr?.headRefName ?? '') === fb);
  if (exact) return exact;
  return prs.find((pr) => String(pr?.headRefName ?? '').startsWith(`fixer/${queryName}-`)) ?? null;
}

function formatPrBodyFromProof(proof, queryName, extraNotes = []) {
  const origMedian = proof?.original?.median_ms;
  const fixedMedian = proof?.fixed?.median_ms;
  const speedup =
    typeof origMedian === 'number' && typeof fixedMedian === 'number' && fixedMedian > 0
      ? `${(origMedian / fixedMedian).toFixed(2)}x`
      : 'n/a';

  return [
    `## QueryNight Performance Proof: \`${queryName}\``,
    '',
    `- **Fixer branch:** \`${proof?.fixerBranch ?? 'n/a'}\``,
    `- **Original median (ms):** ${origMedian ?? 'n/a'}`,
    `- **Fixed median (ms):** ${fixedMedian ?? 'n/a'}`,
    `- **Speedup:** **${speedup}**`,
    `- **Rows match (NULL-safe / ORDER BY checked):** ${proof?.rowsMatch === true ? 'yes' : 'no'}`,
    `- **Rollback verified:** ${proof?.rollbackVerified === null || proof?.rollbackVerified === undefined ? 'n/a' : String(proof.rollbackVerified)}`,
    ...(extraNotes.length ? ['', '### Verification Notes', ...extraNotes] : []),
    '',
    '> Draft PR opened autonomously by QueryNight. Never auto-merged.',
  ].join('\n');
}

function withTempBodyFile(body, fn) {
  const file = path.join(os.tmpdir(), `querynight-pr-body-${Date.now()}-${Math.random().toString(16).slice(2)}.md`);
  fs.writeFileSync(file, body ?? 'n/a', 'utf8');
  try {
    return fn(file);
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

export function createPrAgent({
  repoRoot = process.cwd(),
  queryPrefix,
  runId = 'ad-hoc',
  cycleId = 'cycle-1',
  maxSonarRetries = Number(process.env.QN_SONAR_MAX_RETRIES || 2),
  sonarPollFn = pollPrSonarCheck,
} = {}) {
  return {
    name: 'pr',
    duty: 'Open a non-duplicate draft PR for a proven optimization, poll SonarQube Cloud up to 2 retries, and never auto-merge.',
    main: async (ctx) => {
      const repoRootAbs = path.resolve(repoRoot);

      try {
        const queryName = resolveQueryNamePrefix({ queryPrefix });
        const proofPath = path.resolve('artifacts', `proof-${safeFileName(queryName)}.json`);
        if (!fs.existsSync(proofPath)) {
          return { status: 'failed', step: 'load_proof', error: `missing proof file: ${proofPath}` };
        }

        let currentProof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
        if (!currentProof.pass) {
          return {
            status: 'rejected',
            step: 'proof_gate',
            errorCategory: FAILURE_CATEGORIES.OPTIMIZATION_REJECTED,
            error: `proof did not pass for ${queryName}; refusing to open PR`,
          };
        }

        // Verify gh authentication before mutating remote/PR state
        try {
          gh(['auth', 'status']);
        } catch (authErr) {
          return {
            status: 'failed',
            step: 'gh_auth',
            errorCategory: FAILURE_CATEGORIES.EXTERNAL_AUTH_UNAVAILABLE,
            error: `GitHub CLI unauthenticated/unavailable: ${authErr.message}`,
            query: queryName,
          };
        }

        let activeBranch = sanitizeBranchName(currentProof.fixerBranch);
        let activePrNumber = null;
        let activePrUrl = null;
        let retryAttempt = 0;

        while (true) {
          const headSha = getBranchSha(repoRootAbs, activeBranch);
          const remoteHeads = git(['ls-remote', '--heads', 'origin', activeBranch], repoRootAbs);
          if (!remoteHeads.trim()) {
            git(['push', '--set-upstream', 'origin', activeBranch], repoRootAbs);
          }

          const existingPrs = ghJson(
            ['pr', 'list', '--state', 'all', '--json', 'number,url,state,isDraft,headRefName', '--limit', '100'],
          );
          const existingPr = findExistingPrForQuery({
            prs: existingPrs ?? [],
            fixerBranch: activeBranch,
            queryName,
          });

          if (existingPr && String(existingPr.state).toUpperCase() === 'OPEN') {
            activePrNumber = existingPr.number;
            activePrUrl = existingPr.url;
          } else if (!activePrNumber) {
            const origM = currentProof?.original?.median_ms;
            const fixedM = currentProof?.fixed?.median_ms;
            const speedupTxt =
              typeof origM === 'number' && typeof fixedM === 'number' && fixedM > 0
                ? `${(origM / fixedM).toFixed(2)}x`
                : 'verified';
            const title = `Speed up ${queryName}: ${speedupTxt} faster`;
            const body = formatPrBodyFromProof(currentProof, queryName);
            const out = withTempBodyFile(body, (bodyFile) =>
              gh([
                'pr',
                'create',
                '--draft',
                '--base',
                'main',
                '--head',
                activeBranch,
                '--title',
                title,
                '--body-file',
                bodyFile,
              ]),
            );
            activePrUrl = out.trim().split(/\r?\n/).pop();
            activePrNumber = parsePrNumberFromUrl(activePrUrl);
          }

          const sonarResult = assertSonarResult(
            await sonarPollFn({
              prNumber: activePrNumber,
              expectedSha: headSha,
            }),
          );

          if (sonarResult.timedOut) {
            return {
              status: 'failed',
              step: 'check_timed_out',
              query: queryName,
              prNumber: activePrNumber,
              prUrl: activePrUrl,
              fixerBranch: activeBranch,
              action: 'check_timed_out',
              sonar: sonarResult,
              error: 'SonarQube check timed out',
            };
          }

          if (sonarResult.passed) {
            gh(['pr', 'ready', String(activePrNumber)]);
            return {
              status: 'success',
              step: retryAttempt > 0 ? 'sonar_ready_after_retry' : 'sonar_ready',
              query: queryName,
              prNumber: activePrNumber,
              prUrl: activePrUrl,
              fixerBranch: activeBranch,
              commitSha: headSha,
              sonar: sonarResult,
              action: retryAttempt > 0 ? 'marked_ready_after_retry' : 'marked_ready',
            };
          }

          if (retryAttempt >= maxSonarRetries) {
            const feedback = formatSonarFeedbackForTirion({
              gateResult: sonarResult.gateResult,
              issues: sonarResult.issues,
            });
            gh([
              'pr',
              'close',
              String(activePrNumber),
              '--comment',
              `SonarQube Quality Gate still failing after ${retryAttempt} retries:\n${feedback}`,
            ]);
            return {
              status: 'failed',
              step: 'sonar_gate_failed',
              errorCategory: FAILURE_CATEGORIES.SONAR_GATE_FAILED,
              query: queryName,
              prNumber: activePrNumber,
              prUrl: activePrUrl,
              fixerBranch: activeBranch,
              action: 'closed_after_retry_failure',
              sonar: sonarResult,
            };
          }

          // Bounded Sonar remediation loop -> hand issues directly back to Fixer + Prover
          retryAttempt += 1;
          const sonarFeedback = formatSonarFeedbackForTirion({
            gateResult: sonarResult.gateResult,
            issues: sonarResult.issues,
          });
          const retryPrompt = [
            `SonarQube Cloud Quality Gate failed on PR #${activePrNumber} (retry ${retryAttempt}/${maxSonarRetries}).`,
            `Findings to fix:`,
            sonarFeedback,
          ].join('\n');

          const fixerRes = await createFixerAgent({
            repoRoot: repoRootAbs,
            queryPrefix: queryName,
            extraPrompt: retryPrompt,
            runId,
            cycleId,
            attempt: 100 + retryAttempt,
          }).main(ctx);

          if (fixerRes.status === 'failed' || !fixerRes.branchName) {
            gh([
              'pr',
              'close',
              String(activePrNumber),
              '--comment',
              `Closing draft PR: Tirion Sonar remediation retry ${retryAttempt} failed (${fixerRes.error}).`,
            ]);
            return {
              status: 'failed',
              step: 'sonar_remediation_fixer_failed',
              query: queryName,
              prNumber: activePrNumber,
              fixerBranch: activeBranch,
              error: fixerRes.error,
              sonar: sonarResult,
            };
          }

          const proverRes = await createProverAgent({
            repoRoot: repoRootAbs,
            fixerBranch: fixerRes.branchName,
          }).main(ctx);

          if (!proverRes.pass) {
            gh([
              'pr',
              'close',
              String(activePrNumber),
              '--comment',
              `Closing draft PR: retry ${retryAttempt} failed Prover validation (${proverRes.error}).`,
            ]);
            return {
              status: 'failed',
              step: 'sonar_remediation_prover_failed',
              query: queryName,
              prNumber: activePrNumber,
              fixerBranch: fixerRes.branchName,
              error: proverRes.error,
              sonar: sonarResult,
            };
          }

          // Close superseded PR before opening replacement on new fixer branch
          gh([
            'pr',
            'close',
            String(activePrNumber),
            '--comment',
            `Superseded by retry ${retryAttempt} branch \`${fixerRes.branchName}\`.`,
          ]);
          activeBranch = fixerRes.branchName;
          activePrNumber = null;
          activePrUrl = null;
          currentProof = proverRes;
        }
      } catch (e) {
        return {
          status: 'failed',
          step: 'main',
          error: e instanceof Error ? e.message : String(e),
          queryPrefix,
        };
      }
    },
  };
}
