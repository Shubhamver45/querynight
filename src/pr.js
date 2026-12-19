import dotenv from 'dotenv';
dotenv.config();

import { defineHarness } from '@future-agi/omega-core/harness-os-sdk';
import { createPrAgent } from './agents/pr.js';

function usage() {
  console.error('Usage: npm run pr -- <queryNamePrefix>');
  process.exit(1);
}

const queryPrefix = process.argv[2];
if (!queryPrefix) usage();

const repoRoot = process.cwd();

async function main() {
  const harnessDef = defineHarness({ name: 'querynight-pr' });
  const harness = await harnessDef.start();
  try {
    const pr = harness.defineAgentProcess(createPrAgent({ repoRoot, queryPrefix }));
    const result = await pr.start();
    process.stdout.write(JSON.stringify(result.value, null, 2));
  } finally {
    await harness.stop();
  }
}

await main();
