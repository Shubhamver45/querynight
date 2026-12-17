import dotenv from 'dotenv';
dotenv.config();

import { defineHarness } from '@future-agi/omega-core/harness-os-sdk';
import { createWatcherAgent } from './agents/watcher.js';
import { createDoctorAgent } from './agents/doctor.js';
import { promises as fs } from 'fs';
import path from 'path';

function nowIso() {
  return new Date().toISOString();
}

function runIdFromNow() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function main() {
  const runId = runIdFromNow();

  const runsDir = path.resolve('runs', runId);
  const artifactsDir = path.resolve('artifacts', runId);
  await fs.mkdir(runsDir, { recursive: true });
  await fs.mkdir(artifactsDir, { recursive: true });

  const harnessDef = defineHarness({ name: 'querynight-diagnose' });
  const harness = await harnessDef.start();

  try {
    const watcherDef = createWatcherAgent({ runId });
    const doctorDef = createDoctorAgent({ runId });

    const watcher = harness.defineAgentProcess(watcherDef);
    const watcherResult = await watcher.start();

    const doctor = harness.defineAgentProcess(doctorDef);
    const doctorResult = await doctor.start();

    const watcherJson = JSON.parse(await fs.readFile(path.join(runsDir, 'watcher.json'), 'utf8'));

    console.log(JSON.stringify({
      runId,
      ts: nowIso(),
      slowQueries: watcherJson.slowQueries,
      doctor: doctorResult.value,
      artifactsDir,
    }, null, 2));
  } finally {
    await harness.stop();
  }
}

await main();
