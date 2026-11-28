# CRM query benchmark, tier A

Scale 1M. 1,000,000 accounts, 600000 contacts, 250000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 13.81, 20.98, 18.04. Commit f7431b1896f83385c44575d8e05bb86c3a1f8d99.

canon: 1.54.0+dev

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 accepts any 25 unique matching hits and checks each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 94.364 | 120.12 | 93.4 | 117.6 | 138.693 / 137.600 | true | - |
| Q2 | canon | 17.761 | 27.93 | 16.1 | 26.1 | 19.891 / 17.900 | true | - |
| Q3 | canon | 192.815 | 233.906 | 191.9 | 232.9 | 189.688 / 188.700 | true | - |
| Q4 | canon | 19.399 | 21.864 | 18.7 | 20.8 | 19.202 / 18.000 | true | - |
| Q5 | canon | 77.273 | 90.692 | 74.5 | 86.5 | 90.212 / 87.000 | true | - |
| Q6 | canon | 9.186 | 18.07 | 8.3 | 16.9 | 13.438 / 12.300 | true | - |
| Q7 | canon | 5.97 | 15.464 | 5.3 | 13.5 | 7.075 / 6.300 | true | - |
| Q8 | canon | 486.353 | 626.699 | 485.1 | 625.1 | 478.313 / 476.900 | true | - |
| Q9 | canon | 23.591 | 27.786 | 22.8 | 26.7 | 25.200 / 24.300 | true | - |
| W1 | canon | 1920.609 | 1920.609 | 1908.2 | 1908.2 | 1920.609 / 1908.200 | true | - |
| W2 | canon | 122.424 | 324.4 | 119.5 | 318.7 | - | true | 214.6 |

Where Canon loses in this run: no comparable correct measurements yet.

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
