# CRM query benchmark, tier A

Scale 1M. 1,000,000 accounts, 600000 contacts, 250000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 20.29, 20.61, 17.52. Commit 2016c7daa704a8cd7e88ff55e9dba16e0eadca56.

canon: 1.54.0+dev

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 accepts any 25 unique matching hits and checks each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 94.74 | 123.65 | 93.9 | 120 | 92.114 / 90.900 | true | - |
| Q2 | canon | 23.464 | 55.444 | 21.2 | 49.2 | 25.966 / 23.400 | true | - |
| Q3 | canon | 195.831 | 262.188 | 195 | 257.8 | 218.467 / 217.500 | true | - |
| Q4 | canon | 19.324 | 23.101 | 18.6 | 21.9 | 19.394 / 18.600 | true | - |
| Q5 | canon | 77.968 | 90.753 | 74.9 | 86 | 84.845 / 81.100 | true | - |
| Q6 | canon | 9.744 | 28.442 | 8.7 | 26.2 | 11.220 / 10.100 | true | - |
| Q7 | canon | 5.875 | 9.009 | 5.1 | 7.6 | 8.176 / 7.300 | true | - |
| Q8 | canon | 510.667 | 916.588 | 509.4 | 912.9 | 463.395 / 461.800 | true | - |
| Q9 | canon | 25.178 | 44.051 | 24.3 | 42.7 | 29.278 / 28.200 | true | - |
| W1 | canon | 2585.241 | 2585.241 | 2572.8 | 2572.8 | 2585.241 / 2572.800 | true | - |
| W2 | canon | 178.521 | 553.145 | 175.4 | 544.8 | - | true | 132.9 |

Where Canon loses in this run: no comparable correct measurements yet.

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
