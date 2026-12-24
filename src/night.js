import dotenv from 'dotenv';
dotenv.config();

import { execFileSync } from 'child_process';
import fs from 'fs';
import mysql from 'mysql2/promise';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { pathToFileURL } from 'url';

import { writeFileAtomicSync } from '@future-agi/omega-core';
import { GH, GIT } from './bin-paths.js';
import { isModelOrToolingFailure } from './contracts.js';
import { createCycleWorkflow } from './omega/cycle-workflow.js';
import { executeDurableQueryEpoch } from './omega/journal.js';
import { createOmegaPersistence, resumeOrRunCycleWorkflow } from './omega/runtime-store.js';
import { collectSonarEvidence, fetchLatestAnalysis, fetchQualityGateStatus } from './sonar-client.js';
import { generateOrderBatch } from './seed.js';
import { generateMorningReport } from './report.js';

import { createWatcherAgent } from './agents/watcher.js';
import { createDoctorAgent } from './agents/doctor.js';
import { createFixerAgent, sanitizeBranchName } from './agents/fixer.js';
import { createProverAgent } from './agents/prover.js';
import { createPrAgent } from './agents/pr.js';

function isoNow() {
  return new Date().toISOString();
}

export function parseNightArgs(argv = process.argv.slice(2)) {
  const argValue = (flag) => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };
  return {
    once: argv.includes('--once'),
    noSeed: argv.includes('--no-seed'),
    noPr: argv.includes('--no-pr'),
    runIdArg: argValue('--run-id'),
    cyclesArg: argValue('--cycles'),
    waitMinutesArg: argValue('--wait-minutes'),
    stateDir: path.resolve(argValue('--state-dir') || 'runs'),
    artifactsDir: path.resolve(argValue('--artifacts-dir') || 'artifacts'),
  };
}

function logStep(logPath, line) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${isoNow()} ${line}\n`, 'utf8');
}

function loadState(statePath) {
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('invalid state');
    parsed.runs = parsed.runs ?? {};
    return parsed;
  } catch {
    return { activeRunId: undefined, runs: {} };
  }
}

function writeStateAtomic(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  writeFileAtomicSync(statePath, JSON.stringify(state, null, 2));
}

function ensureRun(state, runId) {
  const run = (state.runs[runId] = state.runs[runId] ?? { cycles: {} });
  run.repairQueue = run.repairQueue ?? {};
  run.toolingBackoffByQuery = run.toolingBackoffByQuery ?? {};
  return run;
}

function ensureCycle(state, runId, cycleId) {
  const run = ensureRun(state, runId);
  return (run.cycles[cycleId] = run.cycles[cycleId] ?? { slowQueries: undefined, steps: {} });
}

function stepKey(queryName, step) {
  return queryName ? `${queryName}::${step}` : step;
}

function stepDone(state, runId, cycleId, queryName, step) {
  return Boolean(state?.runs?.[runId]?.cycles?.[cycleId]?.steps?.[stepKey(queryName, step)]?.completed);
}

function markStep(statePath, state, runId, cycleId, queryName, step, value) {
  const cycle = ensureCycle(state, runId, cycleId);
  cycle.steps[stepKey(queryName, step)] = {
    completed: true,
    updatedAt: isoNow(),
    value: value ?? {},
  };
  writeStateAtomic(statePath, state);
}

function getStepValue(state, runId, cycleId, queryName, step) {
  return state?.runs?.[runId]?.cycles?.[cycleId]?.steps?.[stepKey(queryName, step)]?.value;
}

function parseCycleNum(cycleId) {
  const m = /^cycle-(\d+)$/.exec(cycleId);
  return m ? Number(m[1]) : undefined;
}

function speedupFromProverValue(pv) {
  const o = pv?.original?.median_ms;
  const f = pv?.fixed?.median_ms;
  if (typeof o !== 'number' || typeof f !== 'number' || !Number.isFinite(o) || !Number.isFinite(f) || f <= 0) {
    return undefined;
  }
  return o / f;
}

function toolingBackoffMs(consecutiveFailures) {
  const n = Math.max(1, Number(consecutiveFailures ?? 1));
  return Math.min(30 * 60 * 1000, 5 * 60 * 1000 * 2 ** (n - 1));
}

function buildFixerExtraPrompt({ proverValue }) {
  const speedup = speedupFromProverValue(proverValue);
  const parts = [];
  if (proverValue?.error) parts.push(`Prover error: ${proverValue.error}`);
  if (typeof proverValue?.original?.median_ms === 'number' && typeof proverValue?.fixed?.median_ms === 'number') {
    parts.push(`Original median_ms: ${proverValue.original.median_ms}, Fixed median_ms: ${proverValue.fixed.median_ms}`);
  }
  if (typeof speedup === 'number') {
    parts.push(`Last attempt achieved only ${speedup.toFixed(2)}x speedup; add composite indexes or rewrite query while preserving exact rows and ORDER BY.`);
  } else {
    parts.push('Previous attempt did not pass Prover validation; fix correctness/performance without lowering the 2x gate.');
  }
  return parts.join('\n');
}

function cleanupLocalBranch(branchName, logPath) {
  if (!branchName) return;
  try {
    execFileSync(GIT, ['branch', '-D', branchName], { stdio: ['ignore', 'ignore', 'ignore'] });
    logStep(logPath, `CLEANUP git branch delete branch=${branchName}`);
  } catch {
    // ignore
  }
}

function findExistingPrPrefix(queryName) {
  if (!GH) return null;
  try {
    const out = execFileSync(
      GH,
      ['pr', 'list', '--state', 'all', '--json', 'number,url,headRefName', '--limit', '100'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const prs = JSON.parse(out || '[]');
    if (!Array.isArray(prs)) return null;
    const prefix = sanitizeBranchName(`fixer/${queryName}-`);
    return prs.find((pr) => String(pr?.headRefName ?? '').startsWith(prefix)) ?? null;
  } catch {
    return null;
  }
}

async function seedOrdersForCycle({ statePath, state, runId, cycleId, logPath }) {
  if (stepDone(state, runId, cycleId, undefined, 'seeder')) return;

  const {
    DB_HOST = 'localhost',
    DB_PORT = '3306',
    DB_USER = 'root',
    DB_PASSWORD = '',
    DB_NAME = 'qn_sales',
  } = process.env;

  const conn = await mysql.createConnection({
    host: DB_HOST,
    port: Number(DB_PORT),
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
  });

  try {
    await conn.beginTransaction();
    const [[maxOrders]] = await conn.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM orders');
    const [[maxCust]] = await conn.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM customers');
    const [[maxProd]] = await conn.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM products');
    const [prodRows] = await conn.query('SELECT id, price FROM products');

    const priceMap = new Map(prodRows.map((r) => [Number(r.id), Number(r.price)]));
    const batch = generateOrderBatch({
      orderStartId: Number(maxOrders.max_id) + 1,
      orderCount: 500,
      customerMaxId: Number(maxCust.max_id),
      productMaxId: Number(maxProd.max_id),
      productPriceById: priceMap,
      nowMs: Date.now(),
    });

    logStep(
      logPath,
      `SEED ${cycleId}: appending orders=${batch.orders.length} order_items=${batch.orderItems.length} payments=${batch.payments.length}`,
    );

    const chunkInsert = async (sql, rows, size) => {
      for (let i = 0; i < rows.length; i += size) {
        await conn.query(sql, [rows.slice(i, i + size)]);
      }
    };

    await chunkInsert('INSERT INTO orders (id, customer_id, order_date, status, total_amount, created_at) VALUES ?', batch.orders, 1000);
    await chunkInsert('INSERT INTO order_items (order_id, product_id, quantity, unit_price, line_total) VALUES ?', batch.orderItems, 2000);
    await chunkInsert('INSERT INTO payments (order_id, amount, payment_method, paid_at, status) VALUES ?', batch.payments, 2000);

    await conn.commit();
    markStep(statePath, state, runId, cycleId, undefined, 'seeder', { ordersAppended: batch.orders.length });
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    await conn.end();
  }
}

export async function runNightLoop(options = {}) {
  const opts = { ...parseNightArgs(), ...options };
  const statePath = path.join(opts.stateDir, 'state.json');
  const state = loadState(statePath);
  const runId = opts.runIdArg || state.activeRunId || `night-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  state.activeRunId = runId;
  state.runs = state.runs ?? {};
  writeStateAtomic(statePath, state);

  const logPath = path.join(opts.stateDir, `night-${runId}.log`);
  const persistence = createOmegaPersistence({ baseDir: path.join(opts.stateDir, 'omega') });

  const waitMinutes = Number(opts.waitMinutesArg ?? process.env.QN_WAIT_MINUTES ?? 20) || 20;
  const waitMs = waitMinutes * 60 * 1000;
  const maxCycles = opts.cyclesArg
    ? Number.parseInt(opts.cyclesArg, 10)
    : process.env.QN_MAX_CYCLES
      ? Number.parseInt(process.env.QN_MAX_CYCLES, 10)
      : Infinity;

  logStep(logPath, `START runId=${runId} once=${opts.once} stateDir=${opts.stateDir}`);

  const queryHasStatusAnyCycle = (queryName, stepName) => {
    const cycles = state.runs?.[runId]?.cycles ?? {};
    return Object.keys(cycles).some((cid) => stepDone(state, runId, cid, queryName, stepName));
  };

  const getLatestPassingBranch = (queryName) => {
    const cycles = state.runs?.[runId]?.cycles ?? {};
    const sorted = Object.keys(cycles).sort((a, b) => (parseCycleNum(b) ?? 0) - (parseCycleNum(a) ?? 0));
    for (const cid of sorted) {
      if (!stepDone(state, runId, cid, queryName, 'passed')) continue;
      for (const attempt of [2, 1]) {
        const pv = getStepValue(state, runId, cid, queryName, `prover#${attempt}`)?.proverValue;
        const fv = getStepValue(state, runId, cid, queryName, `fixer#${attempt}`)?.fixerValue;
        if (pv?.pass === true && fv?.branchName) return fv.branchName;
      }
    }
    return undefined;
  };

  // Determine cycle to start/resume
  let cycleId;
  const existingCycles = Object.keys(state.runs?.[runId]?.cycles ?? {});
  if (opts.once) {
    cycleId = 'cycle-1';
    if (state.runs?.[runId]?.cycles?.[cycleId]?.completed === true) {
      logStep(logPath, `CYCLE ${cycleId} already completed; exiting (once mode).`);
      return { runId, cycleId, skippedCompleted: true };
    }
  } else if (existingCycles.length === 0) {
    cycleId = 'cycle-1';
  } else {
    const maxN = Math.max(...existingCycles.map((c) => parseCycleNum(c) ?? 0));
    const lastId = `cycle-${maxN}`;
    if (state.runs?.[runId]?.cycles?.[lastId]?.completed !== true) {
      cycleId = lastId;
    } else {
      cycleId = `cycle-${maxN + 1}`;
    }
  }

  let lastSummary = null;

  while (true) {
    const cycleNum = parseCycleNum(cycleId) ?? 1;
    if (Number.isFinite(maxCycles) && cycleNum > maxCycles) {
      logStep(logPath, `CYCLE limit reached maxCycles=${maxCycles}; stopping.`);
      break;
    }

    const cycle = ensureCycle(state, runId, cycleId);
    if (!cycle.startedAt) cycle.startedAt = Date.now();
    writeStateAtomic(statePath, state);

    const hasPriorSteps = Object.values(cycle.steps ?? {}).some((s) => s?.completed === true);
    logStep(logPath, `CYCLE ${cycleId} begin`);
    if (hasPriorSteps) {
      logStep(logPath, `RESUMED from incomplete cycle=${cycleId}`);
    }

    if (!opts.noSeed && cycleNum > 1) {
      await seedOrdersForCycle({ statePath, state, runId, cycleId, logPath });
    }

    // Mutable cycle context shared between Omega workflow tool steps within this cycle execution
    const cycleCtx = {
      slowQueries: cycle.slowQueries ?? [],
      repairQueue: {},
      latestCandidates: [],
      passedThisCycle: [],
      sonarSummary: null,
    };

    const workflow = createCycleWorkflow({
      watcher: async () => {
        if (stepDone(state, runId, cycleId, undefined, 'watcher')) {
          return getStepValue(state, runId, cycleId, undefined, 'watcher');
        }
        logStep(logPath, 'STEP watcher start');
        const out = await createWatcherAgent({ runId }).main({});
        cycle.slowQueries = (out.slowQueries ?? []).map((q) => q.name);
        cycleCtx.slowQueries = cycle.slowQueries;
        for (const t of out.timings ?? []) {
          logStep(logPath, `QUERY ${t.name} time_ms=${t.time_ms} row_count=${t.row_count}`);
        }
        markStep(statePath, state, runId, cycleId, undefined, 'watcher', out);
        logStep(logPath, `STEP watcher done slowQueries=${cycle.slowQueries.length}`);
        return out;
      },

      doctor: async () => {
        if (stepDone(state, runId, cycleId, undefined, 'doctor')) {
          return getStepValue(state, runId, cycleId, undefined, 'doctor');
        }
        logStep(logPath, 'STEP doctor start');
        const out = await createDoctorAgent({ runId }).main({});
        markStep(statePath, state, runId, cycleId, undefined, 'doctor', { diagnosed: out.diagnosed });
        logStep(logPath, `STEP doctor done diagnosed=${out.diagnosed}`);
        return out;
      },

      fixer: async () => {
        const slowQueries = Array.isArray(cycle.slowQueries) ? cycle.slowQueries : [];
        const run = ensureRun(state, runId);
        const candidates = [];

        for (const qName of slowQueries) {
          if (qName.startsWith('fast_')) {
            logStep(logPath, `SKIP query=${qName} reason=fast_prefix`);
            continue;
          }

          const alreadyPassed = queryHasStatusAnyCycle(qName, 'passed');
          if (alreadyPassed) {
            logStep(logPath, `SKIP query=${qName} passed=true`);
            continue;
          }

          const queuedRepair = run.repairQueue?.[qName]?.targetCycleNum === cycleNum
            ? run.repairQueue[qName].prompt
            : undefined;

          if (!queuedRepair && queryHasStatusAnyCycle(qName, 'given_up')) {
            logStep(logPath, `SKIP query=${qName} given_up=true`);
            continue;
          }

          const backoff = run.toolingBackoffByQuery?.[qName];
          if (!queuedRepair && typeof backoff?.nextRetryAt === 'number' && Date.now() < backoff.nextRetryAt) {
            logStep(logPath, `SKIP backoff query=${qName} nextRetryAt=${new Date(backoff.nextRetryAt).toISOString()}`);
            continue;
          }

          // Pick first uncompleted attempt (1 or 2)
          for (let attempt = 1; attempt <= 2; attempt++) {
            if (stepDone(state, runId, cycleId, qName, 'passed')) break;
            if (stepDone(state, runId, cycleId, qName, `prover#${attempt}`)) {
              const prevPv = getStepValue(state, runId, cycleId, qName, `prover#${attempt}`)?.proverValue;
              if (prevPv?.pass === true) break;
              continue;
            }

            let fixerVal = getStepValue(state, runId, cycleId, qName, `fixer#${attempt}`)?.fixerValue;
            if (!stepDone(state, runId, cycleId, qName, `fixer#${attempt}`)) {
              const extraPrompt =
                attempt === 1
                  ? queuedRepair || ''
                  : buildFixerExtraPrompt({
                      proverValue: getStepValue(state, runId, cycleId, qName, `prover#${attempt - 1}`)?.proverValue,
                    });

              logStep(logPath, `STEP fixer start attempt=${attempt} query=${qName}`);
              const epochRes = await executeDurableQueryEpoch({
                taskId: `querynight:${runId}:${cycleId}:${qName}:attempt-${attempt}`,
                epochId: 'fixer',
                journal: persistence.durableJournalStore,
                steps: [
                  {
                    stepId: 'fixer',
                    input: { runId, cycleId, queryName: qName, attempt },
                    run: async () => {
                      const res = await createFixerAgent({
                        repoRoot: process.cwd(),
                        queryPrefix: qName,
                        extraPrompt,
                        runId,
                        cycleId,
                        attempt,
                      }).main({});
                      return { result: res };
                    },
                  },
                ],
              });

              if (epochRes.replayedStepIds.includes('fixer')) {
                logStep(logPath, `OMEGA RECOVERY replayed fixer attempt=${attempt} query=${qName}`);
              }

              fixerVal = epochRes.receipt.steps[0]?.result;
              if (fixerVal?.status === 'failed' && isModelOrToolingFailure(fixerVal.errorCategory)) {
                const count = (run.toolingBackoffByQuery?.[qName]?.consecutiveToolingFailures ?? 0) + 1;
                run.toolingBackoffByQuery[qName] = {
                  consecutiveToolingFailures: count,
                  nextRetryAt: Date.now() + toolingBackoffMs(count),
                };
                writeStateAtomic(statePath, state);
                logStep(logPath, `TOOLING FAILURE query=${qName} category=${fixerVal.errorCategory} count=${count}`);
                break;
              }

              markStep(statePath, state, runId, cycleId, qName, `fixer#${attempt}`, { fixerValue: fixerVal });
              logStep(logPath, `STEP fixer done attempt=${attempt} query=${qName} branch=${fixerVal?.branchName ?? 'none'}`);
            }

            if (fixerVal?.branchName) {
              candidates.push({ queryName: qName, attempt, branchName: fixerVal.branchName });
            }
            break; // Prover evaluates this attempt in the prover step
          }
        }

        cycleCtx.latestCandidates = candidates;
        return { candidatesCount: candidates.length, candidates };
      },

      prover: async (args) => {
        // Reconstruct pending candidates from Omega node input AND persisted state so SIGKILL restarts never lose candidates
        const fromFixer = Array.isArray(args?.fixer?.candidates) ? args.fixer.candidates : [];
        const candidatesMap = new Map();
        for (const c of fromFixer) {
          if (c?.queryName && c?.branchName) {
            candidatesMap.set(`${c.queryName}#${c.attempt ?? 1}`, c);
          }
        }
        const slowQueriesList = Array.isArray(cycle.slowQueries) ? cycle.slowQueries : [];
        for (const qName of slowQueriesList) {
          for (const attempt of [1, 2]) {
            const fv = getStepValue(state, runId, cycleId, qName, `fixer#${attempt}`)?.fixerValue;
            if (fv?.branchName && !stepDone(state, runId, cycleId, qName, `prover#${attempt}`)) {
              candidatesMap.set(`${qName}#${attempt}`, { queryName: qName, attempt, branchName: fv.branchName });
            }
          }
        }

        const results = [];
        for (const cand of candidatesMap.values()) {
          const { queryName, attempt, branchName } = cand;
          let proverVal = getStepValue(state, runId, cycleId, queryName, `prover#${attempt}`)?.proverValue;

          if (!stepDone(state, runId, cycleId, queryName, `prover#${attempt}`)) {
            logStep(logPath, `STEP prover start attempt=${attempt} query=${queryName}`);
            const epochRes = await executeDurableQueryEpoch({
              taskId: `querynight:${runId}:${cycleId}:${queryName}:attempt-${attempt}`,
              epochId: 'prover',
              journal: persistence.durableJournalStore,
              steps: [
                {
                  stepId: 'prover',
                  input: { branchName, queryName, attempt },
                  run: async () => {
                    const pv = await createProverAgent({
                      repoRoot: process.cwd(),
                      fixerBranch: branchName,
                    }).main({});
                    return { result: pv };
                  },
                },
              ],
            });
            proverVal = epochRes.receipt.steps[0]?.result;
            markStep(statePath, state, runId, cycleId, queryName, `prover#${attempt}`, { proverValue: proverVal });

            const spd = speedupFromProverValue(proverVal);
            logStep(
              logPath,
              `STEP prover done pass=${proverVal?.pass} speedup=${typeof spd === 'number' ? `${spd.toFixed(2)}x` : 'n/a'}`,
            );

            if (proverVal?.pass === true) {
              markStep(statePath, state, runId, cycleId, queryName, 'passed', { cycleId, attempt });
              cycleCtx.passedThisCycle.push({ queryName, attempt, branchName, proverValue: proverVal });
            } else {
              cleanupLocalBranch(branchName, logPath);
              if (attempt >= 2) {
                markStep(statePath, state, runId, cycleId, queryName, 'given_up', { cycleId, attempt });
                logStep(logPath, `QUERY given_up query=${queryName}`);
              }
            }
          }
          results.push({ queryName, attempt, pass: Boolean(proverVal?.pass), speedup: proverVal?.speedup ?? null });
        }

        // End-of-cycle regression check across queries that passed in ANY cycle
        const passedQueries = (cycle.slowQueries ?? []).filter((q) => queryHasStatusAnyCycle(q, 'passed'));
        for (const qName of passedQueries) {
          if (stepDone(state, runId, cycleId, qName, 'regression_checked')) continue;
          const branch = getLatestPassingBranch(qName);
          if (!branch) continue;
          const pv = await createProverAgent({ repoRoot: process.cwd(), fixerBranch: branch }).main({});
          const spd = speedupFromProverValue(pv) ?? 0;
          const ok = Boolean(pv?.pass) && spd >= 2;
          logStep(logPath, `REGRESSION CHECK ${qName} speedup=${spd.toFixed(2)}x ${ok ? 'ok' : 'degraded'}`);
          markStep(statePath, state, runId, cycleId, qName, 'regression_checked', { ok, speedup: spd, proverValue: pv });
          if (!ok) {
            ensureRun(state, runId).repairQueue[qName] = {
              targetCycleNum: cycleNum + 1,
              prompt: buildFixerExtraPrompt({ proverValue: pv }),
            };
            writeStateAtomic(statePath, state);
            logStep(logPath, `REPAIR QUEUED query=${qName} cycle=cycle-${cycleNum + 1} reason=regression_degraded`);
          }
        }

        return { verified: results };
      },

      sonarValidation: async () => {
        try {
          const [gate, analysis] = await Promise.all([fetchQualityGateStatus(), fetchLatestAnalysis()]);
          const sonarInfo = { status: gate.status, passed: gate.passed, commitSha: analysis.revision, date: analysis.date };
          cycleCtx.sonarSummary = sonarInfo;
          await collectSonarEvidence({ outputDir: path.join(opts.artifactsDir, 'sonarqube-evidence') }).catch(() => {});
          logStep(logPath, `STEP sonar_validation status=${gate.status} commitSha=${analysis.revision ?? 'n/a'}`);
          return sonarInfo;
        } catch (err) {
          const fallback = { status: 'UNAVAILABLE', passed: false, error: err instanceof Error ? err.message : String(err) };
          cycleCtx.sonarSummary = fallback;
          logStep(logPath, `STEP sonar_validation unavailable err=${fallback.error.slice(0, 120)}`);
          return fallback;
        }
      },

      draftPr: async (args) => {
        if (opts.noPr) {
          return { skipped: true, reason: '--no-pr flag set' };
        }
        const prTargetsMap = new Map();
        for (const item of cycleCtx.passedThisCycle) {
          prTargetsMap.set(`${item.queryName}#${item.attempt}`, item);
        }
        for (const v of args?.prover?.verified ?? []) {
          if (v?.pass && v?.queryName) {
            const fv = getStepValue(state, runId, cycleId, v.queryName, `fixer#${v.attempt ?? 1}`)?.fixerValue;
            prTargetsMap.set(`${v.queryName}#${v.attempt ?? 1}`, {
              queryName: v.queryName,
              attempt: v.attempt ?? 1,
              branchName: fv?.branchName ?? null,
            });
          }
        }
        const prResults = [];
        for (const item of prTargetsMap.values()) {
          const prStep = `pr#${item.attempt}`;
          if (stepDone(state, runId, cycleId, item.queryName, prStep)) continue;
          const existing = findExistingPrPrefix(item.queryName);
          if (existing) {
            logStep(logPath, `PR reuse query=${item.queryName} prNumber=${existing.number}`);
            const reused = { status: 'reused', prNumber: existing.number, prUrl: existing.url };
            markStep(statePath, state, runId, cycleId, item.queryName, prStep, { prValue: reused });
            prResults.push(reused);
            continue;
          }
          const out = await createPrAgent({
            repoRoot: process.cwd(),
            queryPrefix: item.queryName,
            runId,
            cycleId,
          }).main({});
          markStep(statePath, state, runId, cycleId, item.queryName, prStep, { prValue: out });
          logStep(logPath, `STEP draft_pr done query=${item.queryName} status=${out.status}`);
          prResults.push(out);
        }
        return { prs: prResults };
      },

      morningReport: async () => {
        const res = await generateMorningReport({
          runsDir: opts.stateDir,
          artifactsDir: opts.artifactsDir,
          offline: opts.noPr || !GH,
        });
        return {
          fixed: res.model.queries.optimizedCount,
          rejected: res.model.queries.rejectedCount,
          mdPath: res.mdPath,
        };
      },
    });

    const wfRes = await resumeOrRunCycleWorkflow({
      workflow,
      input: { runId, cycleId },
      threadId: `${runId}::${cycleId}`,
      persistence,
      onEvent: (ev) => {
        if (ev.kind === 'workflow.checkpointed' && ev.checkpoint) {
          logStep(logPath, `OMEGA CHECKPOINT id=${ev.checkpoint.id} superstep=${ev.checkpoint.superstep} next=${(ev.checkpoint.nextNodeIds || []).join(',')}`);
        }
      },
    });

    const slowList = cycle.slowQueries ?? [];
    const passedCount = slowList.filter((q) => queryHasStatusAnyCycle(q, 'passed')).length;
    const givenUpCount = slowList.filter((q) => queryHasStatusAnyCycle(q, 'given_up') && !queryHasStatusAnyCycle(q, 'passed')).length;
    lastSummary = { runId, cycleId, mode: wfRes.mode, status: wfRes.output?.status, passedCount, givenUpCount };

    if (wfRes.output?.status === 'succeeded') {
      cycle.completed = true;
      cycle.completedAt = Date.now();
      cycle.nextEligibleAt = cycle.completedAt + waitMs;
    } else {
      cycle.completed = false;
    }
    writeStateAtomic(statePath, state);
    logStep(
      logPath,
      `CYCLE ${cycleId} end omegaStatus=${wfRes.output?.status} mode=${wfRes.mode} passed=${passedCount} given_up=${givenUpCount}`,
    );

    if (opts.once) break;
    if (Number.isFinite(maxCycles) && cycleNum >= maxCycles) break;

    logStep(logPath, `CYCLE ${cycleId} complete wait ${waitMinutes} minutes`);
    const heartbeatMs = 5 * 60 * 1000;
    let waited = 0;
    while (waited + heartbeatMs <= waitMs) {
      await sleep(heartbeatMs);
      waited += heartbeatMs;
      logStep(logPath, `HEARTBEAT cycle=${cycleId} waitedMinutes=${waited / 60_000}`);
    }
    if (waitMs - waited > 0) await sleep(waitMs - waited);
    cycleId = `cycle-${cycleNum + 1}`;
  }

  logStep(logPath, `END runId=${runId}`);
  return lastSummary;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  await runNightLoop();
}
