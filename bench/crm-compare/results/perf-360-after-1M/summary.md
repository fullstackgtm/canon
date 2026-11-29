# CRM query benchmark, tier A

Scale 1M. 1,000,000 accounts, 600000 contacts, 250000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 18.83, 21.04, 19.73. Commit 48e5774ed2272c6403bff6e1db3df0e02515030b.

canon: 1.55.0+dev

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 accepts any 25 unique matching hits and checks each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 96.024 | 147.843 | 95 | 143.6 | 104.795 / 103.800 | true | - |
| Q2 | canon | 12.182 | 32.141 | 10.5 | 30.4 | 18.717 / 15.800 | true | - |
| Q3 | canon | 192.242 | 283.346 | 191.2 | 281.9 | 236.005 / 235.100 | true | - |
| Q4 | canon | 19.447 | 29.057 | 18.8 | 27 | 20.674 / 19.900 | true | - |
| Q5 | canon | 78.79 | 136.2 | 75.5 | 128.1 | 80.019 / 76.900 | true | - |
| Q6 | canon | 9.536 | 24.172 | 8.5 | 21.2 | 21.009 / 17.700 | true | - |
| Q7 | canon | 5.201 | 6.707 | 4.6 | 6 | 6.753 / 5.900 | true | - |
| Q8 | canon | 513.842 | 699.624 | 512.3 | 697.4 | 483.208 / 481.900 | true | - |
| Q9 | canon | 28.081 | 44.128 | 27.2 | 43 | 34.541 / 33.400 | true | - |
| W1 | canon | 2393.802 | 2393.802 | 2372.8 | 2372.8 | 2393.802 / 2372.800 | true | - |
| W2 | canon | 130.544 | 390.148 | 126.6 | 384.3 | - | true | 188.3 |

Where Canon loses in this run: no comparable correct measurements yet.

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
