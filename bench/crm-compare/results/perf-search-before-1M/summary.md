# CRM query benchmark, tier A

Scale 1M. 1,000,000 accounts, 600000 contacts, 250000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 84.34, 63.60, 50.95. Commit 7eb107f800616ec489c78744caaf08ed3608d9a2.

canon: 1.55.0+dev
postgres: PostgreSQL 16.10 (Homebrew) on aarch64-apple-darwin24.4.0, compiled by Apple clang version 17.0.0 (clang-1700.0.13.3), 64-bit
postgrest: PostgREST 12.2.12 (cd3cf9e)

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 and Q3b accept any 25 unique matching hits and checks each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 51.622 | 69.027 | 50.6 | 67.5 | 60.974 / 59.600 | true | - |
| Q1 | postgres | 25.013 | 85.804 | 24.461 | 78.492 | 165.699 / 164.371 | true | - |
| Q1 | postgrest | 26.129 | 77.31 | 24.315 | 53.465 | 50.200 / 42.638 | true | - |
| Q2 | canon | 14.452 | 39.172 | 12.6 | 36.1 | 23.941 / 21.400 | true | - |
| Q2 | postgres | 0.486 | 9.166 | 0.112 | 1.134 | 8.332 / 4.401 | true | - |
| Q2 | postgrest | 1.497 | 17.756 | 0.098 | 0.226 | 7.131 / 1.189 | true | - |
| Q3 | canon | 194.711 | 275.504 | 193.8 | 274.2 | 204.232 / 203.300 | true | - |
| Q3 | postgres | 13.836 | 54.019 | 13.055 | 47.601 | 21.315 / 20.785 | true | - |
| Q3 | postgrest | 14.557 | 72.753 | 12.53 | 43.522 | 19.930 / 18.067 | true | - |
| Q3b | canon | 202.035 | 250.604 | 201.1 | 248.4 | 342.230 / 337.700 | true | - |
| Q3b | postgres | 12.023 | 35.407 | 11.461 | 29.327 | 15.194 / 14.519 | true | - |
| Q3b | postgrest | 13.199 | 25.489 | 11.437 | 17.88 | 26.138 / 23.425 | true | - |
| Q4 | canon | 13.286 | 18.574 | 12.4 | 16.3 | 12.384 / 11.600 | true | - |
| Q4 | postgres | 4.602 | 11.8 | 4.168 | 8.617 | 5.647 / 5.085 | true | - |
| Q4 | postgrest | 5.737 | 15.135 | 4.161 | 9.01 | 6.321 / 4.485 | true | - |
| Q5 | canon | 61.891 | 67.452 | 58.9 | 63.2 | 71.004 / 67.500 | true | - |
| Q5 | postgres | 50.58 | 54.07 | 50.105 | 53.13 | 161.160 / 160.471 | true | - |
| Q5 | postgrest | 51.814 | 55.194 | 50.256 | 52.986 | 61.291 / 59.187 | true | - |
| Q6 | canon | 9.372 | 10.915 | 8.3 | 9.8 | 10.846 / 9.700 | true | - |
| Q6 | postgres | 75.506 | 86.472 | 75.007 | 84.991 | 72.909 / 72.214 | true | - |
| Q6 | postgrest | 76.69 | 87.622 | 74.929 | 84.804 | 73.649 / 71.664 | true | - |
| Q7 | canon | 6.024 | 6.57 | 5.2 | 5.8 | 7.946 / 7.000 | true | - |
| Q7 | postgres | 20.393 | 22.02 | 19.959 | 21.554 | 31.594 / 31.023 | true | - |
| Q7 | postgrest | 21.224 | 23.177 | 19.73 | 21.176 | 25.975 / 23.953 | true | - |
| Q8 | canon | 476.654 | 518.032 | 475.3 | 516.3 | 480.672 / 479.000 | true | - |
| Q8 | postgres | 5254.14 | 8701.209 | 5253.426 | 8698.366 | 8920.957 / 8916.466 | true | - |
| Q8 | postgrest | 5323.43 | 9879.365 | 5321.741 | 9875.147 | 8836.558 / 8831.729 | true | - |
| Q9 | canon | 24.096 | 26.304 | 23.2 | 25.4 | 24.579 / 23.700 | true | - |
| Q9 | postgres | 156.494 | 163.141 | 156.05 | 162.063 | 758.544 / 757.978 | true | - |
| Q9 | postgrest | 157.539 | 166.001 | 155.979 | 164.231 | 160.636 / 158.655 | true | - |
| W1 | canon | 2003.182 | 2003.182 | 1988 | 1988 | 2003.182 / 1988.000 | true | - |
| W2 | canon | 114.333 | 144.408 | 111.2 | 141.1 | - | true | 266.7 |
| W1 | postgres | 359.53 | 359.53 | 319.21 | 319.21 | 359.530 / 319.210 | true | - |
| W2 | postgres | 1.182 | 1.942 | 0.018 | 0.076 | - | true | 24220.6 |
| W1 | postgrest | 496.106 | 496.106 | 364.252 | 364.252 | 496.106 / 364.252 | true | - |
| W2 | postgrest | 4.105 | 8.521 | 0.024 | 0.114 | - | true | 6749.2 |

Where Canon loses in this run: Q1 (2.06x lower Postgres client p50), Q2 (29.74x lower Postgres client p50), Q3 (14.07x lower Postgres client p50), Q3b (16.80x lower Postgres client p50), Q4 (2.89x lower Postgres client p50), Q5 (1.22x lower Postgres client p50), W1 (5.57x lower Postgres client p50), W2 (96.73x lower Postgres client p50).

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
