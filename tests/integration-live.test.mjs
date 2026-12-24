import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import mysql from 'mysql2/promise';

import { createWatcherAgent, enforceReadOnlyAndTimeout } from '../src/agents/watcher.js';
import { createDoctorAgent } from '../src/agents/doctor.js';
import { fetchQualityGateStatus } from '../src/sonar-client.js';

const runLive = process.env.QN_LIVE_INTEGRATION === '1';

test('Live Integration: Watcher + Doctor inspect real local MySQL qn_sales strictly read-only', { skip: !runLive }, async () => {
  const prevCwd = process.cwd();
  const tmpRunId = `live-int-${Date.now()}`;
  const runsDir = path.resolve(prevCwd, 'runs', tmpRunId);
  const artifactsDir = path.resolve(prevCwd, 'artifacts', tmpRunId);

  try {
    const conn = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'qn_sales',
    });
    await enforceReadOnlyAndTimeout(conn, 10_000);
    await assert.rejects(
      () => conn.query('CREATE TABLE _should_fail_ro (id INT)'),
      /read-only|READ ONLY/i,
    );
    await conn.end();

    const watcherOut = await createWatcherAgent({ runId: tmpRunId }).main({});
    assert.ok(Array.isArray(watcherOut.timings) && watcherOut.timings.length === 6);

    const doctorOut = await createDoctorAgent({ runId: tmpRunId }).main({});
    assert.equal(doctorOut.diagnosed, watcherOut.slowQueries.length);
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true });
    fs.rmSync(artifactsDir, { recursive: true, force: true });
  }
});

test('Live Integration: SonarCloud REST API returns quality gate status for Shubhamver45_querynight', { skip: !runLive }, async () => {
  const gate = await fetchQualityGateStatus();
  assert.equal(gate.projectKey, 'Shubhamver45_querynight');
  assert.equal(gate.status, 'OK');
});
