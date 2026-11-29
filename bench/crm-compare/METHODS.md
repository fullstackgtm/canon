# Tier A benchmark methods

`generate.ts` streams JSON records into NDJSON and single-column JSON CSV files.
The seed and row index determine each record independently, so generation does
not retain millions of rows. Activities follow the plan's "A only at 10M"
qualification. BC1 runs contain accounts, contacts and deals. The generator can
produce 10M accounts and their activities, but loading those activities into
Canon and BC2 cold/mixed-load experiments remain future work.

Accounts and contacts load through Canon's upsert routes; deals use a local
Convex-compatible sharded ledger feed and the real projector. No service source
is changed. After upsert, Canon's public archive-import route fills revenue/timestamps and
contact owner/lifecycle fields that upsert does not accept. A sample is read
back before measurement. The register has no account createdAt column, so the
generated created timestamp is retained as traits.benchmarkCreatedAt metadata.
Postgres retains the complete generated source payload beside its typed query
columns. Query results compare the same source values.
Seven deal stages are installed using the ledger's normal object definitions.
Q2 seeds 50 real single-field edits before measurement. Postgres stores the
same change values in a change_history table. Q2 returns those changes, contact
emails and related deal ids/amounts. Q3 permits any 25 unique substring hits,
validated against independently generated records, because ranking is unspecified.
Q5 uses four Canon requests. Q8 repeats the same ICP weights in every sample and counts accounts at fit 100.
Its PostgreSQL UPDATE touches every account row in every sample. Q9 computes an exact count of VP Sales contacts in that ICP.

Postgres uses committed composite/trigram indexes and ANALYZE after COPY.
The account table uses fillfactor 50 so repeated Q8 updates can reuse page
space through HOT updates. A discarded initial 100k run with the default 100
fillfactor accumulated millions of dead tuples; it is not published as a comparison.
Observed counters in discarded trials were 8,100,001 updates with 3,099,594 dead
tuples at fillfactor 100, versus 24,700,001 updates with 24,638,392 HOT updates
and 100,004 dead tuples at fillfactor 50. These are progress snapshots at
different update counts, not timing results.
`postgresql.conf` publishes its settings. Shared buffers plus per-operation
memory are tuning budgets, not a process memory cap. Likewise DuckDB's 1GB
workspace setting excludes process overhead. Both permit two parallel workers;
neither process is CPU-affinity pinned on macOS. Direct SQL uses a 32-connection
pool. PostgREST has its own 32-connection pool and uses exactly the same SQL RPC
functions as the direct client. Query/function SQL is committed in `queries.ts`,
`postgres.ts` and `schema.sql`. Postgres writes perform the requested row updates;
Canon also maintains its normal version, history, idempotency and outbox state.
The write comparison includes that shipped cost and does not establish equal
sync/durability feature sets. Both databases retain normal durable commits.

Every measured read is checked against one reference computation before its
sample is retained. Wrong answers fail that operation, remove its timings and
make the command exit nonzero. W1 performs four 2500-row upserts, verifies the
exact final count and reads every written owner back. W2 verifies all 32 final
owners. W1 is measured once, so its p50/p95 are the same observation. At tiny
scales W1 uses twice the account count up to the standard 10k rows.
The shared Postgres data is reset before each system's write suite.
Q2 reads the fixed account at index zero. W2 repeatedly edits a fixed 32-record
hot set, with one account per worker.

The first observation is post-load, not OS-cache cold. Warm reads rotate system
order between samples. Q8 updates are intentionally repeated, so Postgres's
normal MVCC cleanup is part of that workload. The first Q9 follows the Q8 run.
Results are one run per scale, with machine load recorded. Small differences
need repeated runs and profiling before interpreting them as architecture wins.

Results go to `results/<UTC date>-<scale>/summary.md` (committed) and `samples.json.gz` (raw samples, about 7 MB, kept local and not committed; rerun to reproduce).
Raw samples include client/server milliseconds, correctness, first observations,
versions, settings, machine details and the source commit. The report computes
"Where Canon loses" from correct client p50 results. No result cache is added.
Server durations differ in scope: Canon's HTTP handler timer includes queueing;
SQL's clock_timestamp timer covers the RPC body, excluding transaction commit,
connection-pool waits and transport. Client time includes the full request and
response parsing for both.

The committed 2026-11-28 runs use DuckDB Node API 1.5.6-r.1 and the
postgres JavaScript client 3.4.7. Database and service versions are recorded
in each result directory. The source commit identifies their lockfiles.

During 1M Q8 sampling, one process snapshot showed an active SQL backend
at 90.4% of one core and autovacuum at 10.3%, while the Canon process was idle.
At that snapshot Postgres reported 48,000,001 updates, 45,737,261 HOT updates
and 1,940,240 dead tuples. This is a progress observation, not a CPU profile
or proof of a limiter for every query.

### Interior-substring search control

Q3b searches `ova` through the same APIs and SQL shape as Q3's `nova`.
`ova` occurs inside the generated `Nova …` full names and starts no generated
word. It has the same matching set as Q3 at seed 42, without giving Canon's
title-prefix ranking a shortcut. Its reference count is calculated independently,
and each returned hit is verified against the generator. Three characters retain
a usable trigram for Postgres's existing pg_trgm indexes. Q3 and Q3b must be
reported together; Q3 alone does not characterize arbitrary-substring performance.
The Q3 SQL, PostgreSQL schema/indexes/settings, generated data and other workloads
are unchanged.
