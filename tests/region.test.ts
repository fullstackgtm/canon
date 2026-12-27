import assert from "node:assert/strict";
import test from "node:test";
import { currencyAt, isAmerican } from "../convex/lib/region.ts";
import { loadConvex, memoryDb } from "./convexHandlers.ts";

test("a currency is guessed from the clock, then the languages, and is dollars when neither says", () => {
  const cases: [string, string[], string][] = [
    ["Europe/Berlin", ["en-US"], "EUR"], ["Europe/London", ["en-GB"], "GBP"], ["America/Toronto", ["en-US"], "CAD"], ["America/New_York", ["en-GB"], "USD"],
    ["Asia/Calcutta", [], "INR"], ["America/Argentina/Buenos_Aires", [], "ARS"], ["Etc/UTC", ["de", "de-CH"], "CHF"], ["UTC", ["en"], "USD"], ["Mars/Base", ["not a tag"], "USD"],
  ];
  for (const [zone, languages, currency] of cases) assert.equal(currencyAt(zone, languages), currency, zone);
});

test("only dollars on a clock of the United States need no question", () => {
  assert.deepEqual([["USD", "America/Chicago"], ["USD", "Pacific/Honolulu"], ["USD", "America/Indiana/Knox"], ["USD", "America/Toronto"], ["USD", "America/Panama"], ["CAD", "America/Toronto"], ["USD", "Europe/Berlin"]].map(([c, z]) => isAmerican(c, z)), [true, true, true, false, false, false, false]);
});

test("a new workspace takes its first browser's clock and money, then its CRM's currency, and never undoes a person's choice", async () => {
  const actor = { _id: "ada", orgId: "", role: "admin" };
  const { "organizations.ts": orgs } = loadConvex(["organizations.ts"], { "lib.ts": (r) => ({ ...r, requireUser: async () => actor, getCurrentUser: async () => actor, agentClientOf: async () => null }) });
  const db = memoryDb({
    organizations: [{ _id: "old", clerkOrgId: "clerk_old", name: "Old", defaultCurrency: "USD", timezone: "America/New_York", crmCounts: { openPipeline: 500 } }],
    integrations: [{ _id: "old_hs", orgId: "old", provider: "hubspot", isActive: true, connectedAt: 1 }],
  });
  const noted = (integrationId: string, currency: string, connectedAt = 1) => orgs.noteCrmCurrency.handler(ctx, { integrationId, connectedAt, currency });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const now = (id: string) => { const o = db.rows("organizations").find((x) => x._id === id)!; return [o.defaultCurrency, o.timezone]; };
  const berlin = { timezone: "Europe/Berlin", languages: ["en-US"] };

  const id = await db.insert("organizations", { clerkOrgId: "clerk_new", name: "New", defaultCurrency: "USD", timezone: "America/New_York", regionSource: { currency: "default", timezone: "default" } });
  await db.insert("integrations", { _id: "hs", orgId: id, provider: "hubspot", isActive: true, connectedAt: 1 });
  const crm = db.rows("integrations").find((r) => r.orgId === id)!._id as string;
  actor.orgId = id;
  actor.role = "rep";
  await orgs.startInRegion.handler(ctx, berlin);
  assert.deepEqual(now(id), ["USD", "America/New_York"], "a member who can't edit the workspace doesn't decide");
  actor.role = "admin";
  await orgs.startInRegion.handler(ctx, { languages: ["de-DE"], timezone: "Not/AZone" });
  assert.deepEqual(now(id), ["EUR", "America/New_York"], "a clock Canon does not know leaves the languages, and the next browser sets it");
  await orgs.startInRegion.handler(ctx, berlin);
  await orgs.startInRegion.handler(ctx, { timezone: "Asia/Tokyo", languages: [] });
  assert.deepEqual(now(id), ["EUR", "Europe/Berlin"]);
  await orgs.updateSettings.handler(ctx, { timezone: "Europe/Vienna" });
  await noted(crm, "SEK", 0);
  assert.deepEqual(now(id), ["EUR", "Europe/Vienna"], "an account since replaced says nothing");
  await noted(crm, "chf");
  assert.deepEqual(now(id), ["CHF", "Europe/Vienna"], "choosing a time zone leaves the currency to the CRM");
  const salesforce = await db.insert("integrations", { orgId: id, provider: "salesforce", isActive: true, connectedAt: 2 });
  await noted(salesforce, "NOK", 2);
  assert.deepEqual([now(id)[0], await orgs.otherCurrency.handler(ctx, {})], ["CHF", "NOK"], "a second CRM asks while the first is connected");
  await db.patch(crm, { isActive: false });
  await noted(salesforce, "NOK", 2);
  assert.equal(now(id)[0], "NOK", "a CRM no longer connected gives way");
  await orgs.updateSettings.handler(ctx, { kept: { defaultCurrency: "EUR", timezone: "Europe/Vienna" } });
  assert.equal((db.rows("organizations").find((o) => o._id === id)!.regionSource as { currency: string }).currency, "crm", "a value that changed since it was shown was not kept");
  await orgs.updateSettings.handler(ctx, { defaultCurrency: "GBP" });
  await noted(salesforce, "SEK", 2);
  await orgs.startInRegion.handler(ctx, berlin);
  assert.deepEqual(now(id), ["GBP", "Europe/Vienna"]);

  // A workspace from before Canon kept who chose: its values stay, and it learns only what its CRM is in.
  actor.orgId = "old";
  await orgs.startInRegion.handler(ctx, berlin);
  await noted("old_hs", "EUR");
  assert.deepEqual([now("old"), await orgs.otherCurrency.handler(ctx, {})], [["USD", "America/New_York"], "EUR"]);
  await orgs.updateSettings.handler(ctx, { timezone: "America/Chicago" });
  assert.equal(await orgs.otherCurrency.handler(ctx, {}), "EUR", "a new clock answers nothing about money");
  await orgs.updateSettings.handler(ctx, { defaultCurrency: "EUR" });
  await orgs.updateSettings.handler(ctx, { defaultCurrency: "GBP" });
  assert.equal(await orgs.otherCurrency.handler(ctx, {}), null, "asked once");
  assert.equal((db.rows("organizations").find((o) => o._id === "old")!.crmCounts as { currency: string }).currency, "USD", "the last sync's total stays in dollars");

  // The form shows a mail provider's domain saved as a guess as empty: left so nothing changes, and typed it is confirmed.
  await db.patch("old", { domain: "gmx.de", domainSource: "email" });
  const website = () => { const o = db.rows("organizations").find((r) => r._id === "old")!; return [o.domain, o.domainSource]; };
  await orgs.updateSettings.handler(ctx, { domain: "" });
  assert.deepEqual(website(), ["gmx.de", "email"]);
  await orgs.updateSettings.handler(ctx, { domain: "gmx.de" });
  assert.deepEqual(website(), ["gmx.de", "manual"]);
});
