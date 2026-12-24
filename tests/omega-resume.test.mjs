import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { createCycleWorkflow } from '../src/omega/cycle-workflow.js';
import { createOmegaPersistence, resumeOrRunCycleWorkflow } from '../src/omega/runtime-store.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Omega workflow resumes after failure without re-running completed watcher and doctor steps', async () => {
  const tmpDir = makeTempDir('qn-omega-fail-resume-');
  const prevHome = process.env.OMEGA_HOME;
  const prevJournal = process.env.OMEGA_TOOL_JOURNAL_DIR;
  delete process.env.OMEGA_HOME;
  delete process.env.OMEGA_TOOL_JOURNAL_DIR;

  try {
    const persistence = createOmegaPersistence({ baseDir: path.join(tmpDir, 'omega') });
    const counts = {
      watcher: 0,
      doctor: 0,
      fixer: 0,
      prover: 0,
      sonarValidation: 0,
      draftPr: 0,
      morningReport: 0,
    };

    let shouldFailFixer = true;
    const makeHandlers = () => ({
      watcher: async ({ cycleId }) => {
        counts.watcher += 1;
        return { cycleId, slowQueries: ['slow_01'] };
      },
      doctor: async ({ watcher }) => {
        counts.doctor += 1;
        return { diagnoses: watcher.slowQueries.map((q) => ({ query: q })) };
      },
      fixer: async () => {
        counts.fixer += 1;
        if (shouldFailFixer) throw new Error('Transient provider outage');
        return { branchName: 'fixer/slow_01-abc', queryName: 'slow_01' };
      },
      prover: async ({ fixer }) => {
        counts.prover += 1;
        return { pass: true, branchName: fixer.branchName, speedup: 2.4 };
      },
      sonarValidation: async () => {
        counts.sonarValidation += 1;
        return { status: 'OK', passed: true };
      },
      draftPr: async ({ sonar }) => {
        counts.draftPr += 1;
        return { status: 'reused', prNumber: 99, sonarOk: sonar.passed };
      },
      morningReport: async ({ draftPr }) => {
        counts.morningReport += 1;
        return { generated: true, prNumber: draftPr.prNumber };
      },
    });

    const workflow1 = createCycleWorkflow(makeHandlers());
    const first = await resumeOrRunCycleWorkflow({
      workflow: workflow1,
      input: { runId: 'run-a', cycleId: 'cycle-1' },
      threadId: 'run-a::cycle-1',
      persistence,
    });

    assert.equal(first.output.status, 'failed');
    assert.deepEqual(counts, {
      watcher: 1,
      doctor: 1,
      fixer: 1,
      prover: 0,
      sonarValidation: 0,
      draftPr: 0,
      morningReport: 0,
    });

    shouldFailFixer = false;
    const workflow2 = createCycleWorkflow(makeHandlers());
    const resumed = await resumeOrRunCycleWorkflow({
      workflow: workflow2,
      input: { runId: 'run-a', cycleId: 'cycle-1' },
      threadId: 'run-a::cycle-1',
      persistence,
    });

    assert.equal(resumed.mode, 'resumed_failed');
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.output.status, 'succeeded');
    // Crucial check: watcher and doctor ran ONLY once across both invocations.
    assert.deepEqual(counts, {
      watcher: 1,
      doctor: 1,
      fixer: 2,
      prover: 1,
      sonarValidation: 1,
      draftPr: 1,
      morningReport: 1,
    });

    // Calling again on the same thread replays stored output without running any step.
    const third = await resumeOrRunCycleWorkflow({
      workflow: createCycleWorkflow(makeHandlers()),
      input: { runId: 'run-a', cycleId: 'cycle-1' },
      threadId: 'run-a::cycle-1',
      persistence,
    });
    assert.equal(third.mode, 'replayed_succeeded');
    assert.equal(counts.watcher, 1);
    assert.equal(counts.fixer, 2);
    assert.equal(counts.morningReport, 1);
  } finally {
    if (prevHome !== undefined) process.env.OMEGA_HOME = prevHome;
    if (prevJournal !== undefined) process.env.OMEGA_TOOL_JOURNAL_DIR = prevJournal;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Omega workflow survives real SIGKILL process termination and resumes from saved superstep checkpoint', async () => {
  const tmpDir = makeTempDir('qn-omega-sigkill-');
  const scriptPath = path.join(tmpDir, 'worker.mjs');
  const omegaBase = path.join(tmpDir, 'omega');
  const tracePath = path.join(tmpDir, 'calls.log');
  const blockerMarker = path.join(tmpDir, 'fixer-started.flag');
  const repoRoot = path.resolve(import.meta.dirname, '..');

  const cycleWorkflowUrl = pathToFileURL(path.join(repoRoot, 'src/omega/cycle-workflow.js')).href;
  const runtimeStoreUrl = pathToFileURL(path.join(repoRoot, 'src/omega/runtime-store.js')).href;

  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import { createCycleWorkflow } from ${JSON.stringify(cycleWorkflowUrl)};
import { createOmegaPersistence, resumeOrRunCycleWorkflow } from ${JSON.stringify(runtimeStoreUrl)};

const mode = process.argv[2];
const omegaBase = ${JSON.stringify(omegaBase)};
const tracePath = ${JSON.stringify(tracePath)};
const blockerMarker = ${JSON.stringify(blockerMarker)};

function record(step) {
  fs.appendFileSync(tracePath, step + '\\n', 'utf8');
}

const persistence = createOmegaPersistence({ baseDir: omegaBase });
const wf = createCycleWorkflow({
  watcher: async () => { record('watcher'); return { slowQueries: ['slow_01'] }; },
  doctor: async () => { record('doctor'); return { bottlenecks: ['scan'] }; },
  fixer: async () => {
    record('fixer');
    if (mode === 'hang_in_fixer') {
      fs.writeFileSync(blockerMarker, 'ready', 'utf8');
      await new Promise(() => {});
    }
    return { branchName: 'fixer/slow_01-resumed', queryName: 'slow_01' };
  },
  prover: async () => { record('prover'); return { pass: true }; },
  sonarValidation: async () => { record('sonar_validation'); return { status: 'OK', passed: true }; },
  draftPr: async () => { record('draft_pr'); return { status: 'reused', prNumber: 7 }; },
  morningReport: async () => { record('morning_report'); return { done: true }; },
});

const out = await resumeOrRunCycleWorkflow({
  workflow: wf,
  input: { runId: 'kill-run', cycleId: 'cycle-1' },
  threadId: 'kill-run::cycle-1',
  persistence,
});
console.log(JSON.stringify({ mode: out.mode, status: out.output.status, steps: out.output.steps.map(s => ({ id: s.nodeId, status: s.status, err: s.error })) }));
`,
    'utf8',
  );

  try {
    // Spawn run 1 and wait until watcher + doctor finished and fixer starts blocking.
    const child1 = spawn(process.execPath, [scriptPath, 'hang_in_fixer'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let child1Err = '';
    child1.stderr.on('data', (d) => { child1Err += d.toString(); });
    const child1Exit = new Promise((resolve) => child1.once('exit', resolve));

    const deadline = Date.now() + 8_000;
    while (!fs.existsSync(blockerMarker)) {
      if (child1.exitCode !== null) {
        throw new Error(`child1 exited prematurely with code ${child1.exitCode}: ${child1Err}`);
      }
      if (Date.now() > deadline) {
        child1.kill('SIGKILL');
        await child1Exit;
        throw new Error(`Timed out waiting for fixer marker. child1Err=${child1Err}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    await new Promise((r) => setTimeout(r, 100));
    child1.kill('SIGKILL');
    await child1Exit;

    // Restart run 2 cleanly on the same persistent Omega store.
    const child2Result = await new Promise((resolve, reject) => {
      const child2 = spawn(process.execPath, [scriptPath, 'complete'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      let stdout = '';
      let stderr = '';
      child2.stdout.on('data', (d) => { stdout += d.toString(); });
      child2.stderr.on('data', (d) => { stderr += d.toString(); });
      child2.on('exit', (code) => resolve({ code, stdout, stderr }));
      child2.on('error', reject);
    });

    assert.equal(child2Result.code, 0, `Restart failed: ${child2Result.stderr}`);
    const parsed = JSON.parse(child2Result.stdout.trim().split('\n').pop());
    assert.equal(parsed.status, 'succeeded', `Unexpected status: ${JSON.stringify(parsed)} stderr=${child2Result.stderr}`);
    assert.ok(
      parsed.mode === 'resumed_interrupted' || parsed.mode === 'resumed_failed',
      `Expected resumed mode after SIGKILL, got ${parsed.mode}`,
    );

    const callLog = fs.readFileSync(tracePath, 'utf8').trim().split('\n');
    // watcher and doctor ran ONLY in process 1; process 2 resumed at fixer!
    assert.equal(callLog.filter((s) => s === 'watcher').length, 1);
    assert.equal(callLog.filter((s) => s === 'doctor').length, 1);
    assert.equal(callLog.filter((s) => s === 'fixer').length, 2);
    assert.equal(callLog.filter((s) => s === 'prover').length, 1);
    assert.equal(callLog.filter((s) => s === 'sonar_validation').length, 1);
    assert.equal(callLog.filter((s) => s === 'draft_pr').length, 1);
    assert.equal(callLog.filter((s) => s === 'morning_report').length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
