import { defineHarness } from '@future-agi/omega-core/harness-os-sdk';
import { createFixerAgent } from './agents/fixer.js';
import { createProverAgent } from './agents/prover.js';

import { promises as fs } from 'fs';
import path from 'path';

function nowIsoCompact() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function medianStr(x) {
  if (!x || typeof x !== 'number' || Number.isNaN(x)) return undefined;
  return Math.round(x);
}

function buildExtraPromptFromProverFailure(proverValue) {
  if (!proverValue) return '';

  const err = proverValue.error ? String(proverValue.error) : undefined;
  const orig = proverValue.original?.median_ms;
  const fixed = proverValue.fixed?.median_ms;

  const originalMedian = medianStr(orig);
  const fixedMedian = medianStr(fixed);

  const parts = [];
  if (err) parts.push(`Prover error: ${err}`);
  if (originalMedian !== undefined)
    parts.push(`Original median_ms: ${originalMedian}`);
  if (fixedMedian !== undefined) parts.push(`Fixed median_ms: ${fixedMedian}`);

  return parts.length ? parts.join('\n') : '';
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

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      const attemptDir = path.join(runsDir, `attempt-${attempt}`);
      await fs.mkdir(attemptDir, { recursive: true });

      const extraPrompt =
        attempt === 1
          ? ''
          : buildExtraPromptFromProverFailure(lastProverValue);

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
