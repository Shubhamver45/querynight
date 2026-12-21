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

function readJsonOrEmpty(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return safeJsonParse(raw) ?? {};
  } catch {
    return {};
  }
}

function ghJson(args) {
  const out = execFileSync(GH, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const trimmed = out && out.trim ? out.trim() : '';
  return trimmed ? safeJsonParse(trimmed) : undefined;
}

function gh(args) {
  return execFileSync(GH, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function parseIsoMs(line) {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)/.exec(line);
  if (!m) return undefined;
  const t = new Date(m[1]).getTime();
  return Number.isFinite(t) ? t : undefined;
}

function readNightLogs() {
  const runsDir = path.resolve('runs');
  let entries = [];
  try {
    entries = fs.readdirSync(runsDir);
  } catch {
    return [];
  }
  return entries
    .filter((f) => /^night-.*\.log$/.test(f))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => path.join(runsDir, f));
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

    return {
      bucket: sonar.bucket ?? 'n/a',
      state: sonar.state ?? sonar.conclusion ?? 'n/a',
      workflow: sonar.workflow ?? '',
      name: sonar.name ?? '',
    };
  } catch {
    return undefined;
  }
}

function pickCycleNum(cycleId) {
  const m = /^cycle-(\d+)$/.exec(cycleId);
  return m ? Number(m[1]) : undefined;
}

function slowPrefixFromQuery(queryName) {
  const parts = String(queryName).split('_');
  if (parts.length >= 2 && parts[0] === 'slow' && /^\d+$/.test(parts[1])) return `${parts[0]}_${parts[1]}`;
  if (parts.length >= 2 && parts[0] === 'slow' && parts[1].length === 2) return `${parts[0]}_${parts[1]}`;
  // More general: take first two segments for `slow_NN_*`
  if (queryName.startsWith('slow_')) {
    return parts.slice(0, 2).join('_');
  }
  return undefined;
}

function isSonarPass(sonar) {
  if (!sonar) return false;
  return sonar.bucket === 'pass' || /pass/i.test(sonar.state || '');
}

function main() {
  const state = readJsonOrEmpty(STATE_PATH);
  const runId = state.activeRunId;
  if (!runId) throw new Error(`Could not determine activeRunId from ${STATE_PATH}`);

  const run = state.runs?.[runId];
  const cycles = run?.cycles ?? {};
  const cycleIds = Object.keys(cycles);
  const cyclesSorted = [...cycleIds].sort((a, b) => {
    const na = pickCycleNum(a) ?? 0;
    const nb = pickCycleNum(b) ?? 0;
    return na - nb;
  });

  // Duration
  let startedAt;
  let completedAt;
  for (const cid of cycleIds) {
    const c = cycles[cid];
    if (typeof c?.startedAt === 'number') startedAt = startedAt === undefined ? c.startedAt : Math.min(startedAt, c.startedAt);
    if (typeof c?.completedAt === 'number') completedAt = completedAt === undefined ? c.completedAt : Math.max(completedAt, c.completedAt);
  }

  // Queries set
  const querySet = new Set();
  for (const cid of cycleIds) {
    const list = cycles[cid]?.slowQueries;
    if (Array.isArray(list)) for (const q of list) querySet.add(q);
  }
  const queries = [...querySet].sort((a, b) => a.localeCompare(b));

  // Timeline from latest log
  const logs = readNightLogs();
  const latestLog = logs.at(-1);
  const timelineLines = [];
  if (latestLog) {
    try {
      const raw = fs.readFileSync(latestLog, 'utf8');
      const lines = raw.split(/\r?\n/);
      for (const line of lines) {
        if (!line) continue;
        if (line.includes('RESUMED from')) timelineLines.push(line);
        if (line.includes('REGRESSION CHECK')) timelineLines.push(line);
      }
    } catch {
      // ignore
    }
  }

  // PR list from gh (all states)
  // If `gh` cannot reach the API (offline), still generate a report from state/proof data.
  let prList = [];
  try {
    const ghPrs = ghJson([
      'pr',
      'list',
      '--state',
      'all',
      '--json',
      'number,title,state,isDraft,headRefName,url',
      '--limit',
      '200',
    ]);
    prList = Array.isArray(ghPrs) ? ghPrs : [];
  } catch {
    prList = [];
  }

  // Needs you: open draft PRs
  const needsYou = prList
    .filter((pr) => {
      const st = String(pr?.state ?? '');
      const isDraft = pr?.isDraft === true || pr?.isDraft === 'true';
      return isDraft && st.toUpperCase() === 'OPEN';
    })
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));

  // Cache sonar results per PR
  const sonarCache = {};
  const getSonar = (prNumber) => {
    const key = String(prNumber);
    if (sonarCache[key] !== undefined) return sonarCache[key];
    sonarCache[key] = findSonarQubeResultForPr(prNumber);
    return sonarCache[key];
  };

  function headBranchMatchesQuery(headRefName, queryName) {
    if (!headRefName) return false;
    const head = String(headRefName);
    if (head.includes(queryName)) return true;
    const slowPrefix = slowPrefixFromQuery(queryName);
    if (slowPrefix && head.includes(slowPrefix)) return true;
    return false;
  }

  function findMostRecentProverValue(queryName) {
    // Search latest cycle, then prover#2 then prover#1.
    for (let i = cyclesSorted.length - 1; i >= 0; i--) {
      const cid = cyclesSorted[i];
      for (const attempt of [2, 1]) {
        const stepKey = `${queryName}::prover#${attempt}`;
        const steps = cycles[cid]?.steps;
        const step = steps?.[stepKey];
        if (step?.completed && step?.value?.proverValue) return { cycleId: cid, attempt, proverValue: step.value.proverValue };
      }
    }
    return undefined;
  }

  function findMostRecentPassingProver(queryName) {
    for (let i = cyclesSorted.length - 1; i >= 0; i--) {
      const cid = cyclesSorted[i];
      for (const attempt of [2, 1]) {
        const stepKey = `${queryName}::prover#${attempt}`;
        const steps = cycles[cid]?.steps;
        const step = steps?.[stepKey];
        if (!step?.completed) continue;
        const pv = step?.value?.proverValue;
        if (pv?.pass === true) return { cycleId: cid, attempt, proverValue: pv };
      }
    }
    return undefined;
  }

  function findPrForFixerBranch(fixerBranch) {
    if (!fixerBranch) return undefined;
    const fb = String(fixerBranch);
    // Exact match first.
    const exact = prList.find((pr) => String(pr?.headRefName ?? '') === fb);
    if (exact) return exact;
    // Fallback: substring match.
    return prList.find((pr) => String(pr?.headRefName ?? '').includes(fb));
  }

  const fixed = [];
  const rejected = [];
  const failed = [];

  for (const queryName of queries) {
    const passProof = findMostRecentPassingProver(queryName);
    const latestProver = passProof ? passProof : findMostRecentProverValue(queryName);

    if (passProof?.proverValue?.pass === true) {
      const pv = passProof.proverValue;
      const fixerBranch = pv?.fixerBranch;
      const pr = findPrForFixerBranch(fixerBranch);

      const sonar = pr ? getSonar(pr.number) : undefined;
      if (pr && isSonarPass(sonar)) {
        const speedup =
          typeof pv?.original?.median_ms === 'number' &&
          typeof pv?.fixed?.median_ms === 'number' &&
          pv.fixed.median_ms > 0
            ? pv.original.median_ms / pv.fixed.median_ms
            : undefined;

        fixed.push({
          query: queryName,
          beforeMs: pv.original.median_ms,
          afterMs: pv.fixed.median_ms,
          speedup,
          prUrl: pr.url,
          prNumber: pr.number,
        });
        continue;
      }

      // Passing Prover but not a passing SonarQube result (or PR missing).
      const bucketTxt = sonar ? `${sonar.bucket}/${sonar.state}` : 'n/a';
      failed.push({ query: queryName, error: pr ? `SonarQube ${bucketTxt}` : `No matching PR for fixer branch`, retries: 'n/a' });
      continue;
    }

    const pv = latestProver?.proverValue;
    if (!pv) {
      rejected.push({ query: queryName, reason: 'missing prover result in state' });
      continue;
    }

    if (pv?.error) {
      failed.push({ query: queryName, error: String(pv.error), retries: 'n/a' });
      continue;
    }

    if (pv?.rowsMatch === false) {
      rejected.push({ query: queryName, reason: 'rows differed' });
      continue;
    }

    const speedup =
      typeof pv?.original?.median_ms === 'number' &&
      typeof pv?.fixed?.median_ms === 'number' &&
      pv.fixed.median_ms > 0
        ? pv.original.median_ms / pv.fixed.median_ms
        : undefined;

    if (typeof speedup === 'number') {
      if (speedup < 2) rejected.push({ query: queryName, reason: `under 2x (speedup=${speedup.toFixed(2)}x)` });
      else rejected.push({ query: queryName, reason: `not accepted (speedup=${speedup.toFixed(2)}x)` });
    } else {
      rejected.push({ query: queryName, reason: 'not accepted (missing timing/speedup)' });
    }
  }

  // De-dupe by query
  function dedupe(arr, keyFn) {
    const seen = new Set();
    const out = [];
    for (const x of arr) {
      const k = keyFn(x);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x);
    }
    return out;
  }

  const fixedD = dedupe(fixed, (x) => x.query);
  const rejectedD = dedupe(rejected, (x) => x.query);
  const failedD = dedupe(failed, (x) => x.query);

  // SonarQube table: include PRs matched to any query.
  const matchedPrNumbers = new Set();
  for (const queryName of queries) {
    for (const pr of prList) {
      const head = pr?.headRefName;
      if (!head) continue;
      if (headBranchMatchesQuery(head, queryName)) matchedPrNumbers.add(pr.number);
    }
  }

  const matchedPrList = prList.filter((pr) => matchedPrNumbers.has(pr.number));

  const prSonarRows = matchedPrList
    .slice(0, 50)
    .map((pr) => {
      const sonar = getSonar(pr.number);
      const sonarTxt = sonar ? `${sonar.bucket}/${sonar.state}` : 'n/a';
      const stateTxt = String(pr?.state ?? 'n/a');
      const draftTxt = pr?.isDraft === true ? 'draft' : 'not-draft';
      return `<tr><td><a href="${htmlEscape(pr.url)}">#${htmlEscape(pr.number)}</a></td><td>${htmlEscape(
        String(pr.headRefName ?? ''),
      )}</td><td>${htmlEscape(stateTxt)} ${htmlEscape(draftTxt)}</td><td>${htmlEscape(sonarTxt)}</td></tr>`;
    })
    .join('');

  const fixedRows = fixedD
    .map((x) => {
      const speedupTxt = typeof x.speedup === 'number' ? `${x.speedup.toFixed(2)}x` : 'n/a';
      const prLink = x.prUrl ? `<a href="${htmlEscape(x.prUrl)}">PR</a>` : 'PR n/a';
      return `<tr><td>${htmlEscape(x.query)}</td><td>${htmlEscape(String(x.beforeMs))}</td><td>${htmlEscape(
        String(x.afterMs),
      )}</td><td>${htmlEscape(speedupTxt)}</td><td>${prLink}</td></tr>`;
    })
    .join('');

  const rejectedItems = rejectedD.map((x) => `<li>${htmlEscape(x.query)} — ${htmlEscape(x.reason)}</li>`).join('');
  const failedItems = failedD.map((x) => `<li>${htmlEscape(x.query)} — ${htmlEscape(x.error)}${x.retries ? ` (${htmlEscape(x.retries)})` : ''}</li>`).join('');
  const needsYouItems = needsYou
    .map((pr) => {
      const sonar = getSonar(pr.number);
      const sonarTxt = sonar ? `${sonar.bucket}/${sonar.state}` : 'n/a';
      return `<li><a href="${htmlEscape(pr.url)}">#${htmlEscape(pr.number)}</a> — Sonar: ${htmlEscape(sonarTxt)}</li>`;
    })
    .join('');

  const timelineItems = timelineLines
    .slice(-80)
    .map((l) => `<li>${htmlEscape(l)}</li>`)
    .join('');

  const regressionItems = timelineLines.filter((l) => l.includes('REGRESSION CHECK')).length
    ? timelineLines.filter((l) => l.includes('REGRESSION CHECK')).map((l) => `<li>${htmlEscape(l)}</li>`).join('')
    : '<li>No REGRESSION CHECK lines found.</li>';

  const startedStr = startedAt ? new Date(startedAt).toISOString() : 'n/a';
  const completedStr = completedAt ? new Date(completedAt).toISOString() : 'n/a';

  const cyclesCount = cycleIds.length;
  const durationMs = (completedAt ?? 0) - (startedAt ?? 0);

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
    • Cycles: <b>${htmlEscape(String(cyclesCount))}</b>
    • Duration: <b>${htmlEscape(formatMs(durationMs))}</b>
    <div class="small">Start: ${htmlEscape(startedStr)} • End: ${htmlEscape(completedStr)}</div>
  </div>

  <div class="section">
    <h2>Fixed</h2>
    ${fixedD.length ? `<table><thead><tr><th>Query</th><th>Before (ms)</th><th>After (ms)</th><th>Speedup</th><th>PR</th></tr></thead><tbody>${fixedRows}</tbody></table>` : '<div class="small">No fixed queries with a passing SonarQube check.</div>'}
  </div>

  <div class="section">
    <h2>Rejected</h2>
    ${rejectedD.length ? `<ul>${rejectedItems}</ul>` : '<div class="small">No rejected queries recorded.</div>'}
  </div>

  <div class="section">
    <h2>Failed</h2>
    ${failedD.length ? `<ul>${failedItems}</ul>` : '<div class="small">No failures recorded.</div>'}
  </div>

  <div class="section">
    <h2>Needs you</h2>
    ${needsYou.length ? `<ul>${needsYouItems}</ul>` : '<div class="small">No open draft PRs detected.</div>'}
  </div>

  <div class="section">
    <h2>Timeline (resumes & regression checks)</h2>
    ${timelineItems ? `<ul>${timelineItems}</ul>` : '<div class="small">No RESUMED or REGRESSION CHECK lines found in the latest log.</div>'}
  </div>

  <div class="section">
    <h2>Regression checks</h2>
    <ul>${regressionItems}</ul>
  </div>

  <div class="section">
    <h2>SonarQube result for PRs</h2>
    ${prSonarRows ? `<table><thead><tr><th>PR</th><th>Head</th><th>State</th><th>Sonar</th></tr></thead><tbody>${prSonarRows}</tbody></table>` : '<div class="small">No PRs found.</div>'}
  </div>
</body>
</html>`;

  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  fs.writeFileSync(REPORT_PATH, html, 'utf8');

  console.log(REPORT_PATH);
  console.log(`Fixed: ${fixedD.length}`);
  console.log(`Rejected: ${rejectedD.length}`);
  console.log(`Failed: ${failedD.length}`);
  console.log(`Needs you: ${needsYou.length}`);
}

main();
