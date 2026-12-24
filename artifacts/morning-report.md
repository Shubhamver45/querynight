# QUERYNIGHT — NIGHT SHIFT MORNING REPORT

## 1. Run Summary
- **Run source / ID:** `run-2-night-shift.log`
- **Generated at:** 2026-12-24T04:06:04.463Z
- **Cycles:** 42 total / 42 completed
- **Queries optimized:** 1 | **Rejected:** 2

## 2. Run Start and End Timestamps
- **Start:** 2026-12-22T12:20:31.178Z
- **End:** 2026-12-23T03:26:56.255Z
- **Duration:** 15h 6m 25s

## 3. Total Cycles
- **Total cycles observed:** 42

## 4. Total Queries Inspected
- **Count:** 6
- **Queries:** `fast_01_top_products_by_revenue`, `fast_02_payment_totals_by_method_for_completed_orders`, `fast_03_customer_order_counts_and_revenue`, `slow_01_correlated_customer_latest_completed_order`, `slow_02_function_on_order_date_with_expensive_math`, `slow_03_leading_wildcard_product_match`

## 5. Queries Optimized Successfully
- `slow_03_leading_wildcard_product_match`: baseline 760 ms -> new 349 ms (**2.18x** faster)

## 6. Queries Rejected
- `slow_01_correlated_customer_latest_completed_order`: rejected (speedup 1.16x below 2x gate)
- `slow_02_function_on_order_date_with_expensive_math`: rejected (speedup 0.94x below 2x gate)

## 7. Baseline Execution Times
- `fast_01_top_products_by_revenue`: 25 ms
- `fast_02_payment_totals_by_method_for_completed_orders`: 80 ms
- `fast_03_customer_order_counts_and_revenue`: 86 ms
- `slow_01_correlated_customer_latest_completed_order`: 317 ms
- `slow_02_function_on_order_date_with_expensive_math`: 600 ms
- `slow_03_leading_wildcard_product_match`: 760 ms

## 8. New Execution Times
- `slow_03_leading_wildcard_product_match`: 349 ms

## 9. Actual Speedup Ratios
- `slow_03_leading_wildcard_product_match`: 2.18x

## 10. Regression Checks
- 42 check(s) recorded; latest: `slow_03_leading_wildcard_product_match` 2.15x (ok), `slow_03_leading_wildcard_product_match` 2.12x (ok), `slow_03_leading_wildcard_product_match` 2.16x (ok)

## 11. Tirion Executions
- **Total invocations observed:** 26

## 12. Model Failures
- **Total tooling / model / quota events observed:** 2

## 13. Omega Recovery Events
None recorded in inspected run.

## 14. SonarQube Quality-Gate Result
- **Status:** OK (commit `9acd2da7b5d0876a9192bc2c3a12f3cc20011d54`, open issues=0)

## 15. Draft PR Links
- [#3](https://github.com/Shubhamver45/querynight/pull/3) — Speed up slow_03_leading_wildcard_product_match: 2.22x faster (CLOSED, draft)
- [#2](https://github.com/Shubhamver45/querynight/pull/2) — Speed up slow_03_leading_wildcard_product_match: 2.51x faster (OPEN, draft)
- [#1](https://github.com/Shubhamver45/querynight/pull/1) — Speed up slow_03_leading_wildcard_product_match: 2.23x faster (CLOSED, draft)

## 16. Outstanding Risks
- 2 slow query(ies) did not meet the strict >=2x speedup/equivalence gate (slow_01_correlated_customer_latest_completed_order, slow_02_function_on_order_date_with_expensive_math).
- 4 regression check(s) reported degraded speedup.

## 17. Recommended Human Actions
- Review open PR #2 (Speed up slow_03_leading_wildcard_product_match: 2.51x faster) and merge manually if appropriate.
- Investigate `slow_01_correlated_customer_latest_completed_order` (speedup 1.16x below 2x gate) for composite index or schema adjustments.
- Investigate `slow_02_function_on_order_date_with_expensive_math` (speedup 0.94x below 2x gate) for composite index or schema adjustments.
