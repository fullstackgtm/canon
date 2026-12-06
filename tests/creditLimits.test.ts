import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { MICRO, creditMonth } from "../convex/lib/creditPacks.ts";
import { ledgerCsvCell } from "../convex/lib/creditUsage.ts";

const user = { _id: "admin", orgId: "org", role: "admin" };
const f = loadConvex(["credits.ts"], {
  "lib.ts": real => ({ ...real, getCurrentUser: async () => user, requireUser: async () => user }),
  "permissions.ts": real => ({ ...real, workspaceMembers: async () => [user, { _id: "member", id: "member", role: "member" }].map(u => ({ ...u, id: "id" in u ? u.id : u._id })) }),
})["credits.ts"];

function creditFixture(cap = 10 * MICRO) {
  const db = memoryDb({ organizations: [{ _id: "org", creditUnit: "credits", creditBalanceMicro: 100 * MICRO, monthlyCreditCapMicro: cap }] });
  return { db, ctx: { db, scheduler: { runAfter: async () => null } } };
}

test("monthly cap covers holds, direct and legacy charges, landed research and held receipts; releases refund exactly", async () => {
  const { db, ctx } = creditFixture();
  const hold = { orgId: "org", ref: "hold", amountMicro: 7 * MICRO, note: "Research" };
  assert.equal((await f.hold.handler(ctx, hold)).ok, true);
  assert.equal((await f.hold.handler(ctx, hold)).ok, true);
  assert.equal(await f.charge.handler(ctx, { ...hold, ref: "charge", amountMicro: 4 * MICRO }), false);
  assert.equal(await f.record.handler(ctx, { ...hold, kind: "spend", ref: "legacy", amountMicro: -4 * MICRO }), false);
  await db.insert("researchRuns", { _id: "run", orgId: "org", spentMicro: 0 });
  const landed = f.chargeLanded as unknown as (ctx: unknown, run: unknown, args: unknown) => Promise<number>;
  assert.equal(await landed(ctx, await db.get("run"), { ref: "landed", amountMicro: 5 * MICRO, unitMicro: MICRO, note: "Research" }), 3 * MICRO);
  assert.equal(await f.charge.handler(ctx, { ...hold, ref: "no-room", amountMicro: 1 }), false);
  await assert.rejects(f.settle.handler(ctx, { ref: "hold", chargeMicro: 8 * MICRO }));
  await f.chargeHeld.handler(ctx, { holdRef: "hold", ref: "receipt", amountMicro: 2 * MICRO, note: "Research" });
  assert.equal((await db.get("org"))!.creditSpendMicro, 10 * MICRO);
  await f.settle.handler(ctx, { ref: "hold", chargeMicro: 0 });
  assert.equal((await db.get("org"))!.creditSpendMicro, 5 * MICRO);
  assert.equal((await db.get("org"))!.freeCreditsUsedMicro, 5 * MICRO);
  assert.equal(await f.charge.handler(ctx, { ...hold, ref: "rest", amountMicro: 5 * MICRO }), true);
  assert.equal((await f.hold.handler(ctx, { ...hold, ref: "refused", amountMicro: 1 })).reason, "workspace_cap");
  await db.patch("org", { creditSpendMonth: "2000-01", creditSpendMicro: 999 * MICRO });
  assert.equal((await f.limits.handler(ctx, {})).used, 10, "counter rebuild includes receipts once");
  await f.setLimits.handler(ctx, { monthlyCap: 20, lowBalance: null, capPercent: null });
  assert.equal((await f.hold.handler(ctx, { ...hold, ref: "raised" })).ok, true);
});

test("credit alerts notify admins once per month and CSV notes cannot become formulas", async () => {
  const { db, ctx } = creditFixture();
  await f.setLimits.handler(ctx, { monthlyCap: 10, lowBalance: 1100, capPercent: 50 });
  for (let i = 0; i < 2; i++) await f.charge.handler(ctx, { orgId: "org", ref: `c${i}`, amountMicro: 5 * MICRO, note: "Research" });
  assert.equal(db.rows("notifications").length, 1);
  assert.equal(db.rows("notifications")[0].userId, "admin");
  assert.equal((await db.get("org"))!.creditCapAlertMonth, creditMonth(Date.now()));
  assert.equal(ledgerCsvCell('=HYPERLINK("bad")'), '"\'=HYPERLINK(""bad"")"');
  assert.equal(ledgerCsvCell(-3), '"-3"');
});

test("spend surfaces cannot insert a ledger debit outside credits.ts", () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  const writers = walk("convex").filter(p => p.endsWith(".ts") && /\.insert\("creditLedger"/.test(readFileSync(p, "utf8")));
  assert.deepEqual(writers.sort(), ["convex/credits.ts", "convex/devSeed.ts"]);
  const source = readFileSync("convex/credits.ts", "utf8");
  assert.equal([...source.matchAll(/\.insert\("creditLedger"/g)].length, 3, "new ledger writers must be reviewed for cap enforcement");
  for (const path of ["return take(ctx, org", "await take(ctx, org", "handler: holdCredits", "handler: chargeHeldCredits", "settleHold(ctx, a)"]) assert.ok(source.includes(path));
});


test("members cannot change credit limits or read the admin ledger", async () => {
  const { ctx } = creditFixture();
  user.role = "member";
  try {
    await assert.rejects(f.setLimits.handler(ctx, { monthlyCap: 100, lowBalance: null, capPercent: null }));
    assert.equal(await f.limits.handler(ctx, {}), null);
    await assert.rejects(f.ledger.handler(ctx, { since: 0, until: Date.now(), paginationOpts: { numItems: 10, cursor: null } }));
  } finally { user.role = "admin"; }
});

test("old-month holds do not consume or refund the new month's cap", async () => {
  let now = Date.UTC(2026, 9, 31, 23, 59);
  class Clock extends Date { static now() { return now; } }
  const credits = loadConvex(["credits.ts"], {}, { Date: Clock })["credits.ts"];
  const { db, ctx } = creditFixture(10 * MICRO);
  await credits.hold.handler(ctx, { orgId: "org", ref: "oct", amountMicro: 10 * MICRO, note: "Research" });
  now = Date.UTC(2026, 10, 1);
  await credits.charge.handler(ctx, { orgId: "org", ref: "nov", amountMicro: 10 * MICRO, note: "Research" });
  await credits.chargeHeld.handler(ctx, { holdRef: "oct", ref: "receipt", amountMicro: 4 * MICRO, note: "Research", releaseRemainder: true });
  assert.equal((await db.get("org"))!.creditSpendMicro, 10 * MICRO);
  assert.equal((await credits.hold.handler(ctx, { orgId: "org", ref: "blocked", amountMicro: 1, note: "Research" })).reason, "workspace_cap");
});


test("busy legacy workspaces keep spending with caps off and cannot enable an incomplete cap baseline", async () => {
  const { db, ctx } = creditFixture();
  await db.patch("org", { monthlyCreditCapMicro: undefined, creditSpendIncompleteMonth: creditMonth(Date.now()) });
  assert.equal(await f.charge.handler(ctx, { orgId: "org", ref: "uncapped", amountMicro: MICRO, note: "Research" }), true);
  await assert.rejects(f.setLimits.handler(ctx, { monthlyCap: 100, lowBalance: null, capPercent: null }));
  assert.equal((await f.limits.handler(ctx, {})).used, null);
});

test("research starts are refused once the monthly cap is spent, even with credits left", async () => {
  const { ctx } = creditFixture(0);
  const spendable = f.spendableMicro as unknown as (ctx: unknown, org: unknown) => Promise<number>;
  assert.equal(await spendable(ctx, await ctx.db.get("org")), 0);
  const research = loadConvex(["researchAgents.ts"])["researchAgents.ts"];
  const requireResearchCredits = research.requireResearchCredits as unknown as (ctx: unknown, orgId: string) => Promise<void>;
  await assert.rejects(requireResearchCredits(ctx, "org"), /monthly credit cap/);
  await ctx.db.patch("org", { monthlyCreditCapMicro: undefined });
  await requireResearchCredits(ctx, "org");
});
