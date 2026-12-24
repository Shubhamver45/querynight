# SonarQube Cloud Evidence (`Shubhamver45_querynight`)

Collected directly via live SonarCloud REST API (`src/sonar-client.js -> collectSonarEvidence()`).

## Verified Quality Gate Summary (Current `main`)
- **Project key:** `Shubhamver45_querynight`
- **Dashboard:** https://sonarcloud.io/project/overview?id=Shubhamver45_querynight
- **Analyzed commit SHA:** `9acd2da7b5d0876a9192bc2c3a12f3cc20011d54`
- **Quality gate status:** `OK` (PASSED)
- **Raw JSON snapshot:** [`evidence-report.json`](./evidence-report.json)

## Metrics Snapshot
| Metric | Value | Threshold / Status |
|---|---|---|
| Reliability Rating | `1.0` (`0` bugs) | PASS (`<= 1`) |
| Security Rating | `1.0` (`0` vulnerabilities) | PASS (`<= 1`) |
| Maintainability Rating | `1.0` (`0` code smells) | PASS (`<= 1`) |
| Security Hotspots | `0` (`100%` reviewed) | PASS |
| Duplicated Lines Density | `0.8%` | PASS (`<= 3%`) |
| Lines of Code (`ncloc`) | `3,429` | — |

## Historical Initial Findings vs Resolved Fixes
Across the project's SonarCloud history (`32` total issues recorded in `evidence-report.json`), **32 of 32 are resolved/closed** on `main`, and **0 remain open**, including:
1. **`javascript:S2871` (Critical Bug, `src/report.js`):** Missing numeric/lexical comparator on `.sort()`. Fixed with explicit numeric/locale comparators across all modules.
2. **`javascript:S3923` (Major Bug, `src/night.js`):** Identical branches in conditional ternary. Resolved.
3. **`javascript:S8786` (Major Code Smell, `src/agents/fixer.js`, `src/agents/pr.js`):** Super-linear backtracking regex patterns. Simplified and bounded cleanly; comment stripping in `src/agents/prover.js` replaced with a linear scanner.
4. **`javascript:S4036` (Vulnerability, `fixer.js`, `pr.js`, `prover.js`, `fixprove.js`):** Unqualified `PATH` executable lookups. Replaced with fixed-directory + validated absolute binary resolution in `src/bin-paths.js` and `shell: false` execution.

## Upgrade Branch (`feat/nightshift-upgrade`, PR #4) Remediation Cycle
1. **Initial PR #4 scan (`eadfc7b`):** SonarQube Cloud Quality Gate passed (`OK`), while reporting **3 open Reliability issues (`javascript:S8786`, Medium severity)**:
   - `AaKmTWGAbARcHDM4lt9F`: `src/report.js:87` — backtracking timestamp regex
   - `AaKmTWFBbARcHDM4lt9E`: `src/sonar-client.js:55` — backtracking trailing-slash regex (`/\/+$/`)
   - `AaKmTWGDbARcHDM4lt9G`: `src/tirion-worker.js:53` — backtracking cost regex
2. **Fixes applied:** Replaced all three with bounded linear string operations (`indexOf` / `endsWith` loop / line scan) cleanly passing `npm test` (`16/16`) before re-scanning PR #4 on SonarQube Cloud.
