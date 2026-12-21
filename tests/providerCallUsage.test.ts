import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

const now = Date.UTC(2026, 10, 30, 15);
let at = now;
class TestDate extends Date {
  static now() { return at; }
}
const modules = loadConvex(["records.ts", "usage.ts", "marketSources.ts", "tamInvestigations.ts"], {
  "lib.ts": (real) => ({ ...real, getCurrentUser: async () => ({ orgId: "org", role: "admin" }) }),
}, { Date: TestDate });

const email = { provider: "treg", orgId: "org", endpoint: "hunter.people.email.find", feature: "find_email", outcome: "hit", costMicro: 1 };

test("all receipt writers add to the same monthly counter and keep tenant and month boundaries", async () => {
  const db = memoryDb({
    providerCalls: [
      { ...email, _id: "legacy", at: now - 1_000 },
      { ...email, _id: "older", at: Date.UTC(2026, 9, 31) },
      { ...email, _id: "other", orgId: "other", at: now },
    ],
    marketSourceSearches: [{ _id: "run", orgId: "org", calls: 0, costMicro: 0 }],
  });
  const ctx = { db };
  const records = modules["records.ts"];
  const usage = modules["usage.ts"];
  assert.equal((await usage.emailAllowance.handler(ctx, {})).used, 1);
  const id = await records.recordProviderCall.handler(ctx, email);
  assert.equal((await db.get(id))?.endpoint, email.endpoint);
  await modules["tamInvestigations.ts"].recordCall.handler(ctx, { orgId: "org", provider: "openrouter", endpoint: "model", costMicro: 3, hit: false });
  await modules["marketSources.ts"].recordCall.handler(ctx, { runId: "run", provider: "openrouter", endpoint: "model", costMicro: 2, hit: true });
  const summary = await usage.summary.handler(ctx, {});
  assert.deepEqual(Array.from(summary.categories, ({ feature, calls, hits }: { feature: string; calls: number; hits: number }) => [feature, calls, hits]), [
    ["tam_investigation", 1, 0], ["find_email", 2, 2], ["tam_sources", 1, 1],
  ]);
  assert.equal(db.rows("providerCallMonthlyUsage").length, 1);
  assert.equal((await usage.emailAllowance.handler(ctx, {})).used, 2);

  try {
    at = Date.UTC(2026, 11, 1);
    assert.equal((await usage.emailAllowance.handler(ctx, {})).used, 0);
    await records.recordProviderCall.handler(ctx, email);
    assert.equal((await usage.emailAllowance.handler(ctx, {})).used, 1);
    assert.equal(db.rows("providerCallMonthlyUsage").length, 2);
  } finally {
    at = now;
  }
});

test("a sampled legacy month still counts quota hits beyond the summary read budget", async () => {
  const db = memoryDb({ providerCalls: [
    ...Array.from({ length: 1005 }, (_, i) => ({ ...email, _id: `unrelated-${i}`, endpoint: "other", feature: "populate", at: now - 1_000 })),
    ...Array.from({ length: 100 }, (_, i) => ({ ...email, _id: `paid-${i}`, at: now - 500 })),
  ] });
  const ctx = { db };
  const records = modules["records.ts"];
  const usage = modules["usage.ts"];
  assert.deepEqual({ ...await records.reservePaidEmailLookup.handler(ctx, { orgId: "org" }) }, { limit: "monthly_free" });
  await records.recordProviderCall.handler(ctx, { ...email, outcome: "miss" });
  assert.equal((await usage.summary.handler(ctx, {})).categoriesTruncated, true);
  assert.equal((await usage.emailAllowance.handler(ctx, {})).remaining, 0);
});
