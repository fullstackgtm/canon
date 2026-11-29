# CRM query benchmark, tier A

Scale 1M. 1,000,000 accounts, 600000 contacts, 250000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 8.98, 15.10, 16.49. Commit 4f1fbf311afb5c8ac022458bbfb826cf74833ac1.

canon: 1.55.0+dev

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 accepts any 25 unique matching hits and checks each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 90.939 | 113.086 | 90 | 111.6 | 96.016 / 95.000 | true | - |
| Q2 | canon | 16.398 | 24.35 | 14.9 | 22.5 | 20.472 / 18.600 | true | - |
| Q3 | canon | 189.731 | 222.037 | 188.9 | 221.1 | 206.338 / 205.400 | true | - |
| Q4 | canon | 18.699 | 19.686 | 18 | 18.9 | 18.450 / 17.500 | true | - |
| Q5 | canon | 74.76 | 104.165 | 71.9 | 99.5 | 143.102 / 136.300 | true | - |
| Q6 | canon | 8.827 | 13.986 | 7.9 | 12.8 | 10.926 / 9.800 | true | - |
| Q7 | canon | 5.809 | 8.15 | 5.1 | 7.3 | 7.511 / 6.600 | true | - |
| Q8 | canon | 492.434 | 557.869 | 491 | 556.4 | 469.692 / 468.400 | true | - |
| Q9 | canon | 24.518 | 26.613 | 23.7 | 25.6 | 46.580 / 44.400 | true | - |
| W1 | canon | 2056.747 | 2056.747 | 2043.9 | 2043.9 | 2056.747 / 2043.900 | true | - |
| W2 | canon | 124.273 | 201.908 | 121 | 199.1 | - | true | 234.5 |

Where Canon loses in this run: no comparable correct measurements yet.

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
