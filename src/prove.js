import dotenv from 'dotenv';
dotenv.config();

import { defineHarness } from '@future-agi/omega-core/harness-os-sdk';
import { createProverAgent } from './agents/prover.js';

function usage() {
  console.error('Usage: npm run prove -- <fixerBranch>');
  process.exit(1);
}

const fixerBranch = process.argv[2];
if (!fixerBranch) usage();

const repoRoot = process.cwd();

async function main() {
  const harnessDef = defineHarness({ name: 'querynight-prove' });
  const harness = await harnessDef.start();
  try {
    const prover = harness.defineAgentProcess(createProverAgent({ repoRoot, fixerBranch }));
    const result = await prover.start();

    const out = result?.value
      ? result.value
      : {
          pass: false,
          fixerBranch,
          error: result?.error ? String(result.error) : 'no_value',
          recordStatus: result?.record?.status,
        };

    // Show only the proof result.
    process.stdout.write(JSON.stringify(out, null, 2));
  } finally {
    await harness.stop();
  }
}

await main();
