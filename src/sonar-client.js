import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';

import { GH, requireBinary } from './bin-paths.js';

export const DEFAULT_SONAR_BASE_URL = 'https://sonarcloud.io';
export const DEFAULT_SONAR_PROJECT_KEY = process.env.QN_SONAR_PROJECT_KEY || 'Shubhamver45_querynight';

const SEVERITY_RANK = {
  BLOCKER: 0,
  CRITICAL: 1,
  MAJOR: 2,
  MINOR: 3,
  INFO: 4,
};

const TYPE_RANK = {
  VULNERABILITY: 0,
  SECURITY_HOTSPOT: 1,
  BUG: 2,
  CODE_SMELL: 3,
};

function sonarAuthHeaders(token = process.env.SONAR_TOKEN) {
  if (!token) return {};
  return {
    Authorization: `Bearer ${token}`,
  };
}

async function sonarGetJson(url, { token = process.env.SONAR_TOKEN, fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: {
        Accept: 'application/json',
        ...sonarAuthHeaders(token),
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`SonarCloud HTTP ${res.status} on ${url}: ${body.slice(0, 200)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function buildSonarQueryUrl(baseUrl, apiPath, params = {}) {
  let cleanBase = String(baseUrl ?? '');
  while (cleanBase.endsWith('/')) {
    cleanBase = cleanBase.slice(0, -1);
  }
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      qs.set(k, String(v));
    }
  }
  const query = qs.toString();
  return `${cleanBase}${apiPath}${query ? `?${query}` : ''}`;
}

export async function fetchQualityGateStatus({
  projectKey = DEFAULT_SONAR_PROJECT_KEY,
  branch,
  pullRequest,
  baseUrl = DEFAULT_SONAR_BASE_URL,
  token = process.env.SONAR_TOKEN,
  fetchImpl = fetch,
} = {}) {
  const url = buildSonarQueryUrl(baseUrl, '/api/qualitygates/project_status', {
    projectKey,
    branch,
    pullRequest,
  });
  const data = await sonarGetJson(url, { token, fetchImpl });
  const status = data?.projectStatus?.status ?? 'UNKNOWN';
  return {
    projectKey,
    branch: branch ?? null,
    pullRequest: pullRequest ?? null,
    status,
    passed: status === 'OK',
    conditions: Array.isArray(data?.projectStatus?.conditions) ? data.projectStatus.conditions : [],
    fetchedAt: new Date().toISOString(),
  };
}

export async function fetchLatestAnalysis({
  projectKey = DEFAULT_SONAR_PROJECT_KEY,
  branch,
  pullRequest,
  baseUrl = DEFAULT_SONAR_BASE_URL,
  token = process.env.SONAR_TOKEN,
  fetchImpl = fetch,
} = {}) {
  const url = buildSonarQueryUrl(baseUrl, '/api/project_analyses/search', {
    project: projectKey,
    branch,
    pullRequest,
    ps: 5,
  });
  const data = await sonarGetJson(url, { token, fetchImpl });
  const analyses = Array.isArray(data?.analyses) ? data.analyses : [];
  const latest = analyses[0] ?? null;
  return {
    total: data?.paging?.total ?? analyses.length,
    latestKey: latest?.key ?? null,
    revision: latest?.revision ?? null,
    date: latest?.date ?? null,
    analyses,
  };
}

export function sortIssuesByPriority(issues = []) {
  return [...issues].sort((a, b) => {
    const typeDiff = (TYPE_RANK[a.type] ?? 9) - (TYPE_RANK[b.type] ?? 9);
    if (typeDiff !== 0) return typeDiff;
    const sevDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sevDiff !== 0) return sevDiff;
    return String(a.component ?? '').localeCompare(String(b.component ?? ''));
  });
}

export async function fetchProjectIssues({
  projectKey = DEFAULT_SONAR_PROJECT_KEY,
  branch,
  pullRequest,
  resolved = 'false',
  baseUrl = DEFAULT_SONAR_BASE_URL,
  token = process.env.SONAR_TOKEN,
  fetchImpl = fetch,
} = {}) {
  const url = buildSonarQueryUrl(baseUrl, '/api/issues/search', {
    componentKeys: projectKey,
    branch,
    pullRequest,
    resolved,
    ps: 100,
  });
  const data = await sonarGetJson(url, { token, fetchImpl });
  const issues = sortIssuesByPriority(Array.isArray(data?.issues) ? data.issues : []);
  return {
    total: data?.total ?? issues.length,
    issues: issues.map((i) => ({
      key: i.key,
      rule: i.rule,
      severity: i.severity,
      type: i.type,
      status: i.status,
      component: i.component,
      line: i.line ?? null,
      message: i.message,
      creationDate: i.creationDate ?? null,
      updateDate: i.updateDate ?? null,
    })),
  };
}

export async function fetchHotspots({
  projectKey = DEFAULT_SONAR_PROJECT_KEY,
  branch,
  pullRequest,
  baseUrl = DEFAULT_SONAR_BASE_URL,
  token = process.env.SONAR_TOKEN,
  fetchImpl = fetch,
} = {}) {
  const url = buildSonarQueryUrl(baseUrl, '/api/hotspots/search', {
    projectKey,
    branch,
    pullRequest,
    ps: 50,
  });
  const data = await sonarGetJson(url, { token, fetchImpl });
  const hotspots = Array.isArray(data?.hotspots) ? data.hotspots : [];
  return {
    total: data?.paging?.total ?? hotspots.length,
    hotspots: hotspots.map((h) => ({
      key: h.key,
      status: h.status,
      vulnerabilityProbability: h.vulnerabilityProbability,
      securityCategory: h.securityCategory,
      component: h.component,
      line: h.line ?? null,
      message: h.message,
    })),
  };
}

export async function fetchMeasures({
  projectKey = DEFAULT_SONAR_PROJECT_KEY,
  branch,
  pullRequest,
  baseUrl = DEFAULT_SONAR_BASE_URL,
  token = process.env.SONAR_TOKEN,
  fetchImpl = fetch,
} = {}) {
  const url = buildSonarQueryUrl(baseUrl, '/api/measures/component', {
    component: projectKey,
    branch,
    pullRequest,
    metricKeys: 'bugs,vulnerabilities,code_smells,security_hotspots,duplicated_lines_density,ncloc,reliability_rating,security_rating,sqale_rating',
  });
  const data = await sonarGetJson(url, { token, fetchImpl });
  const measures = {};
  for (const m of data?.component?.measures ?? []) {
    measures[m.metric] = m.value;
  }
  return measures;
}

export function formatSonarFeedbackForTirion({ gateResult, issues = [], hotspots = [] } = {}) {
  const lines = [];
  if (gateResult && !gateResult.passed) {
    const failedConds = (gateResult.conditions ?? [])
      .filter((c) => c.status !== 'OK')
      .map((c) => `${c.metricKey}=${c.actualValue} (expected ${c.comparator} ${c.errorThreshold})`);
    lines.push(`Quality Gate ${gateResult.status}${failedConds.length ? `: ${failedConds.join(', ')}` : ''}`);
  }

  for (const item of sortIssuesByPriority(issues).slice(0, 8)) {
    const file = String(item.component ?? '').split(':').pop();
    lines.push(`- [${item.type}/${item.severity}] ${file}:${item.line ?? '?'} (${item.rule}) ${item.message}`);
  }

  for (const hs of hotspots.filter((h) => h.status !== 'REVIEWED').slice(0, 5)) {
    const file = String(hs.component ?? '').split(':').pop();
    lines.push(`- [SECURITY_HOTSPOT/${hs.vulnerabilityProbability}] ${file}:${hs.line ?? '?'} ${hs.message}`);
  }

  return lines.join('\n') || 'SonarQube quality gate did not pass.';
}

/**
 * Polls GitHub PR checks for SonarQube Cloud while also validating via SonarCloud API
 * (when PR analysis is indexed) that the exact commit SHA is green.
 */
export async function pollPrSonarCheck({
  prNumber,
  expectedSha = null,
  projectKey = DEFAULT_SONAR_PROJECT_KEY,
  ghBin = GH,
  pollIntervalMs = 15_000,
  maxWaitMs = 600_000,
} = {}) {
  const bin = requireBinary(ghBin, 'gh', 'QN_GH');
  const started = Date.now();

  while (Date.now() - started < maxWaitMs) {
    let stdout = '';
    try {
      stdout = execFileSync(
        bin,
        [
          'pr',
          'checks',
          String(prNumber),
          '--json',
          'name,bucket,state,description,link,workflow,completedAt',
          '--limit',
          '200',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (e) {
      const msg = `${e?.stdout ? String(e.stdout) : ''} ${e?.stderr ? String(e.stderr) : ''}`;
      if (/no checks reported/i.test(msg)) {
        await sleep(pollIntervalMs);
        continue;
      }
      throw e;
    }

    const trimmed = String(stdout ?? '').trim();
    let checks;
    try {
      checks = trimmed ? JSON.parse(trimmed) : [];
    } catch {
      checks = [];
    }

    const sonar = Array.isArray(checks)
      ? checks.find((c) => /sonar/i.test(c?.name || '') || /sonar/i.test(c?.workflow || ''))
      : null;

    if (!sonar) {
      await sleep(pollIntervalMs);
      continue;
    }

    const isPending =
      sonar.bucket === 'pending' ||
      (typeof sonar.state === 'string' && /pending|in[_ ]progress|queued/i.test(sonar.state));
    if (isPending) {
      await sleep(pollIntervalMs);
      continue;
    }

    const passedCheck = sonar.bucket === 'pass' || /pass|success/i.test(sonar.state || '');

    // Best-effort direct SonarCloud verification for exact commit SHA + actionable issues
    let apiGate = null;
    let apiAnalysis = null;
    let issues = [];
    try {
      apiAnalysis = await fetchLatestAnalysis({ projectKey, pullRequest: String(prNumber) });
      if (expectedSha && apiAnalysis.revision && apiAnalysis.revision !== expectedSha) {
        // Analyzed revision on SonarCloud is still stale vs newly pushed commit
        await sleep(pollIntervalMs);
        continue;
      }
      apiGate = await fetchQualityGateStatus({ projectKey, pullRequest: String(prNumber) });
      if (!apiGate.passed) {
        const issueRes = await fetchProjectIssues({ projectKey, pullRequest: String(prNumber), resolved: 'false' });
        issues = issueRes.issues;
      }
    } catch {
      // Public PR check fallback when SonarCloud API PR view is not yet indexed or private
    }

    const passed = apiGate ? (passedCheck && apiGate.passed) : passedCheck;

    return {
      status: passed ? 'OK' : 'ERROR',
      passed,
      timedOut: false,
      prNumber,
      commitSha: apiAnalysis?.revision ?? expectedSha,
      analyzedAt: apiAnalysis?.date ?? sonar.completedAt ?? new Date().toISOString(),
      bucket: sonar.bucket,
      state: sonar.state,
      description: sonar.description,
      link: sonar.link,
      gateResult: apiGate,
      issues,
    };
  }

  return {
    status: 'TIMEOUT',
    passed: false,
    timedOut: true,
    prNumber,
    commitSha: expectedSha,
    analyzedAt: new Date().toISOString(),
  };
}

export async function collectSonarEvidence({
  projectKey = DEFAULT_SONAR_PROJECT_KEY,
  branch,
  outputDir = path.resolve('artifacts', 'sonarqube-evidence'),
  token = process.env.SONAR_TOKEN,
  fetchImpl = fetch,
} = {}) {
  const [gate, latestAnalysis, openIssues, resolvedIssues, hotspots, measures] = await Promise.all([
    fetchQualityGateStatus({ projectKey, branch, token, fetchImpl }),
    fetchLatestAnalysis({ projectKey, branch, token, fetchImpl }),
    fetchProjectIssues({ projectKey, branch, resolved: 'false', token, fetchImpl }),
    fetchProjectIssues({ projectKey, branch, resolved: 'true', token, fetchImpl }),
    fetchHotspots({ projectKey, branch, token, fetchImpl }),
    fetchMeasures({ projectKey, branch, token, fetchImpl }),
  ]);

  const evidence = {
    projectKey,
    branch: branch ?? 'main',
    collectedAt: new Date().toISOString(),
    commitSha: latestAnalysis.revision,
    analysisDate: latestAnalysis.date,
    analysisKey: latestAnalysis.latestKey,
    qualityGate: gate,
    measures,
    openIssuesTotal: openIssues.total,
    openIssues: openIssues.issues,
    resolvedIssuesTotal: resolvedIssues.total,
    resolvedIssuesSample: resolvedIssues.issues.slice(0, 32),
    securityHotspotsTotal: hotspots.total,
    securityHotspots: hotspots.hotspots,
  };

  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'evidence-report.json'), JSON.stringify(evidence, null, 2), 'utf8');
  return evidence;
}
