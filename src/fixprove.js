import { defineHarness } from '@future-agi/omega-core/harness-os-sdk';
import { createFixerAgent } from './agents/fixer.js';
import { createProverAgent } from './agents/prover.js';

import { execFileSync } from 'child_process';

const SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
function safeEnv(extraEnv = {}) {
  return {
    ...process.env,
    PATH: SAFE_PATH,
    ...extraEnv,
  };
}

import { promises as fs } from 'fs';
import path from 'path';

function nowIsoCompact() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function medianStr(x) {
  if (!x || typeof x !== 'number' || Number.isNaN(x)) return undefined;
  return Math.round(x);
}

function gitShow(repoRootAbs, rev, filePathRel) {
  return execFileSync('git', ['-C', repoRootAbs, 'show', `${rev}:${filePathRel}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: safeEnv(),
  });
}

function buildExtraPromptFromProverFailure({ repoRootAbs, queryName, proverValue }) {
  if (!proverValue) return '';

  const err = proverValue.error ? String(proverValue.error) : undefined;
  const origTimes = proverValue.original?.times_ms;
  const fixedTimes = proverValue.fixed?.times_ms;
  const originalMedian = medianStr(proverValue.original?.median_ms);
  const fixedMedian = medianStr(proverValue.fixed?.median_ms);

  const speedup =
    typeof proverValue.original?.median_ms === 'number' &&
    typeof proverValue.fixed?.median_ms === 'number' &&
    proverValue.fixed?.median_ms > 0
      ? proverValue.original.median_ms / proverValue.fixed.median_ms
      : undefined;

  let previousSql = undefined;
  try {
    const lastFixerBranch = proverValue.fixerBranch;
    if (typeof lastFixerBranch === 'string') {
      previousSql = gitShow(
        repoRootAbs,
        lastFixerBranch,
        `src/queries/${queryName}.sql`,
      );
    }
  } catch {
    // Best-effort only.
  }

  const parts = [];
  if (err) parts.push(`Prover error: ${err}`);
  if (previousSql) {
    parts.push('Previous attempt SQL (for reference; keep rows and ORDER identical):');
    parts.push(previousSql.trim() + '\n');
  }
  if (origTimes) parts.push(`Previous attempt original times_ms: ${JSON.stringify(origTimes)}`);
  if (fixedTimes) parts.push(`Previous attempt fixed times_ms: ${JSON.stringify(fixedTimes)}`);

  if (originalMedian !== undefined) parts.push(`Original median_ms: ${originalMedian}`);
  if (fixedMedian !== undefined) parts.push(`Fixed median_ms: ${fixedMedian}`);
  if (speedup !== undefined) {
    parts.push(`Last attempt was only ${speedup.toFixed(2)}x faster. Add indexes or restructure further (without lowering the 2x gate).`);
  } else {
    parts.push('Last attempt did not meet the 2x speedup gate. Add indexes or restructure further (without lowering the 2x gate).');
  }

  return parts.join('\n');
}

function runIdFromNow() {
  return nowIsoCompact();
}

async function main() {
  const queryPrefix = process.argv[2];
  if (!queryPrefix) {
    console.error('Usage: npm run fixprove -- <queryNamePrefix>');
    process.exit(1);
  }

  const repoRoot = process.cwd();
  const runId = runIdFromNow();
  const runsDir = path.resolve('runs', runId);
  await fs.mkdir(runsDir, { recursive: true });

  const maxRetries = 2;
  const totalAttempts = 1 + maxRetries;

  const harnessDef = defineHarness({ name: 'querynight-fixprove' });
  const harness = await harnessDef.start();

  try {
    let lastProverValue = null;
    const queryName = queryPrefix; // will resolve inside fixer/prover by exact file name

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      const attemptDir = path.join(runsDir, `attempt-${attempt}`);
      await fs.mkdir(attemptDir, { recursive: true });

      const extraPrompt =
        attempt === 1
          ? ''
          : buildExtraPromptFromProverFailure({
              repoRootAbs: repoRoot,
              queryName: lastProverValue?.query || queryPrefix,
              proverValue: lastProverValue,
            });

      const fixerProc = harness.defineAgentProcess(
        createFixerAgent({ repoRoot, queryPrefix, extraPrompt }),
      );
      const fixerResult = await fixerProc.start();

      const fixerValue = fixerResult.value;
      if (!fixerValue || typeof fixerValue.branchName !== 'string') {
        const record = {
          attempt,
          stage: 'fixer',
          status: fixerResult.record?.status,
          error: fixerResult.error ? String(fixerResult.error) : undefined,
        };
        await fs.writeFile(
          path.join(attemptDir, 'result.json'),
          JSON.stringify(record, null, 2),
          'utf8',
        );
        process.stdout.write(JSON.stringify(record, null, 2) + '\n');
        return;
      }

      const proverProc = harness.defineAgentProcess(
        createProverAgent({ repoRoot, fixerBranch: fixerValue.branchName }),
      );
      const proverResult = await proverProc.start();
      const proverValue = proverResult.value;
      lastProverValue = proverValue;

      const attemptResult = {
        attempt,
        fixer: {
          branchName: fixerValue.branchName,
          queryName: fixerValue.queryName,
          diagnosisRunId: fixerValue.diagnosisRunId,
        },
        prover: proverValue,
      };

      await fs.writeFile(
        path.join(attemptDir, 'result.json'),
        JSON.stringify(attemptResult, null, 2),
        'utf8',
      );

      process.stdout.write(JSON.stringify(attemptResult, null, 2) + '\n');

      if (proverValue?.pass) {
        return;
      }

      // Continue if prover failed and retries remain.
    }
  } finally {
    await harness.stop();
  }
}

await main();
