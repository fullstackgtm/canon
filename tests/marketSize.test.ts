import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex } from "./convexHandlers.ts";

test("marketSize facets skips record-service on self-host without a shared index and stays quiet on 503 index-not-loaded", async () => {
  let marketFacetsCalls = 0;
  let failure: Error | null = null;
  const warnings: string[] = [];
  const env: Record<string, string | undefined> = {};
  const loaded = loadConvex(["marketSize.ts"], {
    "records.ts": () => ({
      requireCaller: async () => ({ orgId: "org", user: { _id: "u1" } }),
      clientFor: () => ({
        marketFacets: async () => {
          marketFacetsCalls++;
          if (failure) throw failure;
          return { groups: [{ key: "us", count: 10 }], total: 10, truncated: false };
        },
      }),
    }),
  }, {
    process: { env },
    console: { warn: (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); } },
  })["marketSize.ts"]!;

  const ctx = { runQuery: async () => null, runMutation: async () => null };

  // Self-host without BACKUP_S3_BUCKET: never calls record-service, never warns.
  env.APP_ENVIRONMENT = "selfhost";
  assert.equal(await loaded.facets.handler(ctx, { groupBy: "country" }), null);
  assert.equal(marketFacetsCalls, 0);
  assert.equal(warnings.length, 0);

  // When an index is expected (e.g. non-self-host or R2 configured) and record-service returns 503 PDL not loaded: quiet null.
  delete env.APP_ENVIRONMENT;
  failure = new Error("record service /v1/shared/prospects/facets failed: HTTP 503 {\"error\":\"PDL company index not loaded\"}");
  assert.equal(await loaded.facets.handler(ctx, { groupBy: "country" }), null);
  assert.equal(marketFacetsCalls, 1);
  assert.equal(warnings.length, 0);

  // Unexpected errors still log a warning.
  failure = new Error("record service /v1/shared/prospects/facets failed: HTTP 500 internal error");
  assert.equal(await loaded.facets.handler(ctx, { groupBy: "country" }), null);
  assert.equal(marketFacetsCalls, 2);
  assert.equal(warnings.length, 1);
});
