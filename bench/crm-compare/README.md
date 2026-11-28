# CRM query benchmark, tier A

Run from the repository root with Node 22.18+ and local Postgres 16 binaries.
Install the existing record-service dependencies first if absent. Docker, Convex,
cloud credentials and the app dev stack are not used.

```sh
npm ci --prefix services/record-service
npm ci --prefix bench/crm-compare
node --experimental-strip-types bench/crm-compare/run.ts --scale 100k --systems canon,postgres,postgrest
node --experimental-strip-types bench/crm-compare/run.ts --scale 1M --systems canon,postgres,postgrest
```

Defaults are seed 42, 200 warm samples per query and 60 seconds for W2.
`--samples`, `--seed`, `--write-seconds`, `--systems` and `--output` override them.
For a quick correctness check use `--scale 100 --samples 2 --write-seconds 1`.
`CRM_COMPARE_PG_BIN` overrides `/opt/homebrew/opt/postgresql@16/bin`.
The SQL adapter loads its isolated client package at runtime; root CI does not
need to install the benchmark dependencies to typecheck the source.
All ports are allocated on loopback. Data directories are temporary and removed
on normal completion, including query failures. The PostgREST Apple Silicon
v12.2.12 archive is downloaded from its GitHub release into ignored `.cache/`.
A download/start failure appears prominently as SKIPPED in the report. That
release download is the only external access the harness makes.

See [benchmark methods](METHODS.md) for the dataset, query definitions, timer
scopes, correctness checks and fairness limits.
