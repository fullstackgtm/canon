import assert from "node:assert/strict";
import test from "node:test";
import { accessOf } from "../convex/lib/access.ts";
import { winnersCheck } from "../convex/lib/tam/winnersCheck.ts";

const accounts = Array.from({ length: 20 }, (_, i) => ({ fit: i / 20, count: 1 }));

test("compares won fits with the histogram and counts the top quarter", () => {
  assert.deepEqual(winnersCheck(accounts, accounts.slice(10).map((a) => a.fit)), {
    status: "ready", wonAccounts: 10, totalAccounts: 20, medianPercentile: 75, topQuarter: 5, below60: false,
  });
});

test("refuses statistics below ten visible won accounts", () => {
  assert.deepEqual(winnersCheck(accounts, accounts.slice(0, 9).map((a) => a.fit)), { status: "needs-ten", wonAccounts: 9, required: 10 });
  assert.deepEqual(winnersCheck(accounts, accounts.slice(0, 10).map((a) => a.fit)), {
    status: "ready", wonAccounts: 10, totalAccounts: 20, medianPercentile: 25, topQuarter: 0, below60: true,
  });
});

test("ties share a midpoint rank and the warning applies strictly below 60", () => {
  assert.deepEqual(winnersCheck([{ fit: 1, count: 20 }], Array(11).fill(1)), {
    status: "ready", wonAccounts: 11, totalAccounts: 20, medianPercentile: 50, topQuarter: 0, below60: true,
  });
  assert.deepEqual(winnersCheck(accounts, accounts.slice(7, 17).map((a) => a.fit)), {
    status: "ready", wonAccounts: 10, totalAccounts: 20, medianPercentile: 60, topQuarter: 2, below60: false,
  });
});

const winnersHandlers = (async () => {
  const { loadConvex } = await import("./convexHandlers.ts");
  return loadConvex(["icpWinners.ts"], {
    "records.ts": (real) => ({ ...real, requireCaller: async () => ({ orgId: "org", access: accessOf({ userId: "u", role: "rep" }) }), callerClient: (ctx: { client: unknown }) => ctx.client }),
  })["icpWinners.ts"];
})();

/** The caller's customers with a fit of 0..100, `per` a page, `pages` of them. */
const client = (fits: (page: number) => Array<number | null>, pages: number, histogram: Array<{ fit: number; count: number }>) => ({
  listRegister: async (_org: string, object: string, args: { cursor?: string; filter: unknown }) => {
    assert.equal(object, "account");
    assert.deepEqual(JSON.parse(JSON.stringify(args.filter)), [{ field: "isCustomer", op: "eq", value: true }]);
    const page = Number(args.cursor ?? 0);
    assert.ok(page < 5, "reads at most 500");
    return { rows: fits(page).map((fit) => ({ values: { fit } })), nextCursor: page + 1 < pages ? String(page + 1) : null };
  },
  aggregate: async () => ({ groups: histogram.map((a) => ({ keys: [a.fit * 100], values: [a.count] })), truncated: false }),
});

test("the read compares every customer's stored fit with the histogram, and samples the first 500", async () => {
  const handlers = await winnersHandlers;
  const read = async (of: ReturnType<typeof client>) => JSON.parse(JSON.stringify(await handlers.read.handler({ runQuery: async () => true, client: of }, {})));
  assert.deepEqual(await read(client((page) => (page ? [accounts[9]!.fit * 100, null] : accounts.slice(0, 9).map((a) => a.fit * 100)), 2, accounts)), { sampled: false, check: {
    status: "ready", wonAccounts: 10, totalAccounts: 20, medianPercentile: 25, topQuarter: 0, below60: true,
  } });
  const { sampled, check } = await read(client(() => Array(100).fill(100), 9, [{ fit: 1, count: 1000 }]));
  assert.deepEqual([sampled, check.wonAccounts], [true, 500]);
});
