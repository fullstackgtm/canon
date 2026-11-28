# CRM query benchmark, tier A

Scale 100k. 100,000 accounts, 60000 contacts, 25000 deals. Seed 42. 200 warm samples per query.

Machine Apple M1 Max, 10 cores, 64 GiB, darwin 25.4.0 arm64. Node v26.13.0. Load average at start 11.10, 12.85, 11.33. Commit cc07dc12710627096c811145995097489b3004b7.

canon: 1.53.0+dev
postgres: PostgreSQL 16.10 (Homebrew) on aarch64-apple-darwin24.4.0, compiled by Apple clang version 17.0.0 (clang-1700.0.13.3), 64-bit
postgrest: PostgREST 12.2.12 (cd3cf9e)

First query after loading, verification and initial rescore. Not OS-cache cold.
DuckDB workspace budget is 1GB and 2 threads. Postgres shared_buffers=256MB, work_mem=16MB, effective_cache_size=1GB, 2 parallel workers. These are tuning budgets, not equal process RSS or hard CPU quotas.
Only generated at 10M, following the dataset table (A only at 10M).

Client time includes request, response and JSON parsing. Server time is the sum of Canon Server-Timing durations, or clock_timestamp around SQL in a shared RPC function. SQL server time excludes transaction commit and HTTP overhead. Multi-call Canon queries include all calls. PostgREST uses the same functions and database as direct SQL. Q3 accepts any 25 unique matching hits and checks each against the generator, because search ranking is not specified. Q9 returns an exact count. W1 is one 10k-row bulk operation, half changed and half new. W2 uses 32 clients, retains all raw timings and verifies every final edited record.

| Query | System | Client p50 ms | Client p95 ms | Server p50 ms | Server p95 ms | First client / server ms | Correct? | Writes/s |
|---|---|---:|---:|---:|---:|---|---|---:|
| Q1 | canon | 28.165 | 37.177 | 27 | 35.9 | 27.823 / 26.700 | true | - |
| Q1 | postgres | 3.213 | 4.598 | 2.623 | 3.859 | 4.269 / 3.557 | true | - |
| Q1 | postgrest | 4.612 | 7.064 | 2.613 | 3.938 | 10.042 / 6.435 | true | - |
| Q2 | canon | 12.089 | 30.679 | 10.1 | 27.6 | 15.520 / 13.300 | true | - |
| Q2 | postgres | 0.524 | 1.141 | 0.12 | 0.172 | 1.479 / 0.899 | true | - |
| Q2 | postgrest | 1.589 | 3.597 | 0.105 | 0.211 | 3.444 / 1.167 | true | - |
| Q3 | canon | 34.299 | 55.748 | 33.2 | 54.1 | 43.756 / 42.600 | true | - |
| Q3 | postgres | 3.828 | 6.353 | 3.249 | 5.072 | 6.854 / 5.334 | true | - |
| Q3 | postgrest | 5.132 | 10.501 | 3.24 | 4.441 | 10.593 / 5.730 | true | - |
| Q4 | canon | 6.537 | 9.974 | 5.7 | 8.8 | 6.529 / 5.200 | true | - |
| Q4 | postgres | 3.319 | 4.592 | 2.867 | 3.55 | 4.162 / 3.677 | true | - |
| Q4 | postgrest | 4.471 | 6.889 | 2.834 | 3.676 | 6.895 / 4.770 | true | - |
| Q5 | canon | 30.957 | 68.712 | 27.6 | 63.2 | 114.234 / 94.700 | true | - |
| Q5 | postgres | 14.14 | 18.842 | 13.593 | 17.877 | 24.421 / 23.538 | true | - |
| Q5 | postgrest | 15.665 | 24.637 | 13.729 | 18.887 | 26.912 / 17.701 | true | - |
| Q6 | canon | 7.502 | 13.563 | 6.2 | 12.5 | 20.696 / 19.000 | true | - |
| Q6 | postgres | 8.197 | 10.101 | 7.573 | 8.862 | 10.315 / 9.199 | true | - |
| Q6 | postgrest | 9.604 | 12.558 | 7.633 | 8.691 | 19.676 / 13.324 | true | - |
| Q7 | canon | 6.338 | 16.029 | 5.3 | 14.3 | 11.236 / 10.300 | true | - |
| Q7 | postgres | 2.821 | 4.38 | 2.266 | 3.368 | 8.789 / 8.028 | true | - |
| Q7 | postgrest | 4.166 | 7.69 | 2.25 | 3.123 | 10.768 / 7.176 | true | - |
| Q8 | canon | 77.384 | 107.293 | 75.7 | 105.5 | 76.318 / 74.800 | true | - |
| Q8 | postgres | 187.233 | 335.397 | 184.631 | 333.453 | 245.109 / 216.795 | true | - |
| Q8 | postgrest | 188.329 | 299.628 | 184.062 | 294.564 | 260.559 / 255.212 | true | - |
| Q9 | canon | 8.406 | 17.315 | 7.5 | 16.3 | 9.305 / 8.300 | true | - |
| Q9 | postgres | 16.794 | 22.683 | 16.319 | 22.057 | 52.839 / 51.554 | true | - |
| Q9 | postgrest | 18.012 | 25.042 | 16.297 | 20.489 | 18.281 / 16.360 | true | - |
| W1 | canon | 1432.443 | 1432.443 | 1419.7 | 1419.7 | 1432.443 / 1419.700 | true | - |
| W2 | canon | 118.746 | 206.596 | 116.6 | 199.5 | - | true | 245.9 |
| W1 | postgres | 131.551 | 131.551 | 95.524 | 95.524 | 131.551 / 95.524 | true | - |
| W2 | postgres | 1.158 | 2.078 | 0.018 | 0.069 | - | true | 24606.4 |
| W1 | postgrest | 225.252 | 225.252 | 100.916 | 100.916 | 225.252 / 100.916 | true | - |
| W2 | postgrest | 3.853 | 8.6 | 0.022 | 0.069 | - | true | 7154.1 |

Where Canon loses in this run: Q1 (8.77x lower Postgres client p50), Q2 (23.07x lower Postgres client p50), Q3 (8.96x lower Postgres client p50), Q4 (1.97x lower Postgres client p50), Q5 (2.19x lower Postgres client p50), Q7 (2.25x lower Postgres client p50), W1 (10.89x lower Postgres client p50), W2 (102.54x lower Postgres client p50).

One run per scale. No repeated-run variance or profiling evidence; architecture-wide winner claims are inconclusive. The host is shared and OS caches were not flushed. Postgres and PostgREST share storage and the OS cache. Query order rotates systems between samples. W2 counts only successful writes, and a correctness failure removes the entire operation from the timing table.
