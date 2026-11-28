const postgresPackage = "postgres";
const { default: postgres } = await import(postgresPackage);
import {
  readFileSync,
  appendFileSync,
  mkdirSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createReadStream } from "node:fs";
import { queries } from "./queries.ts";
import {
  here,
  command,
  port,
  launch,
  stop,
  ready,
  http,
  type System,
  type Sample,
} from "./runtime.ts";

export async function pgStart(
  dir: string,
  data: string,
  wantRest: boolean,
  n: number,
  onStart: (close: () => Promise<void>) => void,
) {
  const bin =
    process.env.CRM_COMPARE_PG_BIN ?? "/opt/homebrew/opt/postgresql@16/bin";
  const p = await port(),
    pgdir = join(dir, "pg");
  command(join(bin, "initdb"), [
    "-D",
    pgdir,
    "-A",
    "trust",
    "--no-locale",
    "-E",
    "UTF8",
  ]);
  writeFileSync(
    join(pgdir, "benchmark.conf"),
    readFileSync(join(here, "postgresql.conf")),
  );
  appendFileSync(
    join(pgdir, "postgresql.conf"),
    "\ninclude = 'benchmark.conf'\n",
  );
  command(join(bin, "pg_ctl"), [
    "-D",
    pgdir,
    "-l",
    join(dir, "postgres.log"),
    "-o",
    `-p ${p} -h 127.0.0.1 -k ${dir}`,
    "-w",
    "start",
  ]);
  const sql = postgres({
    host: "127.0.0.1",
    port: p,
    database: "postgres",
    user: command("whoami", []),
    max: 32,
  });
  let rest: ReturnType<typeof launch> | undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (rest) await stop(rest);
    await sql.end();
    command(join(bin, "pg_ctl"), ["-D", pgdir, "-m", "fast", "-w", "stop"]);
  };
  onStart(close);
  try {
    await sql.unsafe(readFileSync(join(here, "schema.sql"), "utf8"));
    for (const kind of ["accounts", "contacts", "deals", "activities"]) {
      await sql.unsafe("CREATE TEMP TABLE incoming (payload jsonb)");
      const stream = await sql
        .unsafe("COPY incoming FROM STDIN WITH (FORMAT csv)")
        .writable();
      await pipeline(createReadStream(join(data, kind + ".csv")), stream);
      if (kind === "accounts")
        await sql.unsafe(
          `INSERT INTO accounts SELECT payload->>'id',payload->>'domain',payload->>'name',payload->>'industry',payload->>'country',(payload->>'employees')::integer,payload->>'ownerId',0,payload FROM incoming`,
        );
      if (kind === "contacts")
        await sql.unsafe(
          `INSERT INTO contacts SELECT payload->>'id',payload->>'accountId',payload->>'email',payload->>'fullName',payload->>'title',payload FROM incoming`,
        );
      if (kind === "deals")
        await sql.unsafe(
          `INSERT INTO deals SELECT payload->>'id',payload->>'companyId',payload->>'stage',payload->>'ownerId',(payload->>'amount')::bigint,(payload->>'probability')::float8,(payload->>'closeDate')::date,(payload->>'isClosed')::boolean,(payload->>'isWon')::boolean,payload FROM incoming`,
        );
      if (kind === "activities")
        await sql.unsafe("INSERT INTO activities SELECT payload FROM incoming");
      await sql.unsafe("DROP TABLE incoming");
      console.error(`postgres loaded ${kind}`);
    }
    await sql.unsafe(
      "CREATE TABLE change_history AS SELECT i AS seq, 'change-'||i AS value FROM generate_series(0,49) i",
    );
    await sql.unsafe(
      "UPDATE accounts SET \"ownerId\"='change-49' WHERE domain='co-000000000.example.com'",
    );
    await sql.unsafe("ANALYZE");
    for (const [q, query] of Object.entries(queries))
      await sql.unsafe(
        `CREATE FUNCTION bench_${q.toLowerCase()}() RETURNS jsonb LANGUAGE plpgsql AS $body$ DECLARE started timestamptz := clock_timestamp(); result jsonb; BEGIN ${q === "Q8" ? query.replace("SELECT to_jsonb(count(*)) AS answer FROM u", "SELECT to_jsonb(count(*)) INTO result FROM u") : `SELECT answer INTO result FROM (${query}) t`}; RETURN jsonb_build_object('answer',result,'serverMs',extract(epoch FROM clock_timestamp()-started)*1000); END $body$`,
      );
    await sql.unsafe(
      `CREATE FUNCTION bench_edit(record_id text, owner_value text) RETURNS jsonb LANGUAGE plpgsql AS $$ DECLARE started timestamptz:=clock_timestamp(); n integer; BEGIN UPDATE accounts SET "ownerId"=owner_value WHERE id=record_id; GET DIAGNOSTICS n=ROW_COUNT; RETURN jsonb_build_object('answer',n,'serverMs',extract(epoch FROM clock_timestamp()-started)*1000); END $$`,
    );
    await sql.unsafe(
      `CREATE FUNCTION bench_bulk(records jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$ DECLARE started timestamptz:=clock_timestamp(); n integer; BEGIN INSERT INTO accounts SELECT r->>'id',r->>'domain',r->>'name',r->>'industry',r->>'country',(r->>'employees')::integer,r->>'ownerId',0,r FROM jsonb_array_elements(records) r ON CONFLICT(domain) DO UPDATE SET "ownerId"=excluded."ownerId"; GET DIAGNOSTICS n=ROW_COUNT; RETURN jsonb_build_object('answer',n,'serverMs',extract(epoch FROM clock_timestamp()-started)*1000); END $$`,
    );
    await sql.unsafe(queries.Q8);
    const invoke = async (
      fn: string,
      body: Record<string, any> = {},
    ): Promise<Sample> => {
      const t = performance.now();
      const keys = Object.keys(body);
      const r = await sql.unsafe(
        `SELECT ${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(",")}) AS result`,
        keys.map((k) =>
          typeof body[k] === "object" ? sql.json(body[k]) : body[k],
        ),
      );
      return { ...r[0].result, clientMs: performance.now() - t };
    };
    const version = (await sql.unsafe("SELECT version() AS v"))[0].v;
    const make = (name: string, call: typeof invoke): System => ({
      name,
      resetWrites: async () => {
        await sql.unsafe(
          `DELETE FROM accounts WHERE domain >= 'co-${String(n).padStart(9, "0")}.example.com'`,
        );
        await sql.unsafe(
          `UPDATE accounts SET "ownerId"=payload->>'ownerId' WHERE domain < 'co-${String(Math.min(n, 5000)).padStart(9, "0")}.example.com'`,
        );
        await sql.unsafe(
          `UPDATE accounts SET "ownerId"='change-49' WHERE domain='co-000000000.example.com'`,
        );
      },
      version,
      query: (q) => call("bench_" + q.toLowerCase()),
      bulk: (records) => call("bench_bulk", { records }),
      edit: (id, value) =>
        call("bench_edit", { record_id: id, owner_value: value }),
      count: async () =>
        Number((await sql`SELECT count(*) n FROM accounts`)[0].n),
      checkWrite: async (domain, owner) => {
        if (
          (await sql`SELECT "ownerId" FROM accounts WHERE domain=${domain}`)[0]
            .ownerId !== owner
        )
          throw Error("write readback failed");
      },
      close: async () => {},
      unsupported: {},
    });
    const systems = [make("postgres", invoke)];
    let restSkip: string | null = null;
    if (wantRest) {
      try {
        const cache = join(here, ".cache");
        mkdirSync(cache, { recursive: true });
        const exe = join(cache, "postgrest");
        if (!existsSync(exe)) {
          const archive = join(cache, "postgrest-v12.2.12.tar.xz");
          command("curl", [
            "-fL",
            "--retry",
            "2",
            "https://github.com/PostgREST/postgrest/releases/download/v12.2.12/postgrest-v12.2.12-macos-aarch64.tar.xz",
            "-o",
            archive,
          ]);
          command("tar", ["-xJf", archive, "-C", cache]);
        }
        const rp = await port();
        const config = join(dir, "postgrest.conf");
        writeFileSync(
          config,
          `db-uri = "postgresql://${command("whoami", [])}@127.0.0.1:${p}/postgres"\ndb-schemas = "public"\ndb-anon-role = "${command("whoami", [])}"\nserver-host = "127.0.0.1"\nserver-port = ${rp}\ndb-pool = 32\n`,
        );
        rest = launch(exe, [config], here, join(dir, "postgrest.log"));
        const base = `http://127.0.0.1:${rp}`;
        await ready(base + "/", rest);
        systems.push({
          ...make("postgrest", async (fn, body = {}) => {
            const r = await http(base + "/rpc/" + fn, body);
            return { ...(r.answer as any), clientMs: r.clientMs };
          }),
          version: command(exe, ["--version"]),
        });
      } catch (e) {
        restSkip = String(e);
        console.error("POSTGREST SKIPPED: " + restSkip);
      }
    }
    return {
      systems,
      restSkip,
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
