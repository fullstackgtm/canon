# CRM query benchmark, tier A

Scale 1M. 1,000,000 accounts, 600000 contacts, 250000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 29.02, 27.05, 22.09. Commit d035ccd85bf6a079edccf2e8ef5949d4a353fc18.

canon: 1.54.0+dev

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 accepts any 25 unique matching hits and checks each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 50.336 | 61.205 | 49.5 | 59.1 | 56.387 / 55.400 | true | - |
| Q2 | canon | 16.046 | 28.076 | 14.5 | 26.4 | 18.367 / 16.700 | true | - |
| Q3 | canon | 192.458 | 242.298 | 191.6 | 241.5 | 191.345 / 190.500 | true | - |
| Q4 | canon | 13.139 | 18.831 | 12.4 | 18.1 | 15.821 / 14.900 | true | - |
| Q5 | canon | 64.937 | 90.977 | 62 | 87.1 | 72.362 / 68.800 | true | - |
| Q6 | canon | 8.181 | 10.616 | 7.4 | 9.7 | 12.243 / 11.000 | true | - |
| Q7 | canon | 4.542 | 5.207 | 4 | 4.5 | 5.900 / 5.200 | true | - |
| Q8 | canon | 493.264 | 614.749 | 491.2 | 610.8 | 458.676 / 457.300 | true | - |
| Q9 | canon | 24.957 | 35.296 | 24.1 | 33.7 | 26.258 / 25.400 | true | - |
| W1 | canon | 2741.409 | 2741.409 | 2728.6 | 2728.6 | 2741.409 / 2728.600 | true | - |
| W2 | canon | 114.098 | 254.888 | 111 | 251.7 | - | true | 238.6 |

Where Canon loses in this run: no comparable correct measurements yet.

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
