import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';
import { setTimeout as sleep } from 'timers/promises';

import { defineHarness, writeFileAtomicSync } from '@future-agi/omega-core';

import { GIT, GH } from './bin-paths.js';

import { createWatcherAgent } from './agents/watcher.js';
import { createDoctorAgent } from './agents/doctor.js';
import { createFixerAgent } from './agents/fixer.js';
import { createProverAgent } from './agents/prover.js';
import { createPrAgent } from './agents/pr.js';

const STATE_PATH = path.resolve('runs', 'state.json');

function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function isoNow() {
  return new Date().toISOString();
}

function runIdFromArgs(argv, existingState) {
  const idx = argv.indexOf('--run-id');
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
  if (existingState?.activeRunId) return existingState.activeRunId;
  return `night-${new Date().toISOString().replace(/[:.]/g, '-')}`;
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('bad');
    parsed.runs = parsed.runs ?? {};
    return parsed;
  } catch {
    return { activeRunId: undefined, runs: {} };
  }
}

function writeStateAtomic(state) {
  ensureDirSync(path.dirname(STATE_PATH));
  writeFileAtomicSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function logStep(logPath, line) {
  ensureDirSync(path.dirname(logPath));
  fs.appendFileSync(logPath, `${isoNow()} ${line}\n`, 'utf8');
}

function safeJsonParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function isRateLimitError(err) {
  const s = String(err ?? '');
  return s.includes('429') || s.includes('503');
}

function backoffMs(retryIdx) {
  // retryIdx starts at 1
  return Math.min(300_000, 5_000 * 2 ** (retryIdx - 1));
}

function speedupFromProverValue(proverValue) {
  const o = proverValue?.original?.median_ms;
  const f = proverValue?.fixed?.median_ms;
  if (typeof o !== 'number' || typeof f !== 'number' || !Number.isFinite(o) || !Number.isFinite(f) || f <= 0) {
    return undefined;
  }
  return o / f;
}

function stepKey({ queryName, step }) {
  if (!queryName) return step;
  return `${queryName}::${step}`;
}

function ensureRun(state, runId) {
  const run = (state.runs[runId] = state.runs[runId] ?? { cycles: {} });
  return run;
}

function ensureCycle(state, runId, cycleId) {
  const run = ensureRun(state, runId);
  const cycle = (run.cycles[cycleId] = run.cycles[cycleId] ?? { slowQueries: undefined, steps: {} });
  return cycle;
}

function stepDone({ state, runId, cycleId, queryName, step }) {
  const cycle = state?.runs?.[runId]?.cycles?.[cycleId];
  if (!cycle?.steps) return false;
  const k = stepKey({ queryName, step });
  return !!cycle.steps[k]?.completed;
}

function markStep({ state, runId, cycleId, queryName, step, value }) {
  const cycle = ensureCycle(state, runId, cycleId);
  const k = stepKey({ queryName, step });
  cycle.steps[k] = { completed: true, value: value ?? {} };
  writeStateAtomic(state);
}

function getStepValue({ state, runId, cycleId, queryName, step }) {
  const cycle = state?.runs?.[runId]?.cycles?.[cycleId];
  const k = stepKey({ queryName, step });
  return cycle?.steps?.[k]?.value;
}

function findFirstIncompleteStep({ state, runId, cycleId }) {
  if (!stepDone({ state, runId, cycleId, queryName: undefined, step: 'watcher' })) return 'watcher';
  if (!stepDone({ state, runId, cycleId, queryName: undefined, step: 'doctor' })) return 'doctor';

  const cycle = state?.runs?.[runId]?.cycles?.[cycleId];
  const slowQueries = Array.isArray(cycle?.slowQueries) ? cycle.slowQueries : [];
  for (const q of slowQueries) {
    if (stepDone({ state, runId, cycleId, queryName: q, step: 'passed' })) continue;
    if (stepDone({ state, runId, cycleId, queryName: q, step: 'given_up' })) continue;

    for (let attempt = 1; attempt <= 2; attempt++) {
      const fixerStep = `fixer#${attempt}`;
      const proverStep = `prover#${attempt}`;
      const prStep = `pr#${attempt}`;

      if (!stepDone({ state, runId, cycleId, queryName: q, step: fixerStep })) return fixerStep;
      if (!stepDone({ state, runId, cycleId, queryName: q, step: proverStep })) return proverStep;
      if (stepDone({ state, runId, cycleId, queryName: q, step: proverStep })) {
        const pv = getStepValue({ state, runId, cycleId, queryName: q, step: proverStep });
        if (pv?.proverValue?.pass === true && !stepDone({ state, runId, cycleId, queryName: q, step: prStep })) return prStep;
      }
    }

    // If both attempts have prover results but not passed, we should mark given_up.
    if (!stepDone({ state, runId, cycleId, queryName: q, step: 'given_up' })) return 'given_up';
  }

  return undefined;
}

async function runWithRateLimitRetry({ logPath, stepLabel, fn, maxRetries = 8 }) {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await fn();
    } catch (e) {
      const msg = String(e);
      if (attempt <= maxRetries && isRateLimitError(e)) {
        const ms = backoffMs(attempt);
        logStep(logPath, `RETRY ${stepLabel} attempt=${attempt} after=${ms}ms reason=${msg.slice(0, 120)}`);
        await sleep(ms);
        continue;
      }
      throw e;
    }
  }
}

function git(args, cwd = process.cwd()) {
  return execFileSync(GIT, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function gh(args) {
  return execFileSync(GH, args, { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function cleanupFixerBranch({ queryName, branchName, logPath }) {
  if (!branchName) return;

  try {
    // Find worktree paths for this branch.
    const list = git(['worktree', 'list', '--porcelain']);
    const lines = list.split(/\r?\n/);
    // Format includes lines like: branch <name> and then worktree <path>.
    // We'll do a simple parse: when we see 'branch ' matching, take next 'worktree '.
    let targetPath;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('branch ')) {
        const b = line.slice('branch '.length).trim();
        if (b === branchName) {
          // search forward for worktree line
          for (let j = i + 1; j < Math.min(lines.length, i + 10); j++) {
            if (lines[j].startsWith('worktree ')) {
              targetPath = lines[j].slice('worktree '.length).trim();
              break;
            }
          }
        }
      }
      if (targetPath) break;
    }

    if (targetPath) {
      try {
        logStep(logPath, `CLEANUP worktree for query=${queryName} branch=${branchName} path=${targetPath}`);
        git(['worktree', 'remove', '--force', targetPath]);
      } catch (e) {
        logStep(logPath, `CLEANUP worktree failed query=${queryName} branch=${branchName} err=${String(e).slice(0, 200)}`);
      }
    }

    try {
      logStep(logPath, `CLEANUP git branch delete query=${queryName} branch=${branchName}`);
      // -D is fine; it’s a local branch.
      git(['branch', '-D', branchName]);
    } catch (e) {
      // ignore
    }
  } catch {
    // ignore
  }
}

function buildFixerExtraPromptFromProverFailure({ queryName, proverValue }) {
  const speedup = speedupFromProverValue(proverValue);
  const orig = proverValue?.original?.median_ms;
  const fixed = proverValue?.fixed?.median_ms;

  const parts = [];
  if (proverValue?.error) parts.push(`Prover error: ${proverValue.error}`);

  if (typeof orig === 'number' && typeof fixed === 'number') {
    parts.push(`Original median_ms: ${orig}`);
    parts.push(`Fixed median_ms: ${fixed}`);
  }
  if (proverValue?.original?.times_ms) {
    parts.push(`Original times_ms: ${JSON.stringify(proverValue.original.times_ms)}`);
  }
  if (proverValue?.fixed?.times_ms) {
    parts.push(`Fixed times_ms: ${JSON.stringify(proverValue.fixed.times_ms)}`);
  }

  if (typeof speedup === 'number') {
    parts.push(`STEP prover failed: last attempt was only ${speedup.toFixed(2)}x faster. Add indexes or restructure further (keep identical rows/order, never lower the 2x gate).`);
  } else {
    parts.push('STEP prover failed: add indexes or restructure further (keep identical rows/order, never lower the 2x gate).');
  }

  return parts.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const once = argv.includes('--once');

  const state = loadState();
  const runId = runIdFromArgs(argv, state);
  state.activeRunId = runId;

  // Use one cycle for --once; otherwise increment.
  const cycleId = once ? 'cycle-1' : 'cycle-1';

  const cycle = ensureCycle(state, runId, cycleId);
  state.runs[runId] = state.runs[runId] ?? { cycles: {} };
  writeStateAtomic(state);

  const logPath = path.resolve('runs', `night-${runId}.log`);
  logStep(logPath, `START runId=${runId} once=${once}`);

  const harnessDef = defineHarness({ name: 'querynight-night' });
  const harness = await harnessDef.start();

  try {
    const firstIncomplete = findFirstIncompleteStep({ state, runId, cycleId });
    if (firstIncomplete) logStep(logPath, `RESUMED from ${firstIncomplete}`);

    // Watcher
    if (!stepDone({ state, runId, cycleId, step: 'watcher' })) {
      await runWithRateLimitRetry({
        logPath,
        stepLabel: 'watcher',
        fn: async () => {
          logStep(logPath, 'STEP watcher start');
          const proc = harness.defineAgentProcess(createWatcherAgent({ runId }));
          const res = await proc.start();
          const value = res?.value;
          const slowQueries = Array.isArray(value?.slowQueries) ? value.slowQueries.map((q) => q.name) : [];
          cycle.slowQueries = slowQueries;
          markStep({ state, runId, cycleId, step: 'watcher', value: { value } });
          writeStateAtomic(state);
          logStep(logPath, `STEP watcher done slowQueries=${slowQueries.length}`);
        },
      });
    }

    // Doctor
    if (!stepDone({ state, runId, cycleId, step: 'doctor' })) {
      await runWithRateLimitRetry({
        logPath,
        stepLabel: 'doctor',
        fn: async () => {
          logStep(logPath, 'STEP doctor start');
          const proc = harness.defineAgentProcess(createDoctorAgent({ runId }));
          const res = await proc.start();
          const value = res?.value;
          markStep({ state, runId, cycleId, step: 'doctor', value: { value } });
          logStep(logPath, 'STEP doctor done');
        },
      });
    }

    const slowQueries = Array.isArray(state.runs[runId]?.cycles?.[cycleId]?.slowQueries)
      ? state.runs[runId].cycles[cycleId].slowQueries
      : [];

    for (const queryName of slowQueries) {
      if (stepDone({ state, runId, cycleId, queryName, step: 'passed' })) {
        logStep(logPath, `SKIP query=${queryName} passed=true`);
        continue;
      }
      if (stepDone({ state, runId, cycleId, queryName, step: 'given_up' })) {
        logStep(logPath, `SKIP query=${queryName} given_up=true`);
        continue;
      }

      // Attempts: limiter is max 2 fix attempts.
      for (let attempt = 1; attempt <= 2; attempt++) {
        const fixerStep = `fixer#${attempt}`;
        const proverStep = `prover#${attempt}`;
        const prStep = `pr#${attempt}`;

        // If we already proved pass, don't do more.
        if (stepDone({ state, runId, cycleId, queryName, step: 'passed' })) break;

        // Prover must exist before next fixer attempt starts.
        if (attempt > 1) {
          const prevProverStep = `prover#${attempt - 1}`;
          const prevProverDone = stepDone({ state, runId, cycleId, queryName, step: prevProverStep });
          if (prevProverDone) {
            const prev = getStepValue({ state, runId, cycleId, queryName, step: prevProverStep });
            if (prev?.proverValue?.pass === true) {
              break;
            }
          }
        }

        // Fixer
        if (!stepDone({ state, runId, cycleId, queryName, step: fixerStep })) {
          // If attempt > 1, build feedback from prover failure of attempt-1.
          let extraPrompt = '';
          if (attempt > 1) {
            const prevProver = getStepValue({ state, runId, cycleId, queryName, step: `prover#${attempt - 1}` });
            extraPrompt = buildFixerExtraPromptFromProverFailure({ queryName, proverValue: prevProver?.proverValue });
          }

          logStep(logPath, `STEP fixer start attempt=${attempt} query=${queryName}`);
          await runWithRateLimitRetry({
            logPath,
            stepLabel: `fixer#${attempt}`,
            fn: async () => {
              const proc = harness.defineAgentProcess(
                createFixerAgent({
                  repoRoot: process.cwd(),
                  queryPrefix: queryName,
                  extraPrompt,
                }),
              );
              const res = await proc.start();
              const value = res?.value;
              markStep({ state, runId, cycleId, queryName, step: fixerStep, value: { fixerValue: value } });
              const branchName = value?.branchName;
              logStep(logPath, `STEP fixer done attempt=${attempt} query=${queryName} branch=${branchName}`);
            },
          });
        }

        const fixerVal = getStepValue({ state, runId, cycleId, queryName, step: fixerStep });
        const branchName = fixerVal?.fixerValue?.branchName;

        if (!branchName) {
          logStep(logPath, `STEP fixer missing branch attempt=${attempt} query=${queryName}`);
          // mark as given up after attempt 2 if still not done
          if (attempt === 2) markStep({ state, runId, cycleId, queryName, step: 'given_up', value: {} });
          continue;
        }

        // Prover
        if (!stepDone({ state, runId, cycleId, queryName, step: proverStep })) {
          logStep(logPath, `STEP prover start attempt=${attempt} query=${queryName}`);
          await runWithRateLimitRetry({
            logPath,
            stepLabel: `prover#${attempt}`,
            fn: async () => {
              const proc = harness.defineAgentProcess(
                createProverAgent({ repoRoot: process.cwd(), fixerBranch: branchName }),
              );
              const res = await proc.start();
              const proverValue = res?.value;
              const speedup = speedupFromProverValue(proverValue);
              logStep(
                logPath,
                `STEP prover done pass=${proverValue?.pass} speedup=${typeof speedup === 'number' ? speedup.toFixed(2) + 'x' : 'n/a'}`,
              );
              markStep({ state, runId, cycleId, queryName, step: proverStep, value: { proverValue } });

              if (proverValue?.pass === true) {
                markStep({ state, runId, cycleId, queryName, step: 'passed', value: {} });
              }

              // If prover failed (pass=false), cleanup local branch/worktree.
              if (proverValue?.pass !== true) {
                cleanupFixerBranch({ queryName, branchName, logPath });
              }
            },
          });
        }

        const proverVal = getStepValue({ state, runId, cycleId, queryName, step: proverStep });
        const proverValue = proverVal?.proverValue;

        if (proverValue?.pass !== true) {
          // Next attempt only allowed after prover failure; continue to attempt+1.
          if (attempt === 2) {
            markStep({ state, runId, cycleId, queryName, step: 'given_up', value: {} });
            logStep(logPath, `QUERY given_up query=${queryName}`);
          }
          continue;
        }

        // PR step (only if prover passed)
        if (!stepDone({ state, runId, cycleId, queryName, step: prStep })) {
          logStep(logPath, `STEP pr start attempt=${attempt} query=${queryName}`);

          // Optional: sanity check existing PR for this branch (reuse logic is in pr agent too).
          try {
            const prListOut = execFileSync(GH, ['pr', 'list', '--head', branchName, '--state', 'all', '--json', 'number,url'], {
              cwd: process.cwd(),
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            const prs = safeJsonParse(prListOut);
            if (Array.isArray(prs) && prs.length > 0) {
              logStep(logPath, `PR exists to reuse query=${queryName} prNumber=${prs[0].number}`);
            }
          } catch {
            // ignore
          }

          await runWithRateLimitRetry({
            logPath,
            stepLabel: `pr#${attempt}`,
            fn: async () => {
              const proc = harness.defineAgentProcess(createPrAgent({ repoRoot: process.cwd(), queryPrefix: queryName }));
              const res = await proc.start();
              const value = res?.value;
              markStep({ state, runId, cycleId, queryName, step: prStep, value: { prValue: value } });
              logStep(logPath, `STEP pr done attempt=${attempt} query=${queryName} status=${value?.status || value?.step}`);
            },
          });
        }

        // Stop after successful pass.
        break;
      }
    }

    if (!once) {
      logStep(logPath, 'CYCLE complete wait 20 minutes');
      await sleep(20 * 60 * 1000);
      // Loop omitted: this runner is intended to be controlled by external scheduler in production.
    }
  } finally {
    await harness.stop();
    logStep(logPath, `END runId=${runId}`);
    writeStateAtomic(state);
  }
}

await main();
