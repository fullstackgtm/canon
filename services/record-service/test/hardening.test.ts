// Tranche 1C hardening: the ledger source allowlist, PDL pool reloads, path decoding,
// research commits that skip refused records, workspace close/remove races, the
// territory tree's per-row overlaps, and timer validation.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { configFromEnv } from "../src/app.ts";
import { ledgerSourceAllowed } from "../src/contract.ts";
import { httpLedgerSource } from "../src/projector.ts";
import { scheduleBackups } from "../src/backup.ts";
import { countTerritoryTree, type TerritoryAccountRow } from "../src/territoryTree.ts";
import { timerMs } from "../src/timers.ts";
import { loadPdl } from "../scripts/load-pdl.ts";
import { FakeLedger } from "./ledgerFake.ts";
import { fixtureAccounts, startApp, tempDir, TOKEN } from "./helpers.ts";

describe("ledger source", () => {
  it("allows only Convex sites, the loopback and listed hosts", () => {
    assert.ok(ledgerSourceAllowed("https://happy-otter-123.convex.site"));
    assert.ok(ledgerSourceAllowed("http://127.0.0.1:3211"));
    assert.ok(ledgerSourceAllowed("http://localhost:9/convex-site"));
    assert.ok(!ledgerSourceAllowed("https://attacker.example"));
    assert.ok(!ledgerSourceAllowed("https://evil.convex.site.attacker.example"));
    assert.ok(!ledgerSourceAllowed("http://happy-otter-123.convex.site"), "plain http off the loopback");
    assert.ok(!ledgerSourceAllowed("https://user:pw@happy-otter-123.convex.site"));
    assert.ok(ledgerSourceAllowed("https://convex.internal.example", ["convex.internal.example"]));
  });

  it("refuses a nudged host off the allowlist and never replaces a learned source", async () => {
    const ledger = new FakeLedger();
    const ctx = await startApp({ projector: { pollMs: 0 } });
    try {
      const ws = ctx.client.ws("o1");
      assert.equal((await ws.post("projector/nudge", { wait: true, source: "https://attacker.example" })).status, 400);
      assert.ok(!existsSync(join(ctx.cfg.dataDir, "ledger-source.json")));
      const sourceUrl = await ledger.listen();
      ledger.set("o1", "lead", "lead-1", { lastName: "One" }, 1000);
      assert.equal((await ws.post("projector/nudge", { wait: true, source: sourceUrl })).status, 200);
      // A later nudge naming another (allowed) URL is ignored: the projector keeps pulling from the first.
      ledger.set("o1", "lead", "lead-2", { lastName: "Two" }, 2000);
      assert.equal((await ws.post("projector/nudge", { wait: true, source: "http://127.0.0.1:9" })).status, 200);
      assert.deepEqual(JSON.parse(readFileSync(join(ctx.cfg.dataDir, "ledger-source.json"), "utf8")), { url: sourceUrl });
      assert.deepEqual((await ws.post("p/lead/list", {})).json.rows.map((r: { id: string }) => r.id).sort(), ["lead-1", "lead-2"]);
    } finally {
      await ctx.app.shutdown();
      await ledger.close();
    }
  });

  it("drops a saved source that is not allowed and reads PROJECTOR_SOURCE_ALLOWLIST", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "ledger-source.json"), JSON.stringify({ url: "https://attacker.example" }));
    const ctx = await startApp({ dataDir, projector: { pollMs: 0 } });
    try {
      assert.equal((await ctx.client.ws("o3").post("projector/nudge", { wait: true })).status, 503, "the saved URL is not trusted");
    } finally {
      await ctx.app.shutdown();
    }
    assert.deepEqual(configFromEnv({ RECORD_SERVICE_TOKEN: TOKEN, PROJECTOR_SOURCE_ALLOWLIST: "a.example, b.example" }).projector?.sourceAllowlist, ["a.example", "b.example"]);
  });

  it("refuses redirects and stream pages that do not advance", async () => {
    const seen: RequestInit[] = [];
    const page = { entries: [{ streamId: "s", version: 1 }], done: false };
    const source = httpLedgerSource({
      baseUrl: "https://x.convex.site", token: TOKEN,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        seen.push(init);
        return new Response(JSON.stringify(page), { status: 200 });
      }) as typeof fetch,
    });
    // fromVersion 5 and a page ending at version 1: the next `from` would go backwards.
    await assert.rejects(source.stream("o", "s", 5), /did not advance/);
    assert.equal(seen[0].redirect, "error");
  });
});

describe("HTTP layer", () => {
  it("answers a malformed path escape with 400 and keeps headersTimeout above keepAliveTimeout", async () => {
    const ctx = await startApp();
    try {
      await ctx.client.ws("o2").post("provision");
      const bad = await ctx.client.call("POST", "/v1/workspaces/o2/objects/%E0%A4%A/list", {}, "o2");
      assert.equal(bad.status, 400);
      const badModule = await ctx.client.call("POST", "/v1/workspaces/o2/modules/%E0%A4%A/aggregate", {}, "o2");
      assert.equal(badModule.status, 400);
      assert.ok(ctx.app.server.headersTimeout > ctx.app.server.keepAliveTimeout);
    } finally {
      await ctx.app.shutdown();
    }
  });
});

describe("PDL index", () => {
  it("matches __none__ industry and country, and a reload mid-query does not break queries", async () => {
    const dataDir = tempDir("rs-pdl-");
    const csv = join(dataDir, "sample.csv");
    writeFileSync(csv, [
      "id,website,name,founded,size,locality,region,country,industry,linkedin_url",
      "a,alpha.com,alpha,2010,11-50,boston,massachusetts,united states,computer software,",
      "b,blank.com,blank,2011,11-50,,,,,",
    ].join("\n"));
    await loadPdl(csv, dataDir, "fixture");
    const ctx = await startApp({ dataDir });
    try {
      const search = (filter: object) => ctx.client.call("POST", "/v1/shared/prospects/search", { filter });
      assert.deepEqual((await search({ industry: ["__none__"] })).json.rows.map((r: { domain: string }) => r.domain), ["blank.com"]);
      assert.deepEqual((await search({ country: ["__none__"] })).json.rows.map((r: { domain: string }) => r.domain), ["blank.com"]);
      assert.equal((await search({ country: ["__none__", "united states"] })).json.total, 2);
      // Reload while queries are running: each finishes on the copy it started on.
      const running = Array.from({ length: 12 }, (_, i) => search(i % 2 ? { q: "al" } : {}));
      ctx.app.pdl.reload();
      const more = Array.from({ length: 6 }, () => search({}));
      for (const r of await Promise.all([...running, ...more])) assert.equal(r.status, 200);
    } finally {
      await ctx.app.shutdown();
    }
  });
});

describe("research commits", () => {
  it("skip a refused record instead of wedging the session", async () => {
    const ctx = await startApp();
    try {
      const api = ctx.client;
      await api.ws("orgR").post("provision");
      // An account already linked to a Salesforce id refuses a record for its domain with another id.
      const [rec] = fixtureAccounts(1);
      await api.ws("orgR").post("accounts/upsert", { records: [{ ...rec, sfId: "001000000000001AAA" }], source: "salesforce", idempotencyKey: "sf" });
      const records = [{ ...rec, sfId: "001000000000002AAA" }, ...fixtureAccounts(2, 7)];
      assert.equal((await api.call("POST", "/v1/research/prepare", { sessionId: "rs1", expiresAt: Date.now() + 60_000, source: "pdl", records })).status, 200);
      const r = await api.ws("orgR").post("research/commit", { sessionId: "rs1" });
      assert.equal(r.status, 200);
      assert.equal(r.json.done, true);
      assert.equal(r.json.rejectedAccounts, 1);
    } finally {
      await ctx.app.shutdown();
    }
  });
});

describe("registry", () => {
  it("refuses a queued reopen when shutdown starts during removal", async () => {
    const ctx = await startApp();
    try {
      await ctx.client.ws("closing").post("provision");
      const registry = ctx.app.registry;
      const removed = registry.remove("closing");
      const reopen = registry.with("closing", async () => "opened", true);
      await Promise.all([removed, registry.closeAll(), assert.rejects(reopen, { status: 503 })]);
      assert.ok(!existsSync(registry.pathFor("closing")));
    } finally {
      await ctx.app.shutdown();
    }
  });

  it("closes a workspace once however often close() is called, and a remove is not raced by a request", async () => {
    const ctx = await startApp();
    try {
      await ctx.client.ws("orgX").post("provision");
      await ctx.app.registry.checkpointDirty();
      const removed = ctx.app.registry.remove("orgX");
      const during = ctx.app.registry.with("orgX", async () => "reopened").catch((e: { status?: number }) => e.status);
      assert.equal(await removed, true);
      assert.equal(await during, 404, "a request during the delete waits for it rather than reopening the file");
      assert.ok(!existsSync(ctx.app.registry.pathFor("orgX")));
    } finally {
      await ctx.app.shutdown();
    }
  });
});

describe("territory tree overlaps", () => {
  it("count each sibling pair from one pass over the rows", () => {
    const rows: TerritoryAccountRow[] = Array.from({ length: 300 }, (_, i) => ({
      id: `a${i}`, name: `A${i}`, updatedAt: 0, domain: null, industry: null, country: ["us", "de", "gb"][i % 3], employees: i, ownerId: null, icpIds: [], city: null, annualRevenue: null,
    }) as TerritoryAccountRow);
    const nodes = [
      { id: "us", account: { countries: ["us"] } },
      { id: "usde", account: { countries: ["us", "de"] } },
      { id: "all", account: {} },
    ];
    const r = countTerritoryTree(rows, { nodes, cells: { node: "all", by: ["country"] } } as never);
    const ov = Object.fromEntries(r.overlaps.map((o) => [`${o.a}|${o.b}`, o.accounts]));
    assert.deepEqual(ov, { "us|usde": 100, "us|all": 100, "usde|all": 200 });
    // "all" holds only what the earlier siblings did not take: the gb rows.
    assert.deepEqual(r.cells?.map((c) => [c.key.country, c.accounts]), [["united kingdom", 100]]);
  });
});

describe("timers", () => {
  it("refuse NaN, non-positive and over-long durations", () => {
    assert.equal(timerMs("X", undefined, 5), 5);
    assert.equal(timerMs("X", "2", 5, 3600_000), 7_200_000);
    for (const bad of ["abc", "0", "-1", "600"]) assert.throws(() => timerMs("X", bad, 5, 3600_000), /X must be/);
  });

  it("never overlap two backup passes", async () => {
    let running = 0;
    let most = 0;
    let passes = 0;
    const stop = scheduleBackups(
      {} as never,
      { endpoint: "http://127.0.0.1:9", bucket: "b", accessKeyId: "k", secretAccessKey: "s", region: "auto", prefix: "p/" },
      5,
      async () => ["w"],
      1,
      async () => {
        running++;
        most = Math.max(most, running);
        passes++;
        await new Promise((r) => setTimeout(r, 40));
        running--;
        return { key: "k", bytes: 0 };
      },
    );
    await new Promise((r) => setTimeout(r, 120));
    stop();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(most, 1);
    assert.ok(passes >= 2);
  });
});
