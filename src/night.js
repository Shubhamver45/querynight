import { defineHarness, writeFileAtomicSync } from '@future-agi/omega-core';
import path from 'path';
import fs from 'fs';
import { setTimeout as sleep } from 'timers/promises';

import { createWatcherAgent } from './agents/watcher.js';
import { createDoctorAgent } from './agents/doctor.js';
import { createFixerAgent } from './agents/fixer.js';
import { createProverAgent } from './agents/prover.js';
import { createPrAgent } from './agents/pr.js';

const STATE_PATH = path.resolve('runs', 'state.json');

function nowIsoCompact() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function isoNow() {
  return new Date().toISOString();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function logLine(logPath, line) {
  ensureDir(path.dirname(logPath));
  fs.appendFileSync(logPath, `${isoNow()} ${line}\n`, 'utf8');
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('bad state');
    parsed.runs = parsed.runs ?? {};
    return parsed;
  } catch {
    return { activeRunId: undefined, runs: {} };
  }
}

function writeStateAtomic(state) {
  ensureDir(path.dirname(STATE_PATH));
  writeFileAtomicSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function resolveRunId({ state, argv }) {
  const idx = argv.indexOf('--run-id');
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
  if (state?.activeRunId && state.runs?.[state.activeRunId]) return state.activeRunId;
  return `night-${nowIsoCompact()}`;
}

function keyForStep({ queryName, step }) {
  return queryName ? `${queryName}:${step}` : step;
}

function getCycle(state, runId, cycleId) {
  const run = (state.runs[runId] = state.runs[runId] ?? { cycles: {} });
  const cycles = (run.cycles = run.cycles ?? {});
  return (cycles[cycleId] = cycles[cycleId] ?? { slowQueries: [], steps: {} });
}

function isStepDone({ state, runId, cycleId, queryName, step }) {
  const cycle = state?.runs?.[runId]?.cycles?.[cycleId];
  const steps = cycle?.steps;
  if (!steps) return false;
  const k = keyForStep({ queryName, step });
  return !!steps[k]?.completed;
}

function markStep({ state, runId, cycleId, queryName, step, value }) {
  const cycle = getCycle(state, runId, cycleId);
  const k = keyForStep({ queryName, step });
  cycle.steps[k] = { ...(value ?? {}), completed: true };
  writeStateAtomic(state);
}

function recordSlowQueries({ state, runId, cycleId, slowQueries }) {
  const cycle = getCycle(state, runId, cycleId);
  cycle.slowQueries = slowQueries;
  writeStateAtomic(state);
}

function isRateLimitError(err) {
  const s = String(err ?? '');
  return s.includes('429') || s.includes('503');
}

function retryBackoffMs(retryIdx) {
  return Math.min(300_000, 5_000 * 2 ** (retryIdx - 1));
}

function findResumeStep({ state, runId, cycleId }) {
  const cycle = state?.runs?.[runId]?.cycles?.[cycleId];
  if (!cycle) return undefined;

  const slowQueries = Array.isArray(cycle.slowQueries) ? cycle.slowQueries : [];
  if (!isStepDone({ state, runId, cycleId, step: 'watcher' })) return 'watcher';
  if (!isStepDone({ state, runId, cycleId, step: 'doctor' })) return 'doctor';

  for (const q of slowQueries) {
    if (isStepDone({ state, runId, cycleId, queryName: q, step: 'passed' })) continue;
    if (isStepDone({ state, runId, cycleId, queryName: q, step: 'given_up' })) continue;

    for (let attempt = 1; attempt <= 2; attempt++) {
      const fixerStep = `fixer#${attempt}`;
      const proverStep = `prover#${attempt}`;
      const prStep = `pr#${attempt}`;

      if (!isStepDone({ state, runId, cycleId, queryName: q, step: fixerStep })) return fixerStep;
      if (!isStepDone({ state, runId, cycleId, queryName: q, step: proverStep })) return proverStep;

      const proverEntry = cycle.steps[keyForStep({ queryName: q, step: proverStep })];
      const proverValue = proverEntry?.value;
      const proverPass = proverValue?.pass === true;
      if (proverPass && !isStepDone({ state, runId, cycleId, queryName: q, step: prStep })) return prStep;

      // If prover did not pass, try next attempt.
      if (!proverPass) continue;

      // prover passed but pr not done -> handled above.
    }
  }

  return undefined;
}

async function runNightStepAgent({ harness, agentName, agentProc, onStartLog, onDoneMark }) {
  logLine(onStartLog.logPath, onStartLog.line);
  const res = await agentProc.start();
  const value = res?.value;
  await onDoneMark(value);
  return value;
}

async function sleepWithHeartbeats({ ms, logPath, label }) {
  const tickMs = 60_000;
  const start = Date.now();
  while (Date.now() - start < ms) {
    const remaining = ms - (Date.now() - start);
    logLine(logPath, `WAIT ${label} ${Math.ceil(remaining / 1000)}s remaining`);
    const waitMs = Math.min(tickMs, remaining);
    await sleep(waitMs);
    logLine(logPath, `HEARTBEAT ${label}`);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const once = argv.includes('--once');

  const state = loadState();
  const runId = resolveRunId({ state, argv });
  state.activeRunId = runId;
  state.runs = state.runs ?? {};
  state.runs[runId] = state.runs[runId] ?? { cycles: {} };
  writeStateAtomic(state);

  const logPath = path.resolve('runs', `night-${runId}.log`);
  logLine(logPath, `START runId=${runId} once=${once}`);

  const harnessDef = defineHarness({ name: 'querynight-night' });
  const harness = await harnessDef.start();

  try {
    for (let cycleIndex = 1; ; cycleIndex++) {
      const cycleId = `cycle-${cycleIndex}`;
      // Ensure cycle exists.
      getCycle(state, runId, cycleId);

      const resumeStep = findResumeStep({ state, runId, cycleId });
      if (resumeStep) {
        const alreadyDidWatcher = isStepDone({ state, runId, cycleId, step: 'watcher' });
        const alreadyDidDoctor = isStepDone({ state, runId, cycleId, step: 'doctor' });
        if (alreadyDidWatcher && alreadyDidDoctor) {
          logLine(logPath, `RESUMED from ${resumeStep}`);
        }
      }

      logLine(logPath, `CYCLE ${cycleId} begin`);

      // Watcher
      if (!isStepDone({ state, runId, cycleId, step: 'watcher' })) {
        const watcherProc = harness.defineAgentProcess(createWatcherAgent({ runId }));
        const watcherValue = await watcherProc.start().then((r) => r.value);
        markStep({
          state,
          runId,
          cycleId,
          step: 'watcher',
          value: { watcherValue },
        });
        const slow = Array.isArray(watcherValue?.slowQueries)
          ? watcherValue.slowQueries.map((q) => q.name)
          : [];
        recordSlowQueries({ state, runId, cycleId, slowQueries: slow });
        logLine(logPath, `STEP watcher done slowQueries=${slow.length}`);
      }

      // Doctor
      if (!isStepDone({ state, runId, cycleId, step: 'doctor' })) {
        const doctorProc = harness.defineAgentProcess(createDoctorAgent({ runId }));
        const doctorValue = await doctorProc.start().then((r) => r.value);
        markStep({ state, runId, cycleId, step: 'doctor', value: { doctorValue } });
        logLine(logPath, `STEP doctor done`);
      }

      const cycle = state.runs[runId].cycles[cycleId];
      const slowQueries = Array.isArray(cycle.slowQueries) ? cycle.slowQueries : [];

      for (const queryName of slowQueries) {
        const passed = isStepDone({ state, runId, cycleId, queryName, step: 'passed' });
        const givenUp = isStepDone({ state, runId, cycleId, queryName, step: 'given_up' });
        if (passed || givenUp) {
          logLine(logPath, `SKIP query=${queryName} passed=${passed} givenUp=${givenUp}`);
          continue;
        }

        for (let attempt = 1; attempt <= 2; attempt++) {
          const fixerStep = `fixer#${attempt}`;
          const proverStep = `prover#${attempt}`;
          const prStep = `pr#${attempt}`;

          // If already passed, stop.
          if (isStepDone({ state, runId, cycleId, queryName, step: 'passed' })) break;
          if (isStepDone({ state, runId, cycleId, queryName, step: givenUp ? 'given_up' : 'given_up' })) {
            break;
          }

          if (!isStepDone({ state, runId, cycleId, queryName, step: fixerStep })) {
            let fixerSucceeded = false;
            let fixerErr;

            for (let fixerRetry = 1; fixerRetry <= 6; fixerRetry++) {
              try {
                logLine(
                  logPath,
                  `STEP fixer attempt=${attempt} retry=${fixerRetry} query=${queryName} start`,
                );
                const fixerProc = harness.defineAgentProcess(
                  createFixerAgent({ repoRoot: process.cwd(), queryPrefix: queryName }),
                );
                const fixerValue = await fixerProc.start().then((r) => r.value);
                const branchName = fixerValue?.branchName;

                markStep({
                  state,
                  runId,
                  cycleId,
                  queryName,
                  step: fixerStep,
                  value: { fixerValue, branchName },
                });
                fixerSucceeded = true;
                logLine(logPath, `STEP fixer done attempt=${attempt} query=${queryName} branch=${branchName}`);
                break;
              } catch (e) {
                fixerErr = e;
                if (isRateLimitError(e) && fixerRetry < 6) {
                  const backoffMs = retryBackoffMs(fixerRetry);
                  logLine(logPath, `RETRY rate-limited (429/503) waiting ${backoffMs}ms`);
                  await sleep(backoffMs);
                  continue;
                }
                logLine(logPath, `STEP fixer failed attempt=${attempt} query=${queryName}: ${String(e)}`);
                break;
              }
            }

            if (!fixerSucceeded) {
              markStep({
                state,
                runId,
                cycleId,
                queryName,
                step: fixerStep,
                value: { error: String(fixerErr ?? 'fixer_failed') },
              });
              // Try next attempt.
              continue;
            }
          }

          const fixerEntry = state.runs[runId].cycles[cycleId].steps[keyForStep({ queryName, step: fixerStep })];
          const branchName = fixerEntry?.value?.branchName;
          if (!branchName) continue;

          if (!isStepDone({ state, runId, cycleId, queryName, step: proverStep })) {
            logLine(logPath, `STEP prover attempt=${attempt} query=${queryName} start`);
            try {
              const proverProc = harness.defineAgentProcess(
                createProverAgent({ repoRoot: process.cwd(), fixerBranch: branchName }),
              );
              const proverValue = await proverProc.start().then((r) => r.value);
              markStep({
                state,
                runId,
                cycleId,
                queryName,
                step: proverStep,
                value: { proverValue },
              });
              logLine(logPath, `STEP prover done attempt=${attempt} pass=${proverValue?.pass}`);
            } catch (e) {
              markStep({
                state,
                runId,
                cycleId,
                queryName,
                step: proverStep,
                value: { error: String(e) },
              });
              logLine(logPath, `STEP prover failed attempt=${attempt} query=${queryName}: ${String(e)}`);
              continue;
            }
          }

          const proverEntry = state.runs[runId].cycles[cycleId].steps[keyForStep({ queryName, step: proverStep })];
          const proverValue = proverEntry?.value?.proverValue;
          if (!proverValue?.pass) {
            continue;
          }

          if (!isStepDone({ state, runId, cycleId, queryName, step: prStep })) {
            logLine(logPath, `STEP pr attempt=${attempt} query=${queryName} start`);
            try {
              const prProc = harness.defineAgentProcess(
                createPrAgent({ repoRoot: process.cwd(), queryPrefix: queryName }),
              );
              const prValue = await prProc.start().then((r) => r.value);
              markStep({ state, runId, cycleId, queryName, step: prStep, value: { prValue } });
              logLine(logPath, `STEP pr done attempt=${attempt} status=${prValue?.status}`);

              if (prValue?.status === 'success') {
                markStep({ state, runId, cycleId, queryName, step: 'passed', value: {} });
                logLine(logPath, `QUERY passed query=${queryName}`);
              }
            } catch (e) {
              markStep({
                state,
                runId,
                cycleId,
                queryName,
                step: prStep,
                value: { error: String(e) },
              });
              logLine(logPath, `STEP pr failed attempt=${attempt} query=${queryName}: ${String(e)}`);
            }
          }

          const passedNow = isStepDone({ state, runId, cycleId, queryName, step: 'passed' });
          if (passedNow) break;

          if (attempt === 2) {
            markStep({ state, runId, cycleId, queryName, step: 'given_up', value: {} });
            logLine(logPath, `QUERY given_up query=${queryName}`);
          }
        }
      }

      if (once) break;

      logLine(logPath, `CYCLE ${cycleId} wait 20 minutes`);
      await sleepWithHeartbeats({ ms: 20 * 60 * 1000, logPath, label: cycleId });
    }
  } finally {
    await harness.stop();
    logLine(logPath, `END runId=${runId}`);
  }
}

await main();
