# QueryNight — Crash-Recovery Drill Evidence (Phase 11)

**Drill Date:** 2026-12-23  
**Mode:** Real live execution of `src/night.js` against local MySQL (`qn_sales` -> `qn_sales_test`), Omega `FileWorkflowRunStore` (`durability: 'sync'`), `FileOmegaDurableTaskJournalStore`, real `tirion --prompt` CLI, and live SonarCloud API (`--no-pr` used because `gh` is unauthenticated on this host; PR creation & duplicate guards verified separately via unit suite and `run-2-night-shift.log`).  
**Prior Historical Evidence Preserved:** [`evidence/pull-the-plug-demo.log`](../evidence/pull-the-plug-demo.log) and [`runs/run-2-night-shift.log`](../runs/run-2-night-shift.log) remain untouched.

---

## 1. Drill Protocol Executed

1. Launched isolated `node src/night.js --once --run-id crash-drill-2026 --state-dir runs/omega-sandbox-test/crash-drill --no-seed --no-pr`.
2. Observed Omega checkpoints flushing cleanly to `FileWorkflowRunStore`:
   - `superstep=0 next=watcher` (`2026-12-23T18:20:28.219Z`)
   - `superstep=1 next=doctor` (`2026-12-23T18:20:39.790Z`)
   - `superstep=2 next=fixer` (`2026-12-23T18:20:40.289Z`)
3. Sent real **`SIGKILL`** (`pid=46190`) at line 16 while `STEP fixer start` was executing (`slow_01_correlated_customer_latest_completed_order`).
4. Restarted the exact same command (`crash-drill-2026`) pointing at the persisted Omega store & state directory.

---

## 2. Verified Assertions

| Check | Result | Evidence |
|---|---|---|
| Completed `watcher` step skipped on restart | **PASS** | `STEP watcher start` count = `1` across both processes |
| Completed `doctor` step skipped on restart | **PASS** | `STEP doctor start` count = `1` across both processes |
| Interrupted `fixer` step resumed safely from Omega checkpoint | **PASS** | `RESUMED from incomplete cycle=cycle-1` -> resumed directly at `fixer` (`superstep=2`) |
| Real Tirion CLI execution + model failure isolation | **PASS** | `slow_01` classified `tool_execution_error` (`tirion-5a94c693...`); `slow_02` (`tirion-c4ea80ab...`) & `slow_03` (`tirion-c77c718d...`) committed isolated branches |
| Real Prover isolation & strict `>= 2x` gate | **PASS** | Rejected `slow_02` at `0.79x`; accepted `slow_03` at **`2.03x`** (`1116.19 ms -> 550.42 ms`, `200` ordered rows matching) + regression check `2.10x ok` |
| Live SonarCloud API check after workflow steps | **PASS** | `STEP sonar_validation status=OK commitSha=9acd2da7b5d0876a9192bc2c3a12f3cc20011d54` |
| Final Omega workflow status | **PASS** | Exit code `0`, `omegaStatus=succeeded mode=resumed_failed passed=1` |

---

## 3. Complete Unedited Drill Log (`runs/omega-sandbox-test/crash-drill/night-crash-drill-2026.log`)

```text
2026-12-23T18:20:28.168Z START runId=crash-drill-2026 once=true stateDir=/Users/shubham/Desktop/NEW/querynight-upstream/runs/omega-sandbox-test/crash-drill
2026-12-23T18:20:28.183Z CYCLE cycle-1 begin
2026-12-23T18:20:28.219Z OMEGA CHECKPOINT id=workflow_checkpoint_3f2a2d1e-c41a-47ff-8ba8-97bc3bcd5b9a superstep=0 next=watcher
2026-12-23T18:20:28.234Z STEP watcher start
2026-12-23T18:20:39.767Z QUERY fast_01_top_products_by_revenue time_ms=35 row_count=10
2026-12-23T18:20:39.768Z QUERY fast_02_payment_totals_by_method_for_completed_orders time_ms=119 row_count=3
2026-12-23T18:20:39.768Z QUERY fast_03_customer_order_counts_and_revenue time_ms=131 row_count=20
2026-12-23T18:20:39.768Z QUERY slow_01_correlated_customer_latest_completed_order time_ms=475 row_count=5000
2026-12-23T18:20:39.768Z QUERY slow_02_function_on_order_date_with_expensive_math time_ms=860 row_count=500
2026-12-23T18:20:39.768Z QUERY slow_03_leading_wildcard_product_match time_ms=1156 row_count=200
2026-12-23T18:20:39.776Z STEP watcher done slowQueries=3
2026-12-23T18:20:39.790Z OMEGA CHECKPOINT id=workflow_checkpoint_bbb48b08-e66f-4597-8d29-254efd098aca superstep=1 next=doctor
2026-12-23T18:20:39.811Z STEP doctor start
2026-12-23T18:20:40.274Z STEP doctor done diagnosed=3
2026-12-23T18:20:40.289Z OMEGA CHECKPOINT id=workflow_checkpoint_c0ff2a52-b28c-4d4c-b5cb-18a1f6107148 superstep=2 next=fixer
2026-12-23T18:20:40.312Z STEP fixer start attempt=1 query=slow_01_correlated_customer_latest_completed_order
=== SIGKILL SENT TO pid=46190 HERE ===
2026-12-23T18:20:45.514Z START runId=crash-drill-2026 once=true stateDir=/Users/shubham/Desktop/NEW/querynight-upstream/runs/omega-sandbox-test/crash-drill
2026-12-23T18:20:45.530Z CYCLE cycle-1 begin
2026-12-23T18:20:45.530Z RESUMED from incomplete cycle=cycle-1
2026-12-23T18:20:45.582Z STEP fixer start attempt=1 query=slow_01_correlated_customer_latest_completed_order
2026-12-23T18:23:14.451Z TOOLING FAILURE query=slow_01_correlated_customer_latest_completed_order category=tool_execution_error count=1
2026-12-23T18:23:14.451Z STEP fixer start attempt=1 query=slow_02_function_on_order_date_with_expensive_math
2026-12-23T18:24:46.161Z STEP fixer done attempt=1 query=slow_02_function_on_order_date_with_expensive_math branch=fixer/slow_02_function_on_order_date_with_expensive_math-2026-12-23t18-23-14-464z
2026-12-23T18:24:46.161Z STEP fixer start attempt=1 query=slow_03_leading_wildcard_product_match
2026-12-23T18:26:43.927Z STEP fixer done attempt=1 query=slow_03_leading_wildcard_product_match branch=fixer/slow_03_leading_wildcard_product_match-2026-12-23t18-24-46-167z
2026-12-23T18:26:44.014Z OMEGA CHECKPOINT id=workflow_checkpoint_d00ad365-0fb8-491c-bf98-400ccc67a7f3 superstep=3 next=prover
2026-12-23T18:26:44.046Z STEP prover start attempt=1 query=slow_02_function_on_order_date_with_expensive_math
2026-12-23T18:26:56.557Z STEP prover done pass=false speedup=0.79x
2026-12-23T18:26:56.580Z CLEANUP git branch delete branch=fixer/slow_02_function_on_order_date_with_expensive_math-2026-12-23t18-23-14-464z
2026-12-23T18:26:56.580Z STEP prover start attempt=1 query=slow_03_leading_wildcard_product_match
2026-12-23T18:27:06.836Z STEP prover done pass=true speedup=2.03x
2026-12-23T18:27:16.715Z REGRESSION CHECK slow_03_leading_wildcard_product_match speedup=2.10x ok
2026-12-23T18:27:16.736Z OMEGA CHECKPOINT id=workflow_checkpoint_86d87bde-df6c-4055-bab3-023be5591f04 superstep=4 next=sonar_validation
2026-12-23T18:27:17.986Z STEP sonar_validation status=OK commitSha=9acd2da7b5d0876a9192bc2c3a12f3cc20011d54
2026-12-23T18:27:17.989Z OMEGA CHECKPOINT id=workflow_checkpoint_a3319898-2a2c-4e07-bd98-9e103fb90f66 superstep=5 next=draft_pr
2026-12-23T18:27:17.997Z OMEGA CHECKPOINT id=workflow_checkpoint_1fcb03dc-afb9-46c5-b11c-3f6070386fd9 superstep=6 next=morning_report
2026-12-23T18:27:18.011Z OMEGA CHECKPOINT id=workflow_checkpoint_86780339-8224-4f1a-8407-a62b77dec6bc superstep=7 next=output
2026-12-23T18:27:18.014Z OMEGA CHECKPOINT id=workflow_checkpoint_42152a2d-f8e5-47b8-befa-06994c9a0120 superstep=8 next=
2026-12-23T18:27:18.015Z OMEGA CHECKPOINT id=workflow_checkpoint_93442d6a-44ef-4b9a-a7d9-d1fa3b751dd2 superstep=8 next=
2026-12-23T18:27:18.052Z CYCLE cycle-1 end omegaStatus=succeeded mode=resumed_failed passed=1 given_up=0
2026-12-23T18:27:18.052Z END runId=crash-drill-2026
```

## 4. Automated Test Counterpart
A repeatable zero-external-dependency child-process `SIGKILL` recovery test is permanently codified in [`tests/omega-resume.test.mjs`](../tests/omega-resume.test.mjs) (`npm test`).
