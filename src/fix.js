import dotenv from 'dotenv';
dotenv.config();

import { defineHarness } from '@future-agi/omega-core/harness-os-sdk';
import { createFixerAgent } from './agents/fixer.js';

function usage() {
  console.error('Usage: npm run fix -- <queryNamePrefix>');
  process.exit(1);
}

const queryPrefix = process.argv[2];
if (!queryPrefix) usage();

const repoRoot = process.cwd();

async function main() {
  const harnessDef = defineHarness({ name: 'querynight-fix' });
  const harness = await harnessDef.start();
  try {
    const extraPrompt = process.env.FIXER_EXTRA_PROMPT || '';
    const fixer = harness.defineAgentProcess(
      createFixerAgent({ repoRoot, queryPrefix, extraPrompt }),
    );
    const result = await fixer.start();
    const v = result.value;
    if (!v || typeof v.branchName !== 'string' || typeof v.diff !== 'string') {
      const status = result?.record?.status;
      const error = result?.error ? String(result.error) : 'no_error';
      throw new Error(`fixer failed: status=${status} error=${error}`);
    }

    // Requirement: show only branch name and diff.
    process.stdout.write(`${v.branchName}\n`);
    process.stdout.write(v.diff);
  } finally {
    await harness.stop();
  }
}

await main();
