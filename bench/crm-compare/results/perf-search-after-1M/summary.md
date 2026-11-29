# CRM query benchmark, tier A

Scale 1M. 1,000,000 accounts, 600000 contacts, 250000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 5.21, 5.72, 6.53. Commit caa72ea6c0e1ce393a66fe6655155f74d71f427c.

canon: 1.55.0+dev
postgres: PostgreSQL 16.10 (Homebrew) on aarch64-apple-darwin24.4.0, compiled by Apple clang version 17.0.0 (clang-1700.0.13.3), 64-bit
postgrest: PostgREST 12.2.12 (cd3cf9e)

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 and Q3b accept any 25 unique matching hits and check each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 47.93 | 50.709 | 46.9 | 49.6 | 50.654 / 49.300 | true | - |
| Q1 | postgres | 23.894 | 27.072 | 23.345 | 26.516 | 162.667 / 161.588 | true | - |
| Q1 | postgrest | 24.94 | 28.236 | 23.148 | 26.229 | 46.182 / 40.248 | true | - |
| Q2 | canon | 10.779 | 12.23 | 9.3 | 10.5 | 15.468 / 13.100 | true | - |
| Q2 | postgres | 0.401 | 0.534 | 0.106 | 0.115 | 1.461 / 0.945 | true | - |
| Q2 | postgrest | 1.292 | 1.651 | 0.093 | 0.112 | 2.650 / 0.899 | true | - |
| Q3 | canon | 92.106 | 101.814 | 91.2 | 100.1 | 113.709 / 112.700 | true | - |
| Q3 | postgres | 15.135 | 16.006 | 14.638 | 15.455 | 17.849 / 17.172 | true | - |
| Q3 | postgrest | 16.93 | 18.428 | 15.243 | 16.148 | 18.204 / 16.422 | true | - |
| Q3b | canon | 157.758 | 170.551 | 156.8 | 169.6 | 158.687 / 157.600 | true | - |
| Q3b | postgres | 13.668 | 16.407 | 13.167 | 15.763 | 14.255 / 13.644 | true | - |
| Q3b | postgrest | 15.63 | 19.892 | 13.946 | 16.857 | 15.857 / 13.752 | true | - |
| Q4 | canon | 12.556 | 13.268 | 11.7 | 12.4 | 12.846 / 11.800 | true | - |
| Q4 | postgres | 29.858 | 31.651 | 29.42 | 31.205 | 85.541 / 84.832 | true | - |
| Q4 | postgrest | 30.9 | 33.137 | 29.325 | 31.02 | 48.910 / 46.961 | true | - |
| Q5 | canon | 62.72 | 66.829 | 59.4 | 63.2 | 67.307 / 63.900 | true | - |
| Q5 | postgres | 134.061 | 144.608 | 133.577 | 144.133 | 143.797 / 143.228 | true | - |
| Q5 | postgrest | 132.238 | 145.903 | 130.63 | 143.904 | 146.402 / 144.519 | true | - |
| Q6 | canon | 9.009 | 10.746 | 7.9 | 9.2 | 9.480 / 8.300 | true | - |
| Q6 | postgres | 75.588 | 82.35 | 75.014 | 80.564 | 71.790 / 71.024 | true | - |
| Q6 | postgrest | 76.624 | 91.588 | 74.833 | 86.16 | 73.983 / 71.870 | true | - |
| Q7 | canon | 5.549 | 6.544 | 4.7 | 5.7 | 6.252 / 5.300 | true | - |
| Q7 | postgres | 20.914 | 22.292 | 20.424 | 21.657 | 30.416 / 29.910 | true | - |
| Q7 | postgrest | 21.863 | 22.988 | 20.224 | 21.441 | 26.738 / 24.760 | true | - |
| Q8 | canon | 467.851 | 508.933 | 466 | 505.9 | 454.827 / 453.100 | true | - |
| Q8 | postgres | 5988.826 | 10367.873 | 5987.913 | 10366.952 | 4957.282 / 4954.290 | true | - |
| Q8 | postgrest | 6331.905 | 11479.033 | 6296.921 | 11474.722 | 6489.685 / 6484.265 | true | - |
| Q9 | canon | 23.654 | 25.918 | 22.8 | 25 | 26.618 / 25.700 | true | - |
| Q9 | postgres | 154.08 | 162.117 | 153.671 | 161.693 | 286.930 / 286.270 | true | - |
| Q9 | postgrest | 155.086 | 168.969 | 153.503 | 167.385 | 157.795 / 155.905 | true | - |
| W1 | canon | 1914.756 | 1914.756 | 1901.6 | 1901.6 | 1914.756 / 1901.600 | true | - |
| W2 | canon | 100.149 | 130.752 | 97.1 | 125.4 | - | true | 304.4 |
| W1 | postgres | 339.076 | 339.076 | 301.018 | 301.018 | 339.076 / 301.018 | true | - |
| W2 | postgres | 1.172 | 1.951 | 0.017 | 0.074 | - | true | 24635.5 |
| W1 | postgrest | 290.515 | 290.515 | 152.059 | 152.059 | 290.515 / 152.059 | true | - |
| W2 | postgrest | 3.315 | 9.121 | 0.019 | 0.092 | - | true | 7564.3 |

Where Canon loses in this run: Q1 (2.01x lower Postgres client p50), Q2 (26.88x lower Postgres client p50), Q3 (6.09x lower Postgres client p50), Q3b (11.54x lower Postgres client p50), W1 (5.65x lower Postgres client p50), W2 (85.45x lower Postgres client p50).

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
