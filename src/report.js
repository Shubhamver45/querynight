import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';

import { GH } from './bin-paths.js';

const STATE_PATH = path.resolve('runs', 'state.json');
const ARTIFACTS_DIR = path.resolve('artifacts');
const REPORT_PATH = path.join(ARTIFACTS_DIR, 'morning-report.html');

function safeJsonParse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function readJsonOrEmpty(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return safeJsonParse(raw) ?? {};
  } catch {
    return {};
  }
}

function readNightLogs() {
  const runsDir = path.resolve('runs');
  let entries = [];
  try {
    entries = fs.readdirSync(runsDir);
  } catch {
    return [];
  }

  const logs = entries
    .filter((f) => /^night-.*\.log$/.test(f))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => path.join(runsDir, f));

  return logs;
}

function parseIsoFromLine(line) {
  // Format: 2026-...Z <rest>
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)/.exec(line);
  if (!m) return undefined;
  const d = new Date(m[1]);
  const t = d.getTime();
  return Number.isFinite(t) ? t : undefined;
}

function htmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatMs(ms) {
  const n = Math.round(ms);
  if (!Number.isFinite(n)) return 'n/a';
  const sec = Math.max(0, Math.floor(n / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function ghJson(args) {
  const out = execFileSync(GH, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const raw = out && out.trim() ? out.trim() : 'null';
  return safeJsonParse(raw);
}

function gh(args) {
  return execFileSync(GH, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function findSonarQubeResultForPr(prNumber) {
  try {
    const checks = ghJson([
      'pr',
      'checks',
      String(prNumber),
      '--json',
      'name,bucket,state,workflow,completedAt,description,conclusion',
      '--limit',
      '200',
    ]);

    if (!Array.isArray(checks)) return undefined;

    const sonar = checks.find((c) => {
      const name = String(c?.name ?? '');
      const wf = String(c?.workflow ?? '');
      return /sonarqube/i.test(name) || /sonar/i.test(name) || /sonarqube/i.test(wf) || /sonar/i.test(wf);
    });

    if (!sonar) return undefined;

    const bucket = sonar.bucket ?? 'n/a';
    const state = sonar.state ?? sonar.conclusion ?? 'n/a';
    return { bucket, state, workflow: sonar.workflow ?? '', name: sonar.name ?? '' };
  } catch {
    return undefined;
  }
}

function pickCycleNum(cycleId) {
  const m = /^cycle-(\d+)$/.exec(cycleId);
  return m ? Number(m[1]) : undefined;
}

function buildTimelineFromLog(logPath) {
  let lines = [];
  try {
    const raw = fs.readFileSync(logPath, 'utf8');
    lines = raw.split(/\r?\n/);
  } catch {
    return [];
  }

  const keep = [];
  for (const line of lines) {
    if (!line) continue;
    if (line.includes('RESUMED from')) keep.push(line);
    if (line.includes('REGRESSION CHECK')) keep.push(line);
  }

  // Keep it short: earliest few resumed and latest few checks.
  // But stay honest; do not invent.
  return keep.slice(-80);
}

function main() {
  const state = readJsonOrEmpty(STATE_PATH);
  const runId = state.activeRunId;

  if (!runId) {
    throw new Error(`Could not determine activeRunId from ${STATE_PATH}`);
  }

  const run = state.runs?.[runId];
  const cycles = run?.cycles ?? {};
  const cycleIds = Object.keys(cycles);

  const latestLog = readNightLogs().at(-1);
  const logForTimeline = latestLog;

  const timelineLines = logForTimeline ? buildTimelineFromLog(logForTimeline) : [];

  // Run duration
  let startedAt = undefined;
  let completedAt = undefined;
  for (const cid of cycleIds) {
    const c = cycles[cid];
    if (typeof c?.startedAt === 'number') startedAt = startedAt === undefined ? c.startedAt : Math.min(startedAt, c.startedAt);
    if (typeof c?.completedAt === 'number') completedAt = completedAt === undefined ? c.completedAt : Math.max(completedAt, c.completedAt);
  }

  // Determine set of queries
  const querySet = new Set();
  for (const cid of cycleIds) {
    const q = cycles[cid]?.slowQueries;
    if (Array.isArray(q)) for (const name of q) querySet.add(name);
  }
  const queries = [...querySet].sort();

  // Collect PRs from gh.
  const headBranchSet = new Set();
  // Also collect fixer branches from state.
  for (const cid of cycleIds) {
    const steps = cycles[cid]?.steps ?? {};
    for (const [k, v] of Object.entries(steps)) {
      const step = k.split('::').slice(1).join('::');
      void step;
      if (k.endsWith('::prover#1') || k.endsWith('::prover#2')) {
        const pv = v?.value?.proverValue;
        if (pv?.fixerBranch) headBranchSet.add(pv.fixerBranch);
      }
      if (k.endsWith('::fixer#1') || k.endsWith('::fixer#2')) {
        const fv = v?.value?.fixerValue;
        if (fv?.branchName) headBranchSet.add(fv.branchName);
      }
    }
  }

  const headBranches = [...headBranchSet];

  // Fetch PR list from gh (all states) and then filter by headRefName.
  let ghPrs = [];
  try {
    ghPrs = ghJson([
      'pr',
      'list',
      '--state',
      'all',
      '--json',
      'number,url,headRefName,title,draft,state,createdAt,updatedAt',
      '--limit',
      '200',
    ]);
  } catch {
    ghPrs = [];
  }

  if (!Array.isArray(ghPrs)) ghPrs = [];

  const prByHeadRefName = new Map();
  for (const pr of ghPrs) {
    const head = pr?.headRefName;
    if (head) prByHeadRefName.set(String(head), pr);
  }

  // Sonar result for PRs we can identify.
  const prNumbersToSonar = new Set();
  const prInfos = [];

  for (const hb of headBranches) {
    const pr = prByHeadRefName.get(hb);
    if (!pr) continue;
    prNumbersToSonar.add(pr.number);
    prInfos.push(pr);
  }

  // Unique by number
  const seenPrNumbers = new Set();
  const prInfosUnique = [];
  for (const pr of prInfos) {
    if (seenPrNumbers.has(pr.number)) continue;
    seenPrNumbers.add(pr.number);
    prInfosUnique.push(pr);
  }

  const sonarByPrNumber = {};
  for (const pr of prInfosUnique.slice(0, 25)) {
    const sonar = findSonarQubeResultForPr(pr.number);
    sonarByPrNumber[pr.number] = sonar;
  }

  // Categorize outcomes using state.
  // Helper: get cycle steps quickly.
  const cyclesSorted = [...cycleIds].sort((a, b) => {
    const na = pickCycleNum(a) ?? 0;
    const nb = pickCycleNum(b) ?? 0;
    return na - nb;
  });

  function getStep(cycleId, key) {
    return cycles?.[cycleId]?.steps?.[key];
  }

  function findBestPassedCycleForQuery(queryName) {
    let best;
    for (const cid of cyclesSorted) {
      const step = getStep(cid, `${queryName}::passed`);
      if (step?.completed) best = cid;
    }
    return best;
  }

  function findLatestProverValue(queryName) {
    for (let i = cyclesSorted.length - 1; i >= 0; i--) {
      const cid = cyclesSorted[i];
      for (let attempt = 2; attempt >= 1; attempt--) {
        const key = `${queryName}::prover#${attempt}`;
        const step = getStep(cid, key);
        if (step?.completed && step?.value?.proverValue) {
          return { cycleId: cid, attempt, proverValue: step.value.proverValue };
        }
      }
    }
    return undefined;
  }

  function findPrStepForQuery(queryName) {
    // Return latest pr step (attempt 2 then 1) and its value.
    for (let i = cyclesSorted.length - 1; i >= 0; i--) {
      const cid = cyclesSorted[i];
      for (let attempt = 2; attempt >= 1; attempt--) {
        const key = `${queryName}::pr#${attempt}`;
        const step = getStep(cid, key);
        if (step?.completed && step?.value?.prValue) {
          return { cycleId: cid, attempt, prValue: step.value.prValue };
        }
      }
    }
    return undefined;
  }

  const fixed = [];
  const rejected = [];
  const failed = [];

  for (const queryName of queries) {
    const bestPassedCycle = findBestPassedCycleForQuery(queryName);

    const proverLatest = findLatestProverValue(queryName);
    const proverValue = proverLatest?.proverValue;

    const prLatest = findPrStepForQuery(queryName);
    const prValue = prLatest?.prValue;

    const pass = proverValue?.pass === true;
    const rowsMatch = proverValue?.rowsMatch;
    const speedup =
      typeof proverValue?.original?.median_ms === 'number' &&
      typeof proverValue?.fixed?.median_ms === 'number' &&
      proverValue.fixed.median_ms > 0
        ? proverValue.original.median_ms / proverValue.fixed.median_ms
        : undefined;

    if (pass) {
      // Fixed means: passed proof AND PR step succeeded.
      if (prValue?.status === 'success' && prValue?.prUrl) {
        fixed.push({
          query: queryName,
          beforeMs: proverValue.original.median_ms,
          afterMs: proverValue.fixed.median_ms,
          speedup,
          prUrl: prValue.prUrl,
          prNumber: prValue.prNumber,
        });
      } else {
        // Passed but PR not successful => failed.
        const err = prValue?.error ? String(prValue.error) : 'passed proof but PR step not successful';
        failed.push({ query: queryName, error: err, retries: 'n/a', pass: true });
      }
      continue;
    }

    const proverError = proverValue?.error;
    if (proverError) {
      failed.push({ query: queryName, error: String(proverError), retries: 'n/a', pass: false });
      continue;
    }

    // Rejected: honest reasons.
    if (rowsMatch === false) {
      rejected.push({ query: queryName, reason: 'rows differed' });
      continue;
    }

    if (typeof speedup === 'number') {
      if (speedup < 2) {
        rejected.push({ query: queryName, reason: `under 2x (speedup=${speedup.toFixed(2)}x)` });
      } else {
        // Should be pass=true usually; treat as failed/odd.
        rejected.push({ query: queryName, reason: `not accepted (speedup=${speedup.toFixed(2)}x)` });
      }
    } else {
      rejected.push({ query: queryName, reason: 'not accepted (missing timing/speedup)' });
    }
  }

  // De-duplicate (queries) in case we pushed multiple times due to state inconsistencies.
  function dedupeByQuery(arr) {
    const seen = new Set();
    const out = [];
    for (const x of arr) {
      if (seen.has(x.query)) continue;
      seen.add(x.query);
      out.push(x);
    }
    return out;
  }

  const fixedD = dedupeByQuery(fixed);
  const rejectedD = dedupeByQuery(rejected);
  const failedD = dedupeByQuery(failed);

  // Needs you: open draft PRs (filtered by fixer branches).
  const needsYou = [];
  const fixerHeadPrefix = 'fixer/';
  for (const pr of ghPrs) {
    const head = pr?.headRefName ? String(pr.headRefName) : '';
    if (!head.startsWith(fixerHeadPrefix)) continue;
    const isOpen = pr?.state === 'OPEN' || pr?.state === 'open' || pr?.state === 'opened';
    const isDraft = pr?.draft === true || pr?.draft === 'true';
    if (isOpen && isDraft) {
      needsYou.push(pr);
    }
  }

  needsYou.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));

  // Regression check lines from log.
  const regressionLines = timelineLines.filter((l) => l.includes('REGRESSION CHECK'));

  // Render HTML.
  const startedStr = startedAt ? new Date(startedAt).toISOString() : 'n/a';
  const completedStr = completedAt ? new Date(completedAt).toISOString() : 'n/a';

  const cyclesCount = cycleIds.length;

  const toListItem = (s) => `<li>${htmlEscape(s)}</li>`;

  const fixedRows = fixedD
    .map((x) => {
      const speedupTxt = typeof x.speedup === 'number' ? `${x.speedup.toFixed(2)}x` : 'n/a';
      const prLink = x.prUrl ? `<a href="${htmlEscape(x.prUrl)}">PR</a>` : 'PR n/a';
      return `<tr><td>${htmlEscape(x.query)}</td><td>${htmlEscape(x.beforeMs.toFixed(3))}</td><td>${htmlEscape(
        x.afterMs.toFixed(3),
      )}</td><td>${htmlEscape(speedupTxt)}</td><td>${prLink}</td></tr>`;
    })
    .join('');

  const rejectedItems = rejectedD.map((x) => `<li>${htmlEscape(x.query)} — ${htmlEscape(x.reason)}</li>`).join('');
  const failedItems = failedD.map((x) => `<li>${htmlEscape(x.query)} — ${htmlEscape(x.error)}${x.retries ? ` (${htmlEscape(x.retries)})` : ''}</li>`).join('');

  const needsYouItems = needsYou
    .map((pr) => {
      const prNum = pr.number;
      const prUrl = pr.url;
      const sonar = sonarByPrNumber[prNum];
      const sonarTxt = sonar ? ` — Sonar: ${htmlEscape(String(sonar.bucket))}/${htmlEscape(String(sonar.state))}` : ' — Sonar: n/a';
      return `<li><a href="${htmlEscape(prUrl)}">#${htmlEscape(prNum)}</a>${sonarTxt}</li>`;
    })
    .join('');

  const prSonarRows = prInfosUnique
    .slice(0, 20)
    .map((pr) => {
      const n = pr.number;
      const sonar = sonarByPrNumber[n];
      const sonarTxt = sonar
        ? `${htmlEscape(String(sonar.bucket))}/${htmlEscape(String(sonar.state))}`
        : 'n/a';
      return `<tr><td><a href="${htmlEscape(pr.url)}">#${htmlEscape(n)}</a></td><td>${htmlEscape(
        pr.headRefName,
      )}</td><td>${sonarTxt}</td></tr>`;
    })
    .join('');

  const timelineItems = timelineLines
    .map((l) => `<li>${htmlEscape(l)}</li>`)
    .join('');

  const regressionItems = regressionLines.length
    ? regressionLines.map((l) => `<li>${htmlEscape(l)}</li>`).join('')
    : `<li>No regression check lines found in the latest log.</li>`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Morning Report</title>
  <style>
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif; padding: 14px; margin: 0; background: #fff; color: #111; }
    h1 { font-size: 18px; margin: 0 0 10px 0; }
    h2 { font-size: 14px; margin: 16px 0 8px 0; }
    .meta { font-size: 12px; color: #444; }
    ul { padding-left: 18px; margin: 0; }
    li { margin: 6px 0; font-size: 13px; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid #ddd; padding: 8px 6px; font-size: 12px; vertical-align: top; }
    th { background: #f6f6f6; text-align: left; }
    a { color: #0b57d0; }
    .section { margin-bottom: 12px; }
    .small { font-size: 12px; color: #444; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
  </style>
</head>
<body>
  <h1>Good morning. Here is what happened overnight:</h1>
  <div class="meta">
    Run: <span class="mono">${htmlEscape(runId)}</span>
    • Cycles: <b>${htmlEscape(cyclesCount)}</b>
    • Duration: <b>${htmlEscape(formatMs((completedAt ?? 0) - (startedAt ?? 0)))}</b>
    <div class="small">Start: ${htmlEscape(startedStr)} • End: ${htmlEscape(completedStr)}</div>
  </div>

  <div class="section">
    <h2>Fixed</h2>
    ${fixedD.length ? `<table><thead><tr><th>Query</th><th>Before (ms)</th><th>After (ms)</th><th>Speedup</th><th>PR</th></tr></thead><tbody>${fixedRows}</tbody></table>` : '<div class="small">No fixed queries with a successful PR step.</div>'}
  </div>

  <div class="section">
    <h2>Rejected</h2>
    ${rejectedD.length ? `<ul>${rejectedItems}</ul>` : '<div class="small">No rejected queries recorded (or state lacks proof rejection details).</div>'}
  </div>

  <div class="section">
    <h2>Failed</h2>
    ${failedD.length ? `<ul>${failedItems}</ul>` : '<div class="small">No failures recorded.</div>'}
  </div>

  <div class="section">
    <h2>Needs you</h2>
    ${needsYou.length ? `<ul>${needsYouItems}</ul>` : '<div class="small">No open draft PRs detected for fixer branches.</div>'}
  </div>

  <div class="section">
    <h2>Timeline (resumes & regression checks)</h2>
    ${timelineItems.length ? `<ul>${timelineItems}</ul>` : '<div class="small">No RESUMED / regression check lines found in the latest log.</div>'}
  </div>

  <div class="section">
    <h2>Regression checks</h2>
    <ul>${regressionItems}</ul>
  </div>

  <div class="section">
    <h2>SonarQube result per PR</h2>
    ${prSonarRows ? `<table><thead><tr><th>PR</th><th>Head</th><th>Sonar</th></tr></thead><tbody>${prSonarRows}</tbody></table>` : '<div class="small">No identifiable PRs for this run.</div>'}
  </div>

</body>
</html>`;

  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  fs.writeFileSync(REPORT_PATH, html, 'utf8');

  // Required stdout: only output file path and each section count.
  const fixedCount = fixedD.length;
  const rejectedCount = rejectedD.length;
  const failedCount = failedD.length;
  const needsYouCount = needsYou.length;

  console.log(REPORT_PATH);
  console.log(`Fixed: ${fixedCount}`);
  console.log(`Rejected: ${rejectedCount}`);
  console.log(`Failed: ${failedCount}`);
  console.log(`Needs you: ${needsYouCount}`);
}

main();
