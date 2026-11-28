# CRM query benchmark, tier A

Scale 1M. 1,000,000 accounts, 600000 contacts, 250000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 9.26, 7.99, 8.09. Commit 62c3da4243eb53a35a8c842bd54b1c25cc1d3c40.

canon: 1.53.0+dev

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 accepts any 25 unique matching hits and checks each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 95.095 | 147.755 | 94.1 | 146.8 | 400.406 / 399.300 | true | - |
| Q2 | canon | 17.261 | 22.447 | 15.6 | 20.5 | 23.729 / 20.800 | true | - |
| Q3 | canon | 188.315 | 268.136 | 187.6 | 266 | 189.620 / 188.800 | true | - |
| Q4 | canon | 20.331 | 27.842 | 19.6 | 26.2 | 19.442 / 18.700 | true | - |
| Q5 | canon | 81.083 | 130.102 | 78 | 124.5 | 83.231 / 80.400 | true | - |
| Q6 | canon | 8.618 | 14.696 | 7.8 | 12.1 | 10.829 / 9.200 | true | - |
| Q7 | canon | 5.363 | 6.169 | 4.7 | 5.4 | 9.140 / 8.300 | true | - |
| Q8 | canon | 504.613 | 566.058 | 503.3 | 563.5 | 458.106 / 456.700 | true | - |
| Q9 | canon | 27.98 | 40.395 | 27.1 | 38.2 | 28.993 / 27.600 | true | - |
| W1 | canon | 2832.369 | 2832.369 | 2801.1 | 2801.1 | 2832.369 / 2801.100 | true | - |
| W2 | canon | 191.874 | 359.258 | 188.1 | 358.4 | - | true | 149.8 |

Where Canon loses in this run: no comparable correct measurements yet.

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
