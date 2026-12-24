import http from 'http';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

import { FileWorkflowRunStore } from '@future-agi/omega-core';
import { ensureOmegaEnvironment } from './omega/runtime-store.js';
import { buildMorningReportModel } from './report.js';

function htmlEscape(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function collectDashboardSnapshot({
  runsDir = path.resolve('runs'),
  artifactsDir = path.resolve('artifacts'),
} = {}) {
  let omegaRuns = [];
  const workflowRunsFile = path.join(runsDir, 'omega', 'workflow-runs.json');
  if (fs.existsSync(workflowRunsFile)) {
    try {
      ensureOmegaEnvironment(path.join(runsDir, 'omega'));
      const store = new FileWorkflowRunStore(workflowRunsFile);
      omegaRuns = await store.list();
    } catch {
      omegaRuns = [];
    }
  }

  const report = buildMorningReportModel({
    runsDir,
    artifactsDir,
    omegaRuns,
  });

  const latestOmegaRun = omegaRuns.length > 0 ? omegaRuns[omegaRuns.length - 1] : null;
  const lastRecovery =
    report.omegaRecoveryEvents.length > 0
      ? report.omegaRecoveryEvents[report.omegaRecoveryEvents.length - 1]
      : null;

  return {
    generatedAt: new Date().toISOString(),
    cyclesCompleted: report.cycles.completed,
    cyclesTotal: report.cycles.total,
    queriesOptimized: report.queries.optimizedCount,
    queriesRejected: report.queries.rejectedCount,
    speedupsAchieved: report.queries.optimized.map((o) => ({
      query: o.query,
      baselineMs: o.baselineMs,
      newMs: o.newMs,
      speedup: o.speedup,
    })),
    currentWorkflowStatus: latestOmegaRun
      ? `${latestOmegaRun.status} (${latestOmegaRun.workflowId}, thread=${latestOmegaRun.metadata?.threadId ?? 'n/a'})`
      : report.runId
        ? `logged run (${report.runId})`
        : 'idle (no active run recorded)',
    sonarQubeStatus: report.sonarQube?.status ?? 'unavailable',
    sonarCommitSha: report.sonarQube?.commitSha ?? null,
    lastRecoveryEvent: lastRecovery ? `${lastRecovery.ts}: ${lastRecovery.detail}` : 'none recorded',
    tirionExecutions: report.tirion.executions,
    modelFailures: report.tirion.modelFailures,
  };
}

export function renderDashboardHtml(snapshot) {
  const speedupRows = snapshot.speedupsAchieved
    .map(
      (s) =>
        `<tr><td><code>${htmlEscape(s.query)}</code></td><td>${htmlEscape(String(s.baselineMs ?? 'n/a'))} ms</td><td>${htmlEscape(
          String(s.newMs ?? 'n/a'),
        )} ms</td><td><strong>${htmlEscape(s.speedup !== null ? `${s.speedup}x` : 'n/a')}</strong></td></tr>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <meta http-equiv="refresh" content="15"/>
  <title>QueryNight Runtime Dashboard</title>
  <style>
    :root { --bg: #0f172a; --panel: #1e293b; --border: #334155; --text: #f8fafc; --muted: #94a3b8; --accent: #38bdf8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 24px; }
    header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid var(--border); padding-bottom: 12px; margin-bottom: 20px; }
    h1 { margin: 0; font-size: 20px; }
    .sub { color: var(--muted); font-size: 13px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 14px; }
    .lbl { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .val { font-size: 22px; font-weight: 700; margin-top: 6px; color: var(--accent); word-break: break-word; }
    .panel { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 16px; margin-bottom: 16px; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; }
    a { color: var(--accent); }
  </style>
</head>
<body>
  <header>
    <h1>QueryNight Live Runtime Dashboard</h1>
    <div class="sub">Snapshot: ${htmlEscape(snapshot.generatedAt)} &middot; <a href="/api/status">JSON API</a></div>
  </header>
  <section class="grid">
    <div class="card"><div class="lbl">Cycles Completed</div><div class="val">${htmlEscape(String(snapshot.cyclesCompleted ?? 'unavailable'))}</div></div>
    <div class="card"><div class="lbl">Queries Optimized</div><div class="val">${htmlEscape(String(snapshot.queriesOptimized))}</div></div>
    <div class="card"><div class="lbl">Queries Rejected</div><div class="val">${htmlEscape(String(snapshot.queriesRejected))}</div></div>
    <div class="card"><div class="lbl">SonarQube Status</div><div class="val">${htmlEscape(snapshot.sonarQubeStatus)}</div></div>
  </section>
  <section class="panel">
    <table>
      <tbody>
        <tr><th>Current Workflow Status</th><td>${htmlEscape(snapshot.currentWorkflowStatus)}</td></tr>
        <tr><th>Last Recovery Event</th><td>${htmlEscape(snapshot.lastRecoveryEvent)}</td></tr>
        <tr><th>Tirion Executions</th><td>${htmlEscape(String(snapshot.tirionExecutions ?? 'unavailable'))}</td></tr>
        <tr><th>Model Failures</th><td>${htmlEscape(String(snapshot.modelFailures ?? 'unavailable'))}</td></tr>
        <tr><th>Sonar Analyzed Commit</th><td><code>${htmlEscape(snapshot.sonarCommitSha ?? 'unavailable')}</code></td></tr>
      </tbody>
    </table>
  </section>
  <section class="panel">
    <h2 style="margin-top:0;font-size:16px;">Speedup Achieved (Persisted Runs)</h2>
    ${speedupRows ? `<table><thead><tr><th>Query</th><th>Baseline</th><th>New</th><th>Speedup</th></tr></thead><tbody>${speedupRows}</tbody></table>` : '<p class="sub">No optimized queries recorded in persisted telemetry yet.</p>'}
  </section>
</body>
</html>`;
}

export function createDashboardRequestListener({
  runsDir = path.resolve('runs'),
  artifactsDir = path.resolve('artifacts'),
} = {}) {
  return async (req, res) => {
    try {
      const snapshot = await collectDashboardSnapshot({ runsDir, artifactsDir });
      if ((req.url || '').startsWith('/api/status')) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(JSON.stringify(snapshot, null, 2));
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline';",
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(renderDashboardHtml(snapshot));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  };
}

export function startDashboardServer({
  port = Number(process.env.QN_DASHBOARD_PORT || 4320),
  host = '127.0.0.1',
  runsDir = path.resolve('runs'),
  artifactsDir = path.resolve('artifacts'),
} = {}) {
  const server = http.createServer(createDashboardRequestListener({ runsDir, artifactsDir }));

  return new Promise((resolve) => {
    server.listen(port, host, () => resolve(server));
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const srv = await startDashboardServer();
  const addr = srv.address();
  console.log(`QueryNight Dashboard listening at http://${addr.address}:${addr.port}`);
}
