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

    const v = result?.value;
    const out =
      v && typeof v === 'object'
        ? v
        : {
            status: 'failed',
            step: 'runner',
            error: result?.error ? String(result.error) : 'no_value',
            recordStatus: result?.record?.status,
            queryPrefix,
          };

    process.stdout.write(JSON.stringify(out, null, 2));
  } catch (e) {
    // Fail-closed: always emit valid JSON.
    process.stdout.write(
      JSON.stringify(
        { status: 'failed', step: 'runner', error: String(e), queryPrefix },
        null,
        2,
      ),
    );
  } finally {
    await harness.stop();
  }
}

await main();
