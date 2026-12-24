import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

import { GH } from './bin-paths.js';
import { readTirionAuditRecords } from './tirion-worker.js';

function safeJsonParse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function readJsonSafe(p) {
  try {
    if (!fs.existsSync(p)) return undefined;
    return safeJsonParse(fs.readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
}

function htmlEscape(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function formatDurationMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'n/a';
  const sec = Math.floor(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtNumOrNa(n, suffix = '') {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 'n/a';
  return `${n}${suffix}`;
}

export function discoverLogFiles(runsDir = path.resolve('runs')) {
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs.readdirSync(runsDir);
  const nightLogs = entries
    .filter((f) => /^night-.*\.log$/.test(f))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => path.join(runsDir, f));
  if (nightLogs.length > 0) return nightLogs;

  const fallback = path.join(runsDir, 'run-2-night-shift.log');
  return fs.existsSync(fallback) ? [fallback] : [];
}

/**
 * Parses real persisted QueryNight log output into structured run telemetry.
 */
export function parseNightLogText(rawText) {
  const lines = String(rawText ?? '').split(/\r?\n/).filter(Boolean);
  let startTs = null;
  let endTs = null;
  let activeQuery = null;

  const cycleIds = new Set();
  const completedCycles = new Set();
  const queriesInspected = new Set();
  const baselineByQuery = {};
  const latestMsByQuery = {};
  const optimized = new Map();
  const rejected = new Map();
  const regressionChecks = [];
  const recoveryEvents = [];
  const prEvents = [];
  let fixerInvocations = 0;
  let toolingFailureCount = 0;

  for (const line of lines) {
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx < 20 || spaceIdx > 32) continue;
    const ts = line.slice(0, spaceIdx);
    if (!ts.endsWith('Z') || Number.isNaN(Date.parse(ts))) continue;
    const body = line.slice(spaceIdx + 1).trimStart();

    if (!startTs) startTs = ts;
    endTs = ts;

    const cycleBegin = /^CYCLE\s+(cycle-\d+)\s+begin/.exec(body);
    if (cycleBegin) cycleIds.add(cycleBegin[1]);

    const cycleEnd = /^CYCLE\s+(cycle-\d+)\s+(?:end|complete)/.exec(body);
    if (cycleEnd && !body.includes('not completed')) completedCycles.add(cycleEnd[1]);

    const queryTiming = /^QUERY\s+([^\s]+)\s+time_ms=(\d+(?:\.\d+)?)\s+row_count=(\d+)/.exec(body);
    if (queryTiming) {
      const [, qName, msStr] = queryTiming;
      const ms = Number(msStr);
      queriesInspected.add(qName);
      if (baselineByQuery[qName] === undefined) baselineByQuery[qName] = ms;
      latestMsByQuery[qName] = ms;
    }

    const fixerStart = /^STEP\s+fixer\s+start\b.*\bquery=([^\s]+)/.exec(body);
    if (fixerStart) {
      fixerInvocations += 1;
      activeQuery = fixerStart[1];
    }

    const proverStart = /^STEP\s+prover\s+start\b.*\bquery=([^\s]+)/.exec(body);
    if (proverStart) {
      activeQuery = proverStart[1];
    }

    const proverDone = /^STEP\s+prover\s+done\s+pass=(true|false)\s+speedup=([^\s]+)/.exec(body);
    if (proverDone && activeQuery) {
      const pass = proverDone[1] === 'true';
      const spdRaw = proverDone[2].replace(/x$/, '');
      const speedup = Number.isFinite(Number(spdRaw)) ? Number(spdRaw) : null;
      const baseMs = baselineByQuery[activeQuery] ?? null;
      const newMs =
        typeof baseMs === 'number' && typeof speedup === 'number' && speedup > 0
          ? Math.round(baseMs / speedup)
          : null;

      if (pass) {
        optimized.set(activeQuery, {
          query: activeQuery,
          baselineMs: baseMs,
          newMs,
          speedup,
          source: 'log',
        });
        rejected.delete(activeQuery);
      } else if (!optimized.has(activeQuery)) {
        rejected.set(activeQuery, {
          query: activeQuery,
          reason: speedup !== null ? `speedup ${speedup}x below 2x gate` : 'prover did not pass',
          speedup,
        });
      }
    }

    if (body.startsWith('TOOLING FAILURE') || body.includes('PAUSE whole loop')) {
      toolingFailureCount += 1;
    }

    if (body.startsWith('RESUMED ') || body.startsWith('OMEGA RECOVERY')) {
      recoveryEvents.push({ ts, detail: body });
    }

    const regMatch = /^REGRESSION CHECK\s+([^\s]+)\s+speedup=([0-9.]+)x\s+(\S+)/.exec(body);
    if (regMatch) {
      regressionChecks.push({
        ts,
        query: regMatch[1],
        speedup: Number(regMatch[2]),
        status: regMatch[3],
      });
    }

    const prReuse = /^PR (?:reuse|opened|created)\b.*\bquery=([^\s]+)\s+prNumber=(\d+)/.exec(body);
    if (prReuse) {
      prEvents.push({ ts, query: prReuse[1], prNumber: Number(prReuse[2]) });
    }
  }

  return {
    lineCount: lines.length,
    startTs,
    endTs,
    totalCycles: cycleIds.size || null,
    completedCycles: completedCycles.size || null,
    queriesInspected: [...queriesInspected].sort((a, b) => a.localeCompare(b)),
    baselineByQuery,
    latestMsByQuery,
    optimizedByQuery: Object.fromEntries(optimized),
    rejectedByQuery: Object.fromEntries(rejected),
    regressionChecks,
    recoveryEvents,
    prEvents,
    fixerInvocations: lines.length > 0 ? fixerInvocations : null,
    toolingFailureCount: lines.length > 0 ? toolingFailureCount : null,
  };
}

function collectProofFiles(artifactsDir = path.resolve('artifacts')) {
  if (!fs.existsSync(artifactsDir)) return {};
  const out = {};
  for (const file of fs.readdirSync(artifactsDir)) {
    if (!/^proof-.*\.json$/.test(file)) continue;
    const data = readJsonSafe(path.join(artifactsDir, file));
    if (data?.query) out[data.query] = data;
  }
  return out;
}

async function fetchGitHubPrs({ offline = false, repo = process.env.QN_GITHUB_REPO || 'Shubhamver45/querynight' } = {}) {
  if (offline) return [];
  if (GH) {
    try {
      const out = execFileSync(
        GH,
        ['pr', 'list', '--state', 'all', '--json', 'number,title,state,isDraft,headRefName,url,updatedAt', '--limit', '100'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const parsed = safeJsonParse(out);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Fall back to public GitHub REST API below when gh CLI is unauthenticated
    }
  }

  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/pulls?state=all&per_page=50`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'querynight-report' },
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data.map((p) => ({
      number: p.number,
      title: p.title,
      state: String(p.state ?? '').toUpperCase(),
      isDraft: Boolean(p.draft),
      headRefName: p.head?.ref ?? '',
      url: p.html_url,
      updatedAt: p.updated_at,
    }));
  } catch {
    return [];
  }
}

/**
 * Pure report builder deriving all 17 hackathon Morning Report sections exclusively from
 * real persisted files (state.json, night logs, proof JSONs, Tirion JSONL, Omega store, Sonar evidence).
 * Missing telemetry remains `null` ('unavailable'), never coerced to `0`.
 */
export function buildMorningReportModel({
  runsDir = path.resolve('runs'),
  artifactsDir = path.resolve('artifacts'),
  stateData,
  logText,
  tirionRecords,
  proofsByQuery,
  omegaRuns,
  sonarEvidence,
  prs,
} = {}) {
  const resolvedState = stateData ?? readJsonSafe(path.join(runsDir, 'state.json')) ?? null;
  const resolvedLogFiles = discoverLogFiles(runsDir);
  const resolvedLogText =
    logText !== undefined
      ? logText
      : resolvedLogFiles.length > 0
        ? fs.readFileSync(resolvedLogFiles[resolvedLogFiles.length - 1], 'utf8')
        : null;
  const parsedLog = resolvedLogText ? parseNightLogText(resolvedLogText) : null;

  const auditPath = path.join(runsDir, 'tirion-audit.jsonl');
  const resolvedAudit =
    tirionRecords !== undefined
      ? tirionRecords
      : fs.existsSync(auditPath)
        ? readTirionAuditRecords(auditPath)
        : null;

  const resolvedProofs = proofsByQuery ?? collectProofFiles(artifactsDir);
  const resolvedSonar =
    sonarEvidence ?? readJsonSafe(path.join(artifactsDir, 'sonarqube-evidence', 'evidence-report.json')) ?? null;
  const resolvedPrs = prs ?? [];

  const activeRunId = resolvedState?.activeRunId ?? null;
  const activeRun = activeRunId ? resolvedState?.runs?.[activeRunId] : null;
  const stateCycles = activeRun?.cycles ?? {};
  const stateCycleIds = Object.keys(stateCycles);

  // Compute start/end/cycles safely without turning missing data into 0
  let startedAt = parsedLog?.startTs ?? null;
  let endedAt = parsedLog?.endTs ?? null;
  if (stateCycleIds.length > 0) {
    let minMs = Infinity;
    let maxMs = -Infinity;
    for (const cid of stateCycleIds) {
      const c = stateCycles[cid];
      if (typeof c?.startedAt === 'number') minMs = Math.min(minMs, c.startedAt);
      if (typeof c?.completedAt === 'number') maxMs = Math.max(maxMs, c.completedAt);
    }
    if (Number.isFinite(minMs)) startedAt = new Date(minMs).toISOString();
    if (Number.isFinite(maxMs)) endedAt = new Date(maxMs).toISOString();
  }

  const totalCycles =
    stateCycleIds.length > 0 ? stateCycleIds.length : parsedLog?.totalCycles ?? null;
  const completedCycles =
    stateCycleIds.length > 0
      ? stateCycleIds.filter((cid) => stateCycles[cid]?.completed === true).length
      : parsedLog?.completedCycles ?? null;

  // Aggregate per-query inspection, baseline/new timings, and prover pass/reject state
  const inspectedSet = new Set(parsedLog?.queriesInspected ?? []);
  const optimizedMap = new Map(Object.entries(parsedLog?.optimizedByQuery ?? {}));
  const rejectedMap = new Map(Object.entries(parsedLog?.rejectedByQuery ?? {}));
  const baselineByQuery = { ...(parsedLog?.baselineByQuery ?? {}) };

  // Merge state.json cycle steps (truthful source during active/recent runs)
  const stateCycleSorted = [...stateCycleIds].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const cid of stateCycleSorted) {
    const cycle = stateCycles[cid];
    for (const q of cycle?.slowQueries ?? []) inspectedSet.add(q);
    for (const [k, stepObj] of Object.entries(cycle?.steps ?? {})) {
      const pv = stepObj?.value?.proverValue;
      if (!pv || !pv.query) continue;
      inspectedSet.add(pv.query);
      const origMs = pv?.original?.median_ms;
      const fixedMs = pv?.fixed?.median_ms;
      const spd =
        typeof pv?.speedup === 'number'
          ? pv.speedup
          : typeof origMs === 'number' && typeof fixedMs === 'number' && fixedMs > 0
            ? Number((origMs / fixedMs).toFixed(2))
            : null;
      if (typeof origMs === 'number' && baselineByQuery[pv.query] === undefined) {
        baselineByQuery[pv.query] = origMs;
      }

      if (pv.pass === true) {
        optimizedMap.set(pv.query, {
          query: pv.query,
          baselineMs: origMs ?? baselineByQuery[pv.query] ?? null,
          newMs: fixedMs ?? null,
          speedup: spd,
          fixerBranch: pv.fixerBranch ?? null,
          source: 'state',
        });
        rejectedMap.delete(pv.query);
      } else if (!optimizedMap.has(pv.query)) {
        rejectedMap.set(pv.query, {
          query: pv.query,
          reason: pv.error || (pv.rowsMatch === false ? 'rows differed' : `speedup ${spd ?? 'n/a'}x below 2x gate`),
          speedup: spd,
        });
      }
    }
  }

  // Merge proof JSONs when present on disk (fixes Fixed: 0 even offline without GH)
  for (const [qName, proof] of Object.entries(resolvedProofs)) {
    inspectedSet.add(qName);
    const origMs = proof?.original?.median_ms ?? baselineByQuery[qName] ?? null;
    const fixedMs = proof?.fixed?.median_ms ?? null;
    const spd =
      typeof proof?.speedup === 'number'
        ? proof.speedup
        : typeof origMs === 'number' && typeof fixedMs === 'number' && fixedMs > 0
          ? Number((origMs / fixedMs).toFixed(2))
          : null;
    if (origMs !== null && baselineByQuery[qName] === undefined) {
      baselineByQuery[qName] = origMs;
    }

    if (proof.pass === true) {
      optimizedMap.set(qName, {
        query: qName,
        baselineMs: origMs,
        newMs: fixedMs,
        speedup: spd,
        fixerBranch: proof.fixerBranch ?? null,
        source: 'proof_artifact',
      });
      rejectedMap.delete(qName);
    } else if (!optimizedMap.has(qName)) {
      rejectedMap.set(qName, {
        query: qName,
        reason: proof.error || (proof.rowsMatch === false ? 'rows differed' : 'below 2x gate'),
        speedup: spd,
      });
    }
  }

  const optimizedQueries = [...optimizedMap.values()].sort((a, b) => a.query.localeCompare(b.query));
  const rejectedQueries = [...rejectedMap.values()].sort((a, b) => a.query.localeCompare(b.query));
  const queriesInspected = [...inspectedSet].sort((a, b) => a.localeCompare(b));

  const tirionExecutions =
    resolvedAudit !== null ? resolvedAudit.length : parsedLog?.fixerInvocations ?? null;
  const modelFailures =
    resolvedAudit !== null
      ? resolvedAudit.filter(
          (r) =>
            r.status === 'failed' &&
            ['model_rate_limit', 'model_provider_error', 'tool_timeout', 'tool_execution_error'].includes(r.errorCategory),
        ).length
      : parsedLog?.toolingFailureCount ?? null;

  const omegaRecoveryEvents = [
    ...(parsedLog?.recoveryEvents ?? []),
    ...((omegaRuns ?? [])
      .filter((r) => r?.metadata?.resumedFromRunId || (r?.metadata?.workflowRunLineage?.length ?? 0) > 0)
      .map((r) => ({
        ts: r.updatedAt,
        detail: `Omega run ${r.id} resumed from ${r.metadata?.resumedFromRunId ?? 'checkpoint'} (${r.status})`,
      }))),
  ];

  const draftPrLinks = resolvedPrs.map((pr) => ({
    number: pr.number,
    title: pr.title,
    state: pr.state,
    isDraft: Boolean(pr.isDraft),
    headRefName: pr.headRefName,
    url: pr.url,
  }));

  const risks = [];
  if (rejectedQueries.length > 0) {
    risks.push(`${rejectedQueries.length} slow query(ies) did not meet the strict >=2x speedup/equivalence gate (${rejectedQueries.map((r) => r.query).join(', ')}).`);
  }
  const degradedChecks = (parsedLog?.regressionChecks ?? []).filter((r) => r.status !== 'ok');
  if (degradedChecks.length > 0) {
    risks.push(`${degradedChecks.length} regression check(s) reported degraded speedup.`);
  }
  if (!resolvedSonar) {
    risks.push('SonarQube evidence file not fetched locally yet (`artifacts/sonarqube-evidence/evidence-report.json`).');
  } else if (resolvedSonar.qualityGate?.status !== 'OK') {
    risks.push(`SonarQube Quality Gate status is ${resolvedSonar.qualityGate?.status ?? 'UNKNOWN'}.`);
  }

  const actions = [];
  for (const pr of draftPrLinks.filter((p) => String(p.state).toUpperCase() === 'OPEN')) {
    actions.push(`Review open PR #${pr.number} (${pr.title}) and merge manually if appropriate.`);
  }
  for (const rq of rejectedQueries) {
    actions.push(`Investigate \`${rq.query}\` (${rq.reason}) for composite index or schema adjustments.`);
  }

  const durationMs =
    startedAt && endedAt ? new Date(endedAt).getTime() - new Date(startedAt).getTime() : null;

  return {
    title: 'QUERYNIGHT — NIGHT SHIFT MORNING REPORT',
    generatedAt: new Date().toISOString(),
    runId: activeRunId ?? (resolvedLogFiles.length ? path.basename(resolvedLogFiles[resolvedLogFiles.length - 1]) : null),
    sources: {
      hasStateFile: Boolean(resolvedState),
      logFiles: resolvedLogFiles.map((f) => path.basename(f)),
      hasTirionAudit: resolvedAudit !== null,
      hasSonarEvidence: Boolean(resolvedSonar),
    },
    timestamps: {
      startedAt,
      endedAt,
      durationMs,
      durationFormatted: formatDurationMs(durationMs),
    },
    cycles: {
      total: totalCycles,
      completed: completedCycles,
    },
    queries: {
      inspectedCount: queriesInspected.length > 0 ? queriesInspected.length : null,
      inspected: queriesInspected,
      optimizedCount: optimizedQueries.length,
      optimized: optimizedQueries,
      rejectedCount: rejectedQueries.length,
      rejected: rejectedQueries,
      baselineByQuery,
    },
    regressionChecks: parsedLog?.regressionChecks ?? [],
    tirion: {
      executions: tirionExecutions,
      modelFailures,
      auditRecords: resolvedAudit ?? [],
    },
    omegaRecoveryEvents,
    sonarQube: resolvedSonar
      ? {
          status: resolvedSonar.qualityGate?.status ?? 'UNKNOWN',
          commitSha: resolvedSonar.commitSha ?? null,
          analysisDate: resolvedSonar.analysisDate ?? null,
          openIssuesTotal: resolvedSonar.openIssuesTotal ?? null,
        }
      : null,
    draftPrLinks,
    outstandingRisks: risks,
    recommendedHumanActions: actions,
  };
}

export function renderMorningReportMarkdown(m) {
  const baselineLines = Object.entries(m.queries.baselineByQuery)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([q, ms]) => `- \`${q}\`: ${fmtNumOrNa(ms, ' ms')}`);

  const optLines = m.queries.optimized.map(
    (o) =>
      `- \`${o.query}\`: baseline ${fmtNumOrNa(o.baselineMs, ' ms')} -> new ${fmtNumOrNa(o.newMs, ' ms')} (**${o.speedup !== null ? `${o.speedup.toFixed(2)}x` : 'n/a'}** faster)`,
  );

  const rejLines = m.queries.rejected.map(
    (r) => `- \`${r.query}\`: rejected (${r.reason})`,
  );

  const regSummary = m.regressionChecks.length
    ? `${m.regressionChecks.length} check(s) recorded; latest: ${m.regressionChecks
        .slice(-3)
        .map((c) => `\`${c.query}\` ${c.speedup}x (${c.status})`)
        .join(', ')}`
    : 'None recorded in inspected log.';

  const sonarTxt = m.sonarQube
    ? `${m.sonarQube.status} (commit \`${m.sonarQube.commitSha ?? 'n/a'}\`, open issues=${m.sonarQube.openIssuesTotal ?? 'n/a'})`
    : 'Unavailable (not fetched or offline)';

  const prLines = m.draftPrLinks.length
    ? m.draftPrLinks.map((p) => `- [#${p.number}](${p.url}) — ${p.title} (${p.state}${p.isDraft ? ', draft' : ''})`)
    : ['No PRs resolved via GitHub CLI in current environment.'];

  const recLines = m.omegaRecoveryEvents.length
    ? m.omegaRecoveryEvents.slice(-15).map((e) => `- \`${e.ts}\` — ${e.detail}`)
    : ['None recorded in inspected run.'];

  return [
    `# ${m.title}`,
    '',
    '## 1. Run Summary',
    `- **Run source / ID:** \`${m.runId ?? 'unavailable'}\``,
    `- **Generated at:** ${m.generatedAt}`,
    `- **Cycles:** ${m.cycles.total ?? 'unavailable'} total / ${m.cycles.completed ?? 'unavailable'} completed`,
    `- **Queries optimized:** ${m.queries.optimizedCount} | **Rejected:** ${m.queries.rejectedCount}`,
    '',
    '## 2. Run Start and End Timestamps',
    `- **Start:** ${m.timestamps.startedAt ?? 'unavailable'}`,
    `- **End:** ${m.timestamps.endedAt ?? 'unavailable'}`,
    `- **Duration:** ${m.timestamps.durationFormatted}`,
    '',
    '## 3. Total Cycles',
    `- **Total cycles observed:** ${m.cycles.total ?? 'unavailable'}`,
    '',
    '## 4. Total Queries Inspected',
    `- **Count:** ${m.queries.inspectedCount ?? 'unavailable'}`,
    `- **Queries:** ${m.queries.inspected.length ? m.queries.inspected.map((q) => `\`${q}\``).join(', ') : 'unavailable'}`,
    '',
    '## 5. Queries Optimized Successfully',
    ...(optLines.length ? optLines : ['- None recorded in inspected run.']),
    '',
    '## 6. Queries Rejected',
    ...(rejLines.length ? rejLines : ['- None rejected in inspected run.']),
    '',
    '## 7. Baseline Execution Times',
    ...(baselineLines.length ? baselineLines : ['- Unavailable']),
    '',
    '## 8. New Execution Times',
    ...(optLines.length
      ? m.queries.optimized.map((o) => `- \`${o.query}\`: ${fmtNumOrNa(o.newMs, ' ms')}`)
      : ['- No verified winning rewrites in inspected run.']),
    '',
    '## 9. Actual Speedup Ratios',
    ...(optLines.length
      ? m.queries.optimized.map(
          (o) => `- \`${o.query}\`: ${o.speedup !== null ? `${o.speedup.toFixed(2)}x` : 'unavailable'}`,
        )
      : ['- Unavailable']),
    '',
    '## 10. Regression Checks',
    `- ${regSummary}`,
    '',
    '## 11. Tirion Executions',
    `- **Total invocations observed:** ${m.tirion.executions ?? 'unavailable'}`,
    '',
    '## 12. Model Failures',
    `- **Total tooling / model / quota events observed:** ${m.tirion.modelFailures ?? 'unavailable'}`,
    '',
    '## 13. Omega Recovery Events',
    ...recLines,
    '',
    '## 14. SonarQube Quality-Gate Result',
    `- **Status:** ${sonarTxt}`,
    '',
    '## 15. Draft PR Links',
    ...prLines,
    '',
    '## 16. Outstanding Risks',
    ...(m.outstandingRisks.length ? m.outstandingRisks.map((r) => `- ${r}`) : ['- No critical risks flagged.']),
    '',
    '## 17. Recommended Human Actions',
    ...(m.recommendedHumanActions.length
      ? m.recommendedHumanActions.map((a) => `- ${a}`)
      : ['- No immediate manual intervention required.']),
    '',
  ].join('\n');
}

export function renderMorningReportHtml(m) {
  const optRows = m.queries.optimized
    .map(
      (o) =>
        `<tr><td>${htmlEscape(o.query)}</td><td>${htmlEscape(fmtNumOrNa(o.baselineMs, ' ms'))}</td><td>${htmlEscape(
          fmtNumOrNa(o.newMs, ' ms'),
        )}</td><td><b>${htmlEscape(o.speedup !== null ? `${o.speedup.toFixed(2)}x` : 'n/a')}</b></td></tr>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>QueryNight Morning Report</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; padding: 20px; color: #111827; max-width: 960px; margin: 0 auto; }
    h1 { font-size: 20px; margin-bottom: 6px; }
    h2 { font-size: 15px; margin-top: 20px; border-bottom: 1px solid #e5e7eb; padding-bottom: 4px; }
    .meta { color: #4b5563; font-size: 13px; margin-bottom: 16px; }
    .kpis { display: grid; grid-template-columns: repeat(4, minmax(120px, 1fr)); gap: 10px; margin-bottom: 16px; }
    .card { border: 1px solid #e5e7eb; border-radius: 6px; padding: 10px; background: #f9fafb; }
    .card .lbl { font-size: 12px; color: #6b7280; }
    .card .val { font-size: 18px; font-weight: 700; margin-top: 2px; }
    table { border-collapse: collapse; width: 100%; font-size: 13px; }
    th, td { border: 1px solid #e5e7eb; padding: 8px; text-align: left; }
    th { background: #f3f4f6; }
  </style>
</head>
<body>
  <h1>${htmlEscape(m.title)}</h1>
  <div class="meta">Run: <code>${htmlEscape(m.runId ?? 'unavailable')}</code> | Start: ${htmlEscape(m.timestamps.startedAt ?? 'n/a')} | End: ${htmlEscape(m.timestamps.endedAt ?? 'n/a')} | Duration: ${htmlEscape(m.timestamps.durationFormatted)}</div>
  <div class="kpis">
    <div class="card"><div class="lbl">Cycles</div><div class="val">${htmlEscape(String(m.cycles.total ?? 'n/a'))}</div></div>
    <div class="card"><div class="lbl">Optimized</div><div class="val">${htmlEscape(String(m.queries.optimizedCount))}</div></div>
    <div class="card"><div class="lbl">Rejected</div><div class="val">${htmlEscape(String(m.queries.rejectedCount))}</div></div>
    <div class="card"><div class="lbl">SonarQube Gate</div><div class="val">${htmlEscape(m.sonarQube?.status ?? 'n/a')}</div></div>
  </div>
  <h2>Queries Optimized Successfully</h2>
  ${optRows ? `<table><thead><tr><th>Query</th><th>Baseline</th><th>New</th><th>Speedup</th></tr></thead><tbody>${optRows}</tbody></table>` : '<p>None recorded.</p>'}
  <h2>Queries Rejected</h2>
  <ul>${m.queries.rejected.map((r) => `<li><code>${htmlEscape(r.query)}</code> — ${htmlEscape(r.reason)}</li>`).join('') || '<li>None</li>'}</ul>
  <h2>Omega Recovery Events</h2>
  <ul>${m.omegaRecoveryEvents.map((e) => `<li><code>${htmlEscape(e.ts)}</code> ${htmlEscape(e.detail)}</li>`).join('') || '<li>None</li>'}</ul>
  <h2>Draft &amp; Recent PRs</h2>
  <ul>${m.draftPrLinks.map((p) => `<li><a href="${htmlEscape(p.url)}">#${htmlEscape(String(p.number))}</a> — ${htmlEscape(p.title)} (${htmlEscape(String(p.state))}${p.isDraft ? ', draft' : ''})</li>`).join('') || '<li>None</li>'}</ul>
</body>
</html>`;
}

export async function generateMorningReport({
  runsDir = path.resolve('runs'),
  artifactsDir = path.resolve('artifacts'),
  offline = false,
} = {}) {
  const prs = await fetchGitHubPrs({ offline });
  const model = buildMorningReportModel({ runsDir, artifactsDir, prs });

  fs.mkdirSync(artifactsDir, { recursive: true });
  const mdPath = path.join(artifactsDir, 'morning-report.md');
  const jsonPath = path.join(artifactsDir, 'morning-report.json');
  const htmlPath = path.join(artifactsDir, 'morning-report.html');

  fs.writeFileSync(mdPath, renderMorningReportMarkdown(model), 'utf8');
  fs.writeFileSync(jsonPath, JSON.stringify(model, null, 2), 'utf8');
  fs.writeFileSync(htmlPath, renderMorningReportHtml(model), 'utf8');

  return { model, mdPath, jsonPath, htmlPath };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const offline = process.argv.includes('--offline');
  const { model, mdPath, jsonPath, htmlPath } = await generateMorningReport({ offline });
  console.log(mdPath);
  console.log(jsonPath);
  console.log(htmlPath);
  console.log(`Fixed: ${model.queries.optimizedCount}`);
  console.log(`Rejected: ${model.queries.rejectedCount}`);
  console.log(`TirionExecutions: ${model.tirion.executions ?? 'unavailable'}`);
  console.log(`ModelFailures: ${model.tirion.modelFailures ?? 'unavailable'}`);
}
