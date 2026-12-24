# QueryNight — Night Shift Morning Report

**Project:** QueryNight: agents that rescue slow nightly MySQL reports  
**Run ID:** `night-2026-12-22T12-20-31-147Z`  
**Evidence:** [Run 2 log](../runs/run-2-night-shift.log)  
**Snapshot window (UTC):** 22 Dec 2026 12:20:31 – 23 Dec 2026 03:26:56  
**Observed runtime:** approximately 15 hours 6 minutes

> **Status note:** The log records 42 completed cycles and then continues with a heartbeat during the next 20-minute wait. It does not contain an explicit shutdown/STOP event. This report therefore describes the recorded 42-cycle snapshot, not a confirmed graceful shutdown.

## Executive summary

QueryNight monitored three slow MySQL report queries over 42 cycles. It produced a successful correctness-and-performance proof for the leading-wildcard product search query, while the other two optimization candidates did not meet the required 2× speedup threshold and were marked as given up.

The successful query required ongoing regression monitoring. The log records multiple drops below the 2× threshold, repair queues, and subsequent passing checks. This is an important limitation: a successful initial proof did not mean the optimization stayed above threshold on every later check.

## At a glance

| Measure | Recorded result |
|---|---:|
| Completed cycles | 42 |
| Observed runtime | ~15 h 6 min |
| Slow query patterns monitored per cycle | 3 |
| Query with a successful proof | 1 |
| Other candidates marked given up | 2 |
| Required speedup | ≥ 2.0× |
| Automatic merges | None recorded |

## Query outcomes

### 1. Leading-wildcard product search

**Query:** `slow_03_leading_wildcard_product_match`

- Initial proof passed at **2.01×**.
- Later repair proof passed at **2.11×**.
- A subsequent repair proof passed at **2.18×**.
- Regression checks repeatedly detected values below 2×, including **1.84×**, **1.94×**, **1.98×** and other degraded readings.
- The system queued repairs and later recorded passing regression checks, including **2.16×** at the final cycle.

**Assessment:** It achieved the required proof and later recovered above threshold, but it experienced real regressions. It should not be described as continuously stable throughout the run.

### 2. Correlated customer latest-order query

**Query:** `slow_01_correlated_customer_latest_completed_order`

- Multiple Fixer attempts were made.
- Prover results remained below 2×. Examples in the log include **1.16×**, **1.24×**, **1.72×**, **0.87×**, **1.22×**, **1.20×** and **1.16×**.
- Unsuccessful branches were cleaned up.
- The query was marked `given_up` and later retried on scheduled repair cycles, without reaching the required threshold in the recorded run.

**Assessment:** Rejected; no qualifying optimization was demonstrated.

### 3. Order-date calculation query

**Query:** `slow_02_function_on_order_date_with_expensive_math`

- Prover attempts recorded **1.34×** and **0.94×**.
- Neither met the 2× requirement.
- The candidate was marked `given_up`.

**Assessment:** Rejected; no qualifying optimization was demonstrated.

## What went wrong

1. Two query candidates did not reach the required 2× speedup despite multiple attempts.
2. The successful product-search optimization later regressed below the threshold several times.
3. A Tirion invocation timed out; the run logged it as a tooling failure and queued a later retry.
4. The product-search query needed repeated repair work rather than remaining above threshold on every regression check.
5. The log ends during a heartbeat wait after cycle 42; it does not record a graceful stop.

## Recovery, safety and human control

- Failed optimization branches were cleaned up after unsuccessful proofs.
- The PR step reused existing **draft PR #3** rather than creating a duplicate.
- No automatic merge is recorded.
- Performance acceptance remained tied to the 2× threshold; faster-but-insufficient candidates were not counted as successful.
- The run log is the source of truth for the measurements and outcomes in this report.

## Handover: what needs attention next

1. Review draft PR #3 and its proof evidence before considering any merge.
2. Investigate why the product-search optimization repeatedly fell below 2×.
3. Revisit the two rejected query plans; do not promote them without a fresh correctness and performance proof.
4. Improve Tirion timeout visibility/recovery so a stalled worker is easier to distinguish from a slow one.
5. Add an explicit run-finished event so future morning reports can distinguish a completed run from a process still waiting.

## Bottom line

The run demonstrated useful autonomous behavior: QueryNight found slow queries, attempted fixes, rejected optimizations that missed the performance target, detected regressions, queued repairs and avoided automatic merging.

It did **not** deliver three optimized queries, nor did the successful query remain above threshold on every check. The strongest result is one query with a valid ≥2× proof and later recovery checks, alongside two honest rejections and clear evidence of remaining reliability work.
