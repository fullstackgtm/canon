# CRM query benchmark, tier A

Scale 1M. 1,000,000 accounts, 600000 contacts, 250000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 22.75, 19.74, 16.11. Commit 9d63dd982e88bb76bbb73ed8aec944d92b0f91da.

canon: 1.53.0+dev
postgres: PostgreSQL 16.10 (Homebrew) on aarch64-apple-darwin24.4.0, compiled by Apple clang version 17.0.0 (clang-1700.0.13.3), 64-bit
postgrest: PostgREST 12.2.12 (cd3cf9e)

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 accepts any 25 unique matching hits and checks each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 89.654 | 93.707 | 88.8 | 92.8 | 86.054 / 84.800 | true | - |
| Q1 | postgres | 22.035 | 23.688 | 21.519 | 23.187 | 145.537 / 144.526 | true | - |
| Q1 | postgrest | 22.876 | 24.727 | 21.312 | 22.939 | 41.145 / 36.313 | true | - |
| Q2 | canon | 15.323 | 16.834 | 14 | 15.3 | 18.807 / 16.900 | true | - |
| Q2 | postgres | 0.387 | 0.472 | 0.102 | 0.112 | 1.467 / 0.973 | true | - |
| Q2 | postgrest | 1.138 | 1.434 | 0.073 | 0.104 | 2.089 / 0.699 | true | - |
| Q3 | canon | 188.972 | 197.617 | 188.1 | 196.7 | 188.543 / 187.800 | true | - |
| Q3 | postgres | 15.4 | 15.746 | 14.937 | 15.306 | 15.979 / 15.487 | true | - |
| Q3 | postgrest | 16.413 | 16.886 | 14.897 | 15.243 | 17.872 / 16.077 | true | - |
| Q4 | canon | 18.72 | 19.491 | 18 | 18.7 | 18.120 / 17.300 | true | - |
| Q4 | postgres | 23.934 | 26.119 | 23.524 | 25.701 | 75.163 / 74.509 | true | - |
| Q4 | postgrest | 24.864 | 26.902 | 23.413 | 25.27 | 40.079 / 38.134 | true | - |
| Q5 | canon | 76.47 | 94.933 | 73.3 | 91 | 75.900 / 72.900 | true | - |
| Q5 | postgres | 122.897 | 166.672 | 122.427 | 166.24 | 117.512 / 116.963 | true | - |
| Q5 | postgrest | 119.286 | 156.014 | 117.833 | 154.767 | 118.492 / 116.687 | true | - |
| Q6 | canon | 10.051 | 19.072 | 8.9 | 17.5 | 10.073 / 8.900 | true | - |
| Q6 | postgres | 76.246 | 92.97 | 75.585 | 92.426 | 75.002 / 74.402 | true | - |
| Q6 | postgrest | 77.961 | 95.817 | 76.14 | 92.931 | 72.247 / 70.125 | true | - |
| Q7 | canon | 9.961 | 20.931 | 8.7 | 19.8 | 14.518 / 13.100 | true | - |
| Q7 | postgres | 25.017 | 79.478 | 24.272 | 78.877 | 36.756 / 35.902 | true | - |
| Q7 | postgrest | 27.844 | 71.623 | 24.361 | 59.926 | 40.720 / 38.551 | true | - |
| Q8 | canon | 497.693 | 730.75 | 496 | 728.3 | 528.806 / 527.200 | true | - |
| Q8 | postgres | 5777.569 | 12796.35 | 5776.377 | 12792.131 | 6062.797 / 6061.265 | true | - |
| Q8 | postgrest | 5918.23 | 14389.08 | 5914.054 | 14380.784 | 9938.122 / 9933.247 | true | - |
| Q9 | canon | 22.348 | 25.161 | 21.5 | 24.3 | 23.894 / 23.100 | true | - |
| Q9 | postgres | 153.549 | 156.214 | 153.1 | 155.756 | 291.304 / 290.664 | true | - |
| Q9 | postgrest | 154.907 | 157.452 | 153.371 | 155.94 | 154.167 / 152.219 | true | - |
| W1 | canon | 2473.193 | 2473.193 | 2460.4 | 2460.4 | 2473.193 / 2460.400 | true | - |
| W2 | canon | 97.312 | 123.935 | 94.7 | 120.5 | - | true | 314.8 |
| W1 | postgres | 451.82 | 451.82 | 414.242 | 414.242 | 451.820 / 414.242 | true | - |
| W2 | postgres | 1.112 | 1.753 | 0.017 | 0.069 | - | true | 26196.9 |
| W1 | postgrest | 275.381 | 275.381 | 152.169 | 152.169 | 275.381 / 152.169 | true | - |
| W2 | postgrest | 3.542 | 7.402 | 0.021 | 0.063 | - | true | 7904.8 |

Where Canon loses in this run: Q1 (4.07x lower Postgres client p50), Q2 (39.59x lower Postgres client p50), Q3 (12.27x lower Postgres client p50), W1 (5.47x lower Postgres client p50), W2 (87.51x lower Postgres client p50).

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
