import assert from "node:assert/strict";
import { test } from "node:test";
import { backtest, DAY_MS, dealOpenedAt, priorityTier, signalClass, type BacktestDeal, type BacktestSighting } from "../convex/lib/signalBacktest.ts";

const T = Date.UTC(2026, 5, 1);
const deal = (id: string, account: string, isWon: boolean, extra: Partial<BacktestDeal> = {}): BacktestDeal => ({
  id, accountKey: account, domain: `${account}.com`, dealType: "new_business", isClosed: true, isWon,
  openedAt: T, closedAt: T + 30 * DAY_MS, ...extra,
});
const seen = (account: string, daysBefore: number, cls: BacktestSighting["signalClass"], watchedDaysBefore = 200): BacktestSighting =>
  ({ domain: `${account}.com`, source: "job", signalClass: cls, at: T - daysBefore * DAY_MS, seenAt: T - watchedDaysBefore * DAY_MS });

test("the backtest keeps one comparable deal per account, inside the window, and leaves unknowns out", () => {
  const deals = [
    deal("w1", "a", true), deal("w0", "a", true, { closedAt: T }), // two wins at one account: only the latest counts
    deal("l1", "b", false),
    deal("x1", "c", true), deal("x2", "c", false), // both outcomes: left out
    deal("r1", "d", true, { dealType: "renewal" }),
    deal("o1", "e", false, { isClosed: false }),
    deal("u1", "f", false), // never watched: unknown
    deal("n1", "g", true, { domain: null }),
  ];
  const sightings = [
    seen("a", 30, "hiring_sales"),
    seen("b", 120, "hiring_sales"), // outside the 90-day window, and b was watched: absent
    seen("c", 10, "hiring_sales"),
    seen("f", 10, "hiring_other", 10), // f's board was first read inside the window: hiring_sales unknown
  ];
  const r = backtest(deals, sightings, 90);
  assert.deepEqual(r.compared, { won: 1, lost: 2 });
  assert.deepEqual(r.excluded, { notNewBusiness: 1, open: 1, noDomain: 1, bothOutcomes: 2, olderDealSameAccount: 1 });
  const sales = r.classes.find((c) => c.signalClass === "hiring_sales")!;
  assert.deepEqual(sales.won, { present: 1, known: 1 });
  assert.deepEqual(sales.lost, { present: 0, known: 1 }, "f is unknown, not absent");
  assert.equal(sales.differencePts, 100);
  assert.equal(sales.enoughData, false);
  // A signal dated after the opportunity opened never counts, even inside the window's length.
  const after = backtest([deal("w", "a", true)], [{ ...seen("a", -5, "hiring_sales") }], 90);
  assert.deepEqual(after.classes.find((c) => c.signalClass === "hiring_sales")!.won, { present: 0, known: 1 });
});

test("signal classes and the opportunity's open date come from the source's own data", () => {
  assert.equal(signalClass("job", "hiring: Account Executive"), "hiring_sales");
  assert.equal(signalClass("job", "hiring: Staff Engineer"), "hiring_other");
  assert.equal(signalClass("job", "reposted: Account Executive"), "job_reposted");
  assert.equal(signalClass("social", "social: linkedin"), null);
  assert.equal(dealOpenedAt({ CreatedDate: "2026-01-02T00:00:00Z" }, 5), Date.UTC(2026, 0, 2));
  assert.equal(dealOpenedAt({ properties: { createdate: "2026-01-03" } }, 5), Date.UTC(2026, 0, 3));
  assert.equal(dealOpenedAt(undefined, 5), 5);
});

test("fit gates the priority tier; signals only raise it", () => {
  assert.equal(priorityTier(false, ["hiring_sales"], ["hiring_sales"]), "off");
  assert.equal(priorityTier(true, ["hiring_sales", "blog_post"], ["hiring_sales"]), "full");
  assert.equal(priorityTier(true, ["blog_post"], ["hiring_sales"]), "light");
  assert.equal(priorityTier(true, [], ["hiring_sales"]), "nurture");
});
