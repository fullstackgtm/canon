import { join } from "node:path";
import { ledger } from "./ledger.ts";
import { account, contacts, epoch } from "./generate.ts";
import { segmentFilter, projectionFilter, icp } from "./queries.ts";
import {
  root,
  batches,
  launch,
  stop,
  ready,
  http,
  port,
  type System,
  type Sample,
} from "./runtime.ts";
export async function canon(
  dir: string,
  data: string,
  n: number,
  seed: number,
  onStart: (close: () => Promise<void>) => void,
): Promise<System> {
  const token = "local-crm-compare-token-only";
  const feed = await ledger(n, token, seed);
  const p = await port();
  const base = `http://127.0.0.1:${p}`;
  const child = launch(
    "npm",
    ["start"],
    join(root, "services/record-service"),
    join(dir, "canon.log"),
    {
      PORT: String(p),
      HOST: "127.0.0.1",
      DATA_DIR: join(dir, "canon"),
      RECORD_SERVICE_TOKEN: token,
      WS_MEMORY_LIMIT: "1GB",
      WS_THREADS: "2",
      PROJECTOR_SOURCE_URL: feed.url,
      PROJECTOR_POLL_MS: "0",
    },
  );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await stop(child);
    await feed.close();
  };
  onStart(close);
  const call = (path: string, body: unknown = {}) =>
    http(`${base}/v1/workspaces/compare/${path}`, body, {
      authorization: `Bearer ${token}`,
      "x-workspace-id": "compare",
    });
  try {
    await ready(base + "/healthz", child);
    await call("provision");
    for (const kind of ["accounts", "contacts"])
      await batches(join(data, kind + ".ndjson"), async (records, b) => {
        const r = await call(kind + "/upsert", {
          records,
          source: "benchmark",
          idempotencyKey: `seed-${kind}-${b}`,
        });
        const a = r.answer as any;
        if (a.rejected.length || a.upserted !== records.length)
          throw Error(JSON.stringify(a));
        const archiveRows = records.map((record) => {
          const columns = { ...record };
          const createdAt = columns.createdAt;
          delete columns.createdAt;
          delete columns.accountDomain;
          return {
            ...columns,
            source: "benchmark",
            updatedAt: record.updatedAt ?? epoch,
            fieldUpdatedAt: {},
            ...(createdAt === undefined
              ? {}
              : { traits: { benchmarkCreatedAt: String(createdAt) } }),
          };
        });
        for (let i = 0; i < archiveRows.length; i += 1000)
          await call("import/" + kind, {
            rows: archiveRows.slice(i, i + 1000),
          });
        if (b % 40 === 0) console.error(`canon ${kind} batch ${b}`);
      });
    const sampleAccount = (
      await call("accounts/get", { id: account(0, seed).id })
    ).answer as any;
    if (
      sampleAccount.account.annualRevenue !== account(0, seed).annualRevenue ||
      sampleAccount.contacts[0].ownerId !== contacts(0, seed)[0].ownerId ||
      sampleAccount.contacts[0].lifecycleStage !==
        contacts(0, seed)[0].lifecycleStage
    )
      throw Error("supplemental source fields did not load");
    await call("projector/nudge", { wait: true });
    const verify = await call("p/deal/aggregate", {
      measures: [{ fn: "count" }],
    });
    if ((verify.answer as any).rows !== Math.floor(n / 4))
      throw Error("projected deal count mismatch");
    for (let i = 0; i < 50; i++)
      await call("records/edit", {
        object: "account",
        id: account(0, seed).id,
        patch: { ownerId: `change-${i}` },
        actorId: "benchmark",
        idempotencyKey: `q2-change-${i}`,
      });
    await call("rescore", { icp });
    const api = async (q: string): Promise<Sample> => {
      const start = performance.now();
      let serverMs = 0;
      const get = async (path: string, body: unknown = {}) => {
        const r = await call(path, body);
        serverMs += r.serverMs ?? 0;
        return r.answer as any;
      };
      let answer: unknown;
      if (q === "Q1") {
        const r = await get("accounts/list", {
          filter: { industry: ["Software"], country: ["US"], employeeMin: 200 },
          sort: { field: "employees", dir: "desc" },
          limit: 50,
        });
        answer = {
          total: r.total,
          rows: r.rows.map((a: any) => ({
            domain: a.domain,
            employees: a.employees,
          })),
        };
      } else if (q === "Q2") {
        const r = await get("accounts/get", { id: account(0, seed).id });
        const d = await get("p/deal/list", {
          filter: [
            { field: "companyId", op: "eq", value: account(0, seed).id },
          ],
          limit: 200,
        });
        answer = {
          domain: r.account.domain,
          contacts: r.contacts.map((c: any) => c.email).sort(),
          deals: d.rows
            .map((d: any) => ({ id: d.id, amount: d.values.amount }))
            .sort((a: any, b: any) => a.id.localeCompare(b.id)),
          changes: r.history.slice(0, 50).map((h: any) => h.newValue),
        };
      } else if (q === "Q3" || q === "Q3b") {
        const r = await get("p/search", {
          q: q === "Q3b" ? "ova" : "nova",
          objects: ["account", "contact"],
          limit: 25,
          perObject: 25,
        });
        answer = r.hits;
      } else if (q === "Q4")
        answer = (await get("segments/count", { filter: segmentFilter })).total;
      else if (q === "Q5") {
        const out: Record<string, unknown> = {};
        for (const dim of ["industry", "country", "ownerId"]) {
          const r = await get("register/account/aggregate", {
            filter: projectionFilter,
            groupBy: [{ field: dim }],
            measures: [{ fn: "count" }],
          });
          out[dim] = Object.fromEntries(
            r.groups.map((g: any) => [g.keys[0], g.values[0]]),
          );
        }
        const r = await get("accounts/facets", {
          filter: segmentFilter,
          groupBy: "sizeBand",
        });
        out.sizeBand = Object.fromEntries(
          r.groups.map((g: any) => [g.key, g.count]),
        );
        answer = out;
      } else if (q === "Q6" || q === "Q7") {
        const r = await get(
          "p/deal/aggregate",
          q === "Q6"
            ? {
                filter: [{ field: "isClosed", op: "eq", value: false }],
                groupBy: [{ field: "stage" }, { field: "ownerId" }],
                measures: [
                  { fn: "count" },
                  { fn: "sum", field: "amount" },
                  { fn: "sum", field: "amount", weight: "probability" },
                ],
              }
            : {
                filter: [
                  { field: "isWon", op: "eq", value: true },
                  { field: "closeDate", op: "gte", value: "2024-11-01" },
                  { field: "closeDate", op: "lt", value: "2026-11-01" },
                ],
                groupBy: [{ field: "closeDate", bucket: "month" }],
                measures: [{ fn: "count" }, { fn: "sum", field: "amount" }],
              },
        );
        if (r.truncated) throw Error("aggregate truncated");
        answer = Object.fromEntries(
          r.groups.map((g: any) => [g.keys.join("|"), g.values]),
        );
      } else if (q === "Q8") {
        await get("rescore", { icp });
        answer = (await get("segments/count", { filter: { minFit: 100 } }))
          .total;
      } else if (q === "Q9") {
        const r = await get("register/contact/aggregate", {
          filter: [
            { field: "accountFit", op: "gte", value: 100 },
            { field: "title", op: "contains", value: "VP" },
            { field: "title", op: "contains", value: "Sales" },
          ],
          measures: [{ fn: "count" }],
        });
        answer = r.rows;
      } else throw Error("unsupported " + q);
      return { answer, serverMs, clientMs: performance.now() - start };
    };
    return {
      name: "canon",
      query: api,
      bulk: (records, key) =>
        call("accounts/upsert", {
          records,
          source: "benchmark",
          idempotencyKey: key,
        }),
      edit: (id, value, key) =>
        call("records/edit", {
          object: "account",
          id,
          patch: { ownerId: value },
          actorId: "benchmark",
          idempotencyKey: key,
        }),
      count: async () =>
        ((await call("segments/count", { filter: {} })).answer as any).total,
      checkWrite: async (domain, owner) => {
        const r = (
          await call("accounts/get", {
            id: account(Number(/co-(\d+)/.exec(domain)![1]), seed).id,
          })
        ).answer as any;
        if (r.account.ownerId !== owner) throw Error("write readback failed");
      },
      close,
      version: (await (await fetch(base + "/healthz")).json()).version,
      unsupported: {},
    };
  } catch (e) {
    await close();
    throw e;
  }
}
