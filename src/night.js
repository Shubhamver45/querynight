import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';
import { setTimeout as sleep } from 'timers/promises';
import mysql from 'mysql2/promise';

import { defineHarness, writeFileAtomicSync } from '@future-agi/omega-core';

import { GIT, GH } from './bin-paths.js';
import { generateOrderBatch } from './seed.js';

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

function sanitizeBranchNameForPrefix(s) {
  // Keep consistent with src/agents/pr.js sanitizeBranchName.
  const normalized = String(s)
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/-+/g, '-');
  let out = normalized;
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function isRateLimitError(err) {
  const s = String(err ?? '');
  return s.includes('429') || s.includes('503');
}

function mentionsQuotaOrRateLimit(text) {
  const s = String(text ?? '');
  return (
    /quota/i.test(s) ||
    /rate\s*limit/i.test(s) ||
    /429/.test(s) ||
    /503/.test(s) ||
    /RESOURCE_EXHAUSTED/.test(s)
  );
}

function toolingBackoffMs(consecutiveToolingFailures) {
  // consecutiveToolingFailures starts at 1 for the first tooling failure.
  const n = Math.max(1, Number(consecutiveToolingFailures ?? 1));
  const start = 5 * 60 * 1000;
  const max = 30 * 60 * 1000;
  return Math.min(max, start * 2 ** (n - 1));
}

async function pauseWholeLoopIfQuotaOrRateLimited({ logPath, text }) {
  if (!mentionsQuotaOrRateLimit(text)) return;
  const msg = String(text ?? '');
  logStep(logPath, `PAUSE whole loop 30m due to quota/rate-limit: ${msg.slice(0, 200)}`);
  await sleep(30 * 60 * 1000);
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
  run.repairQueue = run.repairQueue ?? {};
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

  const waitMinutesEnv = Number(process.env.QN_WAIT_MINUTES ?? '20');
  const waitMinutes = Number.isFinite(waitMinutesEnv) && waitMinutesEnv > 0 ? waitMinutesEnv : 20;
  const waitMs = waitMinutes * 60 * 1000;

  const maxCyclesRaw = process.env.QN_MAX_CYCLES;
  const maxCycles =
    maxCyclesRaw === undefined || maxCyclesRaw === ''
      ? Infinity
      : (() => {
          const n = Number.parseInt(maxCyclesRaw, 10);
          return Number.isFinite(n) && n > 0 ? n : Infinity;
        })();

  const SEED_ORDERS_PER_CYCLE = 500;

  async function seedFakeOrdersForCycle({ logPath, cycleId }) {
    // Step 'seeder' is used as an idempotency marker per-cycle.
    if (stepDone({ state, runId, cycleId, step: 'seeder' })) return;

    const {
      DB_HOST = 'localhost',
      DB_PORT = '3306',
      DB_USER = 'root',
      DB_PASSWORD = '',
      DB_NAME = 'qn_sales',
    } = process.env;

    const bulkInsert = async (conn, sql, rows, batchSize) => {
      for (let i = 0; i < rows.length; i += batchSize) {
        const chunk = rows.slice(i, i + batchSize);
        await conn.query(sql, [chunk]);
      }
    };

    const conn = await mysql.createConnection({
      host: DB_HOST,
      port: Number(DB_PORT),
      user: DB_USER,
      password: DB_PASSWORD,
      database: DB_NAME,
    });

    try {
      await conn.beginTransaction();

      const [maxOrdersRows] = await conn.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM orders');
      const [maxCustomersRows] = await conn.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM customers');
      const [maxProductsRows] = await conn.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM products');

      const orderStartId = Number(maxOrdersRows[0].max_id) + 1;
      const customerMaxId = Number(maxCustomersRows[0].max_id);
      const productMaxId = Number(maxProductsRows[0].max_id);

      if (!Number.isFinite(customerMaxId) || customerMaxId < 1) {
        throw new Error(`seedFakeOrdersForCycle: no customers found (customerMaxId=${customerMaxId})`);
      }
      if (!Number.isFinite(productMaxId) || productMaxId < 1) {
        throw new Error(`seedFakeOrdersForCycle: no products found (productMaxId=${productMaxId})`);
      }

      const [productRows] = await conn.query('SELECT id, price FROM products');
      const productPriceById = new Map(
        (Array.isArray(productRows) ? productRows : []).map((r) => [Number(r.id), Number(r.price)]),
      );

      const batch = generateOrderBatch({
        orderStartId,
        orderCount: SEED_ORDERS_PER_CYCLE,
        customerMaxId,
        productMaxId,
        productPriceById,
        nowMs: Date.now(),
      });

      logStep(
        logPath,
        `SEED ${cycleId}: appending orders=${batch.orders.length} order_items=${batch.orderItems.length} payments=${batch.payments.length} startingAtOrderId=${orderStartId}`,
      );

      await bulkInsert(
        conn,
        'INSERT INTO orders (id, customer_id, order_date, status, total_amount, created_at) VALUES ?',
        batch.orders,
        1000,
      );
      await bulkInsert(
        conn,
        'INSERT INTO order_items (order_id, product_id, quantity, unit_price, line_total) VALUES ?',
        batch.orderItems,
        2000,
      );
      await bulkInsert(
        conn,
        'INSERT INTO payments (order_id, amount, payment_method, paid_at, status) VALUES ?',
        batch.payments,
        2000,
      );

      await conn.commit();

      markStep({ state, runId, cycleId, step: 'seeder', value: {} });
      writeStateAtomic(state);
    } catch (e) {
      try {
        await conn.rollback();
      } catch {
        // ignore rollback errors
      }
      throw e;
    } finally {
      await conn.end();
    }
  }

  function logWatcherTimingsFromFile({ logPath }) {
    const watcherJsonPath = path.resolve('runs', runId, 'watcher.json');
    try {
      const raw = fs.readFileSync(watcherJsonPath, 'utf8');
      const watcher = JSON.parse(raw);
      const timings = Array.isArray(watcher?.timings) ? watcher.timings : [];
      for (const t of timings) {
        logStep(logPath, `QUERY ${t.name} time_ms=${t.time_ms} row_count=${t.row_count}`);
      }
    } catch (e) {
      logStep(logPath, `WARN failed to read watcher timings at ${watcherJsonPath}: ${String(e).slice(0, 200)}`);
    }
  }

  const state = loadState();
  const runId = runIdFromArgs(argv, state);
  state.activeRunId = runId;
  state.runs = state.runs ?? {};

  const logPath = path.resolve('runs', `night-${runId}.log`);
  writeStateAtomic(state);
  logStep(logPath, `START runId=${runId} once=${once}`);

  const parseCycleNum = (cycleId) => {
    const m = /^cycle-(\d+)$/.exec(cycleId);
    return m ? Number(m[1]) : undefined;
  };

  const getRunCycles = () => state.runs?.[runId]?.cycles ?? {};

  function queryPassedAnyCycle(queryName) {
    const cycles = getRunCycles();
    for (const cid of Object.keys(cycles)) {
      if (stepDone({ state, runId, cycleId: cid, queryName, step: 'passed' })) return true;
    }
    return false;
  }

  function queryGivenUpAnyCycle(queryName) {
    const cycles = getRunCycles();
    for (const cid of Object.keys(cycles)) {
      if (stepDone({ state, runId, cycleId: cid, queryName, step: 'given_up' })) return true;
    }
    return false;
  }

  function headBranchPrefixForQuery(queryName) {
    // Matches src/agents/fixer.js branchNameRaw: `fixer/${queryPrefix}-${timestamp}`.
    return sanitizeBranchNameForPrefix(`fixer/${queryName}-`);
  }

  function findExistingPrForHeadBranchPrefix({ headPrefix }) {
    try {
      const prListOut = execFileSync(
        GH,
        ['pr', 'list', '--state', 'all', '--json', 'number,url,headRefName', '--limit', '100'],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const prs = safeJsonParse(prListOut);
      if (!Array.isArray(prs)) return null;
      return prs.find((pr) => String(pr?.headRefName ?? '').startsWith(headPrefix)) ?? null;
    } catch {
      return null;
    }
  }

  function findLatestPassingFixerBranchForQuery(queryName) {
    const cycles = getRunCycles();
    let bestCycleId;
    let bestN = -Infinity;

    for (const cid of Object.keys(cycles)) {
      if (!stepDone({ state, runId, cycleId: cid, queryName, step: 'passed' })) continue;
      const n = parseCycleNum(cid);
      if (typeof n === 'number' && n > bestN) {
        bestN = n;
        bestCycleId = cid;
      }
    }

    if (!bestCycleId) return undefined;

    for (let attempt = 1; attempt <= 2; attempt++) {
      const proverVal = getStepValue({ state, runId, cycleId: bestCycleId, queryName, step: `prover#${attempt}` });
      if (proverVal?.proverValue?.pass !== true) continue;

      const fixerVal = getStepValue({ state, runId, cycleId: bestCycleId, queryName, step: `fixer#${attempt}` });
      const branchName = fixerVal?.fixerValue?.branchName;
      if (branchName) return branchName;
    }

    return undefined;
  }

  function queryPrAnyCycle(queryName) {
    const cycles = getRunCycles();
    for (const cid of Object.keys(cycles)) {
      if (
        stepDone({ state, runId, cycleId: cid, queryName, step: 'pr#1' }) ||
        stepDone({ state, runId, cycleId: cid, queryName, step: 'pr#2' })
      ) {
        return true;
      }
    }
    return false;
  }

  function isCycleCompleted(cycleId) {
    return state?.runs?.[runId]?.cycles?.[cycleId]?.completed === true;
  }

  function getCycleNextEligibleAt(cycleId) {
    const x = state?.runs?.[runId]?.cycles?.[cycleId]?.nextEligibleAt;
    return typeof x === 'number' ? x : undefined;
  }

  function getMaxCycleNumber() {
    const cycles = getRunCycles();
    let max = 0;
    for (const cid of Object.keys(cycles)) {
      const n = parseCycleNum(cid);
      if (typeof n === 'number' && n > max) max = n;
    }
    return max;
  }

  // Decide which cycle to start/resume on this process invocation.
  let cycleId;
  if (once) {
    cycleId = 'cycle-1';
    const alreadyDone = isCycleCompleted(cycleId);
    if (alreadyDone) {
      logStep(logPath, `CYCLE ${cycleId} already completed; exiting (once mode).`);
      return;
    }
  } else {
    const cycles = getRunCycles();
    const hasAny = Object.keys(cycles).length > 0;
    if (!hasAny) {
      cycleId = 'cycle-1';
    } else {
      const maxN = getMaxCycleNumber();
      const lastCycleId = `cycle-${maxN}`;
      if (!isCycleCompleted(lastCycleId)) {
        cycleId = lastCycleId;
      } else {
        const nextN = maxN + 1;
        const nextCycleId = `cycle-${nextN}`;
        const waitUntil = getCycleNextEligibleAt(lastCycleId);
        const now = Date.now();
        if (typeof waitUntil === 'number' && now < waitUntil) {
          const waitMsToSpend = waitUntil - now;
          logStep(
            logPath,
            `WAIT before starting ${nextCycleId}: previous ${lastCycleId} completed; waitingMs=${waitMsToSpend}`,
          );

          const heartbeatMs = 5 * 60 * 1000;
          let waited = 0;
          while (waited + heartbeatMs <= waitMsToSpend) {
            await sleep(heartbeatMs);
            waited += heartbeatMs;
            logStep(logPath, `HEARTBEAT waitingMs=${waited}`);
          }
          const remaining = waitMsToSpend - waited;
          if (remaining > 0) await sleep(remaining);
        }
        cycleId = nextCycleId;
      }
    }
  }

  const harnessDef = defineHarness({ name: 'querynight-night' });
  const harness = await harnessDef.start();

  try {
    while (true) {
      const cycleNum = parseCycleNum(cycleId);

      if (maxCycles !== Infinity && typeof cycleNum === 'number' && cycleNum > maxCycles) {
        logStep(logPath, `CYCLE limit reached maxCycles=${maxCycles}; not starting ${cycleId}.`);
        break;
      }

      const cycle = ensureCycle(state, runId, cycleId);
      state.runs[runId] = state.runs[runId] ?? { cycles: {} };

      if (!cycle.startedAt) {
        cycle.startedAt = Date.now();
      }

      writeStateAtomic(state);

      logStep(logPath, `CYCLE ${cycleId} begin`);

      // Only log RESUMED when we restart a mid-cycle process (i.e. some steps already completed).
      const cycleHasProgress = !!cycle?.steps && Object.values(cycle.steps).some((s) => s?.completed === true);

      // Append fake orders so Watcher can detect new slowness in later cycles.
      if (typeof cycleNum === 'number' && cycleNum > 1) {
        await seedFakeOrdersForCycle({ logPath, cycleId });
      }

      const firstIncomplete = findFirstIncompleteStep({ state, runId, cycleId });
      if (firstIncomplete && cycleHasProgress) logStep(logPath, `RESUMED from ${firstIncomplete}`);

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

      // Log each query's time for this cycle (from watcher.json).
      logWatcherTimingsFromFile({ logPath });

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

      const priorCycleIds = Object.keys(getRunCycles()).filter((cid) => {
        if (cid === cycleId) return false;
        const n = parseCycleNum(cid);
        if (typeof n !== 'number') return false;
        if (typeof cycleNum === 'number') return n < cycleNum;
        return true;
      });

      const priorPassed = new Set();
      const priorGivenUp = new Set();
      for (const queryName of slowQueries) {
        if (priorCycleIds.some((cid) => stepDone({ state, runId, cycleId: cid, queryName, step: 'passed' }))) {
          priorPassed.add(queryName);
        }
        if (
          priorCycleIds.some((cid) => stepDone({ state, runId, cycleId: cid, queryName, step: 'given_up' }))
        ) {
          priorGivenUp.add(queryName);
        }
      }

      // Repairs queued for this specific cycle (next-cycle regression fix, or periodic given_up retry).
      const repairPromptByQueryName = {};
      const repairQueue = state.runs?.[runId]?.repairQueue ?? {};
      if (typeof cycleNum === 'number') {
        for (const [q, entry] of Object.entries(repairQueue)) {
          if (entry?.targetCycleNum === cycleNum && typeof entry?.prompt === 'string') {
            repairPromptByQueryName[q] = entry.prompt;
          }
        }
      }

      // Every 5th cycle: pick one given_up query and allow one more fix attempt.
      if (typeof cycleNum === 'number' && cycleNum > 0 && cycleNum % 5 === 0) {
        const candidate = slowQueries
          .filter((q) => priorGivenUp.has(q) && !repairPromptByQueryName[q] && !queryPassedAnyCycle(q))
          .sort((a, b) => a.localeCompare(b))[0];

        if (candidate) {
          let latestCycleId;
          let latestN = -Infinity;
          for (const cid of priorCycleIds) {
            if (stepDone({ state, runId, cycleId: cid, queryName: candidate, step: 'given_up' })) {
              const n = parseCycleNum(cid);
              if (typeof n === 'number' && n > latestN) {
                latestN = n;
                latestCycleId = cid;
              }
            }
          }

          const lastProverVal =
            (latestCycleId &&
              getStepValue({ state, runId, cycleId: latestCycleId, queryName: candidate, step: 'prover#2' })
                ?.proverValue) ||
            (latestCycleId &&
              getStepValue({ state, runId, cycleId: latestCycleId, queryName: candidate, step: 'prover#1' })
                ?.proverValue) ||
            undefined;

          const prompt = buildFixerExtraPromptFromProverFailure({ queryName: candidate, proverValue: lastProverVal });

          repairPromptByQueryName[candidate] = prompt;
          const run = ensureRun(state, runId);
          run.repairQueue = run.repairQueue ?? {};
          run.repairQueue[candidate] = { targetCycleNum: cycleNum, prompt };
          writeStateAtomic(state);

          logStep(logPath, `REPAIR QUEUED query=${candidate} cycle=${cycleId} reason=given_up_retry_every_5th`);
        }
      }

      const existingPrByQueryPrefix = new Map();

      const run = ensureRun(state, runId);
      run.toolingBackoffByQuery = run.toolingBackoffByQuery ?? {};

      for (const queryName of slowQueries) {
        const passedInThisCycle = stepDone({ state, runId, cycleId, queryName, step: 'passed' });

        const queuedPromptForThisCycle = repairPromptByQueryName[queryName];

        // If a query is explicitly queued for repair, do not skip it.
        if (!queuedPromptForThisCycle && queryGivenUpAnyCycle(queryName)) {
          logStep(
            logPath,
            `SKIP query=${queryName} given_up=true${priorGivenUp.has(queryName) ? ' (prior cycle)' : ''}`,
          );
          continue;
        }

        // If this query already passed in a prior cycle, skip all fixer/prover work.
        // But if it passed in *this* cycle and PR is still missing, catch up the PR step.
        if (!queuedPromptForThisCycle && queryPassedAnyCycle(queryName) && !passedInThisCycle) {
          logStep(
            logPath,
            `SKIP query=${queryName} passed=true${priorPassed.has(queryName) ? ' (prior cycle)' : ''}`,
          );
          continue;
        }

        // Tooling backoff: retry later in a later cycle.
        const backoffEntry = run.toolingBackoffByQuery?.[queryName];
        if (!queuedPromptForThisCycle && typeof backoffEntry?.nextRetryAt === 'number') {
          const now = Date.now();
          if (now < backoffEntry.nextRetryAt) {
            logStep(
              logPath,
              `SKIP backoff query=${queryName} nextRetryAt=${new Date(backoffEntry.nextRetryAt).toISOString()} remainingMs=${
                backoffEntry.nextRetryAt - now
              }`,
            );
            continue;
          }
        }

        if (passedInThisCycle) {
          // Catch up missing PR(s) for the attempt(s) that already passed.
          for (let attempt = 1; attempt <= 2; attempt++) {
            const proverStep = `prover#${attempt}`;
            const prStep = `pr#${attempt}`;

            // Prefix-based PR reuse: never create a second PR for this query prefix in this run.
            const headPrefix = headBranchPrefixForQuery(queryName);
            let existingPr = existingPrByQueryPrefix.get(queryName);
            if (existingPr === undefined) {
              existingPr = findExistingPrForHeadBranchPrefix({ headPrefix });
              existingPrByQueryPrefix.set(queryName, existingPr);
            }

            if (existingPr) {
              logStep(logPath, `PR reuse (prefix hit) query=${queryName} prNumber=${existingPr.number}`);
              markStep({
                state,
                runId,
                cycleId,
                queryName,
                step: prStep,
                value: { prValue: { status: 'reused', prNumber: existingPr.number, prUrl: existingPr.url } },
              });
              continue;
            }

            const proverVal = getStepValue({ state, runId, cycleId, queryName, step: proverStep });
            if (proverVal?.proverValue?.pass !== true) continue;
            if (stepDone({ state, runId, cycleId, queryName, step: prStep })) continue;

            const fixerVal = getStepValue({ state, runId, cycleId, queryName, step: `fixer#${attempt}` });
            const branchName = fixerVal?.fixerValue?.branchName;

            logStep(logPath, `STEP pr(catchup) start attempt=${attempt} query=${queryName}`);

            await runWithRateLimitRetry({
              logPath,
              stepLabel: `pr#${attempt}`,
              fn: async () => {
                // Optional sanity check existing PR for this branch.
                if (branchName) {
                  try {
                    const prListOut = execFileSync(
                      GH,
                      ['pr', 'list', '--head', branchName, '--state', 'all', '--json', 'number,url'],
                      {
                        cwd: process.cwd(),
                        encoding: 'utf8',
                        stdio: ['ignore', 'pipe', 'pipe'],
                      },
                    );
                    const prs = safeJsonParse(prListOut);
                    if (Array.isArray(prs) && prs.length > 0) {
                      logStep(logPath, `PR exists to reuse query=${queryName} prNumber=${prs[0].number}`);
                    }
                  } catch {
                    // ignore
                  }
                }

                const proc = harness.defineAgentProcess(
                  createPrAgent({ repoRoot: process.cwd(), queryPrefix: queryName }),
                );
                const res = await proc.start();
                const value = res?.value;
                markStep({ state, runId, cycleId, queryName, step: prStep, value: { prValue: value } });
                logStep(logPath, `STEP pr done attempt=${attempt} query=${queryName} status=${value?.status || value?.step}`);
              },
            });
          }

          continue;
        }

        let scheduledToolingRetry = false;

        // Attempts: limiter is max 2 fix attempts per night (enforced by cycle completion + resume).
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
            // If attempt===1, use any queued repair feedback; otherwise build feedback from prover failure of attempt-1.
            let extraPrompt = '';
            if (attempt === 1 && repairPromptByQueryName[queryName]) {
              extraPrompt = repairPromptByQueryName[queryName];
            } else if (attempt > 1) {
              const prevProver = getStepValue({
                state,
                runId,
                cycleId,
                queryName,
                step: `prover#${attempt - 1}`,
              });
              extraPrompt = buildFixerExtraPromptFromProverFailure({ queryName, proverValue: prevProver?.proverValue });
            }

            logStep(logPath, `STEP fixer start attempt=${attempt} query=${queryName}`);

            // Never send fast_* queries to Fixer.
            if (queryName.startsWith('fast_')) {
              logStep(logPath, `STEP fixer skipped attempt=${attempt} query=${queryName} reason=fast_prefix`);
            } else {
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

                  // Tooling failure: schedule retry and do not count as a fix attempt.
                  if (value?.step === 'tooling_failure') {
                    scheduledToolingRetry = true;
                    const prev = run.toolingBackoffByQuery?.[queryName];
                    const consecutiveToolingFailures = (prev?.consecutiveToolingFailures ?? 0) + 1;
                    const delayMs = toolingBackoffMs(consecutiveToolingFailures);
                    const nextRetryAt = Date.now() + delayMs;

                    run.toolingBackoffByQuery[queryName] = {
                      consecutiveToolingFailures,
                      nextRetryAt,
                    };
                    writeStateAtomic(state);

                    logStep(
                      logPath,
                      `TOOLING FAILURE query=${queryName} consecutiveToolingFailures=${consecutiveToolingFailures} delayMs=${delayMs} error=${String(
                        value?.error ?? value?.message ?? '',
                      ).slice(0, 200)}`,
                    );

                    await pauseWholeLoopIfQuotaOrRateLimited({
                      logPath,
                      text: value?.error ?? value?.message ?? '',
                    });

                    return;
                  }

                  markStep({ state, runId, cycleId, queryName, step: fixerStep, value: { fixerValue: value } });
                  const branchName = value?.branchName;
                  logStep(logPath, `STEP fixer done attempt=${attempt} query=${queryName} branch=${branchName}`);
                },
              });
            }

            if (scheduledToolingRetry) {
              break;
            }
          }

          const fixerVal = getStepValue({ state, runId, cycleId, queryName, step: fixerStep });
          const fixerValue = fixerVal?.fixerValue;

          // If we resumed and the recorded fixer step was a tooling failure, schedule retry and clear the step.
          if (fixerValue?.step === 'tooling_failure') {
            const stepK = stepKey({ queryName, step: fixerStep });
            const cycle = state?.runs?.[runId]?.cycles?.[cycleId];
            if (cycle?.steps && stepK in cycle.steps) {
              delete cycle.steps[stepK];
              writeStateAtomic(state);
            }

            scheduledToolingRetry = true;
            const prev = run.toolingBackoffByQuery?.[queryName];
            const consecutiveToolingFailures = (prev?.consecutiveToolingFailures ?? 0) + 1;
            const delayMs = toolingBackoffMs(consecutiveToolingFailures);
            const nextRetryAt = Date.now() + delayMs;

            run.toolingBackoffByQuery[queryName] = {
              consecutiveToolingFailures,
              nextRetryAt,
            };
            writeStateAtomic(state);

            logStep(
              logPath,
              `TOOLING FAILURE query=${queryName} consecutiveToolingFailures=${consecutiveToolingFailures} delayMs=${delayMs} error=${String(
                fixerValue?.error ?? fixerValue?.message ?? '',
              ).slice(0, 200)}`,
            );

            await pauseWholeLoopIfQuotaOrRateLimited({
              logPath,
              text: fixerValue?.error ?? fixerValue?.message ?? '',
            });
            break;
          }

          const branchName = fixerValue?.branchName;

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

            const headPrefix = headBranchPrefixForQuery(queryName);
            let existingPr = existingPrByQueryPrefix.get(queryName);
            if (existingPr === undefined) {
              existingPr = findExistingPrForHeadBranchPrefix({ headPrefix });
              existingPrByQueryPrefix.set(queryName, existingPr);
            }

            if (existingPr) {
              logStep(logPath, `PR reuse (prefix hit) query=${queryName} prNumber=${existingPr.number}`);
              markStep({
                state,
                runId,
                cycleId,
                queryName,
                step: prStep,
                value: { prValue: { status: 'reused', prNumber: existingPr.number, prUrl: existingPr.url } },
              });
            } else {
              await runWithRateLimitRetry({
                logPath,
                stepLabel: `pr#${attempt}`,
                fn: async () => {
                  const proc = harness.defineAgentProcess(
                    createPrAgent({ repoRoot: process.cwd(), queryPrefix: queryName }),
                  );
                  const res = await proc.start();
                  const value = res?.value;
                  markStep({ state, runId, cycleId, queryName, step: prStep, value: { prValue: value } });
                  logStep(logPath, `STEP pr done attempt=${attempt} query=${queryName} status=${value?.status || value?.step}`);
                },
              });
            }
          }

          // Stop after successful pass.
          break;
        }
      }

      // End-of-cycle regression checks: for every query that has passed, re-run Prover
      // against the grown data (by re-cloning qn_sales into qn_sales_test).
      const passedQueriesAny = slowQueries.filter((q) => queryPassedAnyCycle(q));
      for (const queryName of passedQueriesAny) {
        if (stepDone({ state, runId, cycleId, queryName, step: 'regression_checked' })) continue;

        const fixerBranch = findLatestPassingFixerBranchForQuery(queryName);
        if (!fixerBranch) {
          logStep(logPath, `REGRESSION CHECK ${queryName} speedup=0.00x degraded`);
          markStep({ state, runId, cycleId, queryName, step: 'regression_checked', value: { ok: false } });
          continue;
        }

        await runWithRateLimitRetry({
          logPath,
          stepLabel: `regression_prover:${queryName}`,
          fn: async () => {
            const proc = harness.defineAgentProcess(
              createProverAgent({ repoRoot: process.cwd(), fixerBranch }),
            );
            const res = await proc.start();
            const proverValue = res?.value;
            const speedup = speedupFromProverValue(proverValue);
            const speedupNum = typeof speedup === 'number' ? speedup : 0;
            const ok = speedupNum >= 2;

            logStep(
              logPath,
              `REGRESSION CHECK ${queryName} speedup=${speedupNum.toFixed(2)}x ${ok ? 'ok' : 'degraded'}`,
            );

            markStep({
              state,
              runId,
              cycleId,
              queryName,
              step: 'regression_checked',
              value: { ok, speedup: speedupNum, proverValue },
            });

            if (!ok) {
              const targetCycleNum = typeof cycleNum === 'number' ? cycleNum + 1 : undefined;
              if (typeof targetCycleNum === 'number') {
                const prompt = buildFixerExtraPromptFromProverFailure({ queryName, proverValue });
                const run = ensureRun(state, runId);
                run.repairQueue = run.repairQueue ?? {};
                run.repairQueue[queryName] = { targetCycleNum, prompt };
                writeStateAtomic(state);
                logStep(
                  logPath,
                  `REPAIR QUEUED query=${queryName} cycle=cycle-${targetCycleNum} reason=regression_degraded`,
                );
              }
            }
          },
        });
      }

      const passedCount = slowQueries.filter((q) => queryPassedAnyCycle(q)).length;
      const givenUpCount = slowQueries.filter((q) => queryGivenUpAnyCycle(q)).length;
      const skippedPriorCount = slowQueries.filter((q) => priorPassed.has(q) || priorGivenUp.has(q)).length;
      // A cycle is considered complete only after every query has either (a) been given up, or (b)
      // has a completed PR step (which implies prover pass).
      const unfinished = slowQueries.filter((q) => !queryGivenUpAnyCycle(q) && !queryPrAnyCycle(q));

      const summary = `summary slowQueries=${slowQueries.length} passed=${passedCount} given_up=${givenUpCount} skipped_prior=${skippedPriorCount} unfinished=${unfinished.length}`;
      logStep(logPath, `CYCLE ${cycleId} end ${summary}`);

      if (unfinished.length === 0) {
        cycle.completed = true;
        cycle.completedAt = Date.now();
        cycle.nextEligibleAt = cycle.completedAt + waitMs;
        writeStateAtomic(state);
      } else {
        // Leave cycle.completed=false so next invocation resumes this cycle.
        cycle.completed = false;
        delete cycle.nextEligibleAt;
        writeStateAtomic(state);
        logStep(logPath, `CYCLE ${cycleId} not completed; will resume unfinished queries on next run.`);
      }

      if (once) break;
      if (cycle.completed !== true) break;

      if (maxCycles !== Infinity && typeof cycleNum === 'number' && cycleNum >= maxCycles) {
        logStep(logPath, `CYCLE limit reached maxCycles=${maxCycles}; exiting after completing ${cycleId}.`);
        break;
      }

      logStep(logPath, `CYCLE ${cycleId} complete wait ${waitMinutes} minutes`);

      // HEARTBEAT every 5 minutes while waiting.
      const heartbeatMs = 5 * 60 * 1000;
      let waited = 0;
      while (waited + heartbeatMs <= waitMs) {
        await sleep(heartbeatMs);
        waited += heartbeatMs;
        logStep(logPath, `HEARTBEAT cycle=${cycleId} waitedMinutes=${waited / 60_000}`);
      }
      const remaining = waitMs - waited;
      if (remaining > 0) await sleep(remaining);

      const nextN = typeof cycleNum === 'number' ? cycleNum + 1 : getMaxCycleNumber() + 1;
      cycleId = `cycle-${nextN}`;
    }
  } finally {
    await harness.stop();
    logStep(logPath, `END runId=${runId}`);
    writeStateAtomic(state);
  }
}

await main();
