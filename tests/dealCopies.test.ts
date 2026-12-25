// A workspace with HubSpot and Salesforce both connected reads a deal twice when HubSpot's own Salesforce sync made
// its copy (convex/dealCopies.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { twinsOf, type TwinDeal } from "../convex/lib/dealTwins.ts";
import { createHubspotImportClient } from "../engine/src/sync/hubspotImport/client.ts";

const { "dealCopies.ts": copies, "hubspot.ts": hubspot } = loadConvex(["dealCopies.ts", "hubspot.ts"]);

const DAY = 86_400_000;
const base = { orgId: "org1", name: "Big", currency: "USD", closeDate: "2026-12-01", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false, createdAt: 5 * DAY, updatedAt: 6 * DAY, lastSyncAt: 6 * DAY };
const inHubspot = { ...base, crmProvider: "hubspot" };
// 15 characters as HubSpot may hold it, 18 as Salesforce's API gives it.
const SHORT = "0063600000XyZab", LONG = "0063600000XyZabAAF", ABSENT = "0063600000AbCdeAAB";
const CHANGED = { crmId: "1", name: "Bigger", amount: 700, closeDate: "2026-12-02", dealType: "new_business", revenueType: "one_time", isClosed: false, isWon: false, rawData: { updatedAt: new Date(9 * DAY).toISOString() } };

test("the HubSpot copy of a live Salesforce deal is archived once; one worked on, unmatched or restored stays", async () => {
  const db = memoryDb({
    integrations: [{ _id: "i:h", orgId: "org1", provider: "hubspot", isActive: true, connectedAt: DAY }, { _id: "i:s", orgId: "org1", provider: "salesforce", isActive: true, connectedAt: DAY }],
    deals: [
      { _id: "deals:sf", ...base, crmProvider: "salesforce", crmId: LONG },
      { _id: "deals:copy", ...inHubspot, crmId: "1" },
      { _id: "deals:worked", ...inHubspot, crmId: "2" },
      { _id: "deals:absent", ...inHubspot, crmId: "3" },
      { _id: "deals:staffed", ...inHubspot, crmId: "4" },
      { _id: "deals:booked", ...inHubspot, crmId: "5" },
    ],
    // A person put someone on one deal; a sync did on the copy.
    canonEntities: [{ _id: "e:staffed", orgId: "org1", projectionId: "deals:staffed", projectionTable: "deals", entityType: "opportunity", createdAt: 1 }, { _id: "e:copy", orgId: "org1", projectionId: "deals:copy", projectionTable: "deals", entityType: "opportunity", createdAt: 1 }],
    associations: [{ _id: "a:1", orgId: "org1", association: "deal_contact", fromId: "e:staffed", toId: "c1", streamId: "s:1" }, { _id: "a:2", orgId: "org1", association: "deal_contact", fromId: "e:copy", toId: "c1", streamId: "s:2" }],
    ledgerEntries: [{ _id: "l:1", orgId: "org1", streamId: "s:1", version: 1, actor: { kind: "user", id: "u1" } }, { _id: "l:2", orgId: "org1", streamId: "s:2", version: 1, actor: { kind: "integration", id: "hubspot" } }],
    revenueContracts: [{ _id: "revenueContracts:r", orgId: "org1", dealId: "deals:booked" }],
    callRecordings: [{ _id: "callRecordings:c", orgId: "org1", dealId: "deals:worked" }],
  });
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  const candidates = async () => (await copies.candidates.handler(ctx, { orgId: "org1", cursor: null }))?.deals ?? null;
  const archive = (connectedAt = DAY) => copies.archive.handler(ctx, { orgId: "org1", connectedAt, deals: [{ crmId: "1", salesforceId: SHORT }, { crmId: "2", salesforceId: LONG }, { crmId: "3", salesforceId: ABSENT }, { crmId: "4", salesforceId: LONG }, { crmId: "5", salesforceId: LONG }] });
  const deal = (id: string) => db.rows("deals").find((d) => d._id === id)!;

  assert.deepEqual([...(await candidates())!], ["1", "2", "3", "4", "5"]);
  assert.equal(await archive(2 * DAY), 0, "another portal connected since");
  assert.equal(await archive(), 1);
  assert.ok(deal("deals:copy").archivedAt);
  assert.equal(deal("deals:copy").copyOf, "deals:sf");
  for (const id of ["deals:sf", "deals:worked", "deals:absent", "deals:staffed", "deals:booked"]) assert.equal(deal(id).archivedAt, undefined, id);

  // HubSpot still holds the copy: its totals count it, and a change there does not bring it back.
  const totals = async () => (await hubspot.dealTotalsPage.handler(ctx, { orgId: "org1", cursor: null })).totals;
  assert.equal((await totals()).deals, 5);
  await hubspot.upsertDeals.handler(ctx, { orgId: "org1", deals: [CHANGED] });
  assert.ok(deal("deals:copy").archivedAt);
  assert.equal((await totals()).openPipeline, 700, "HubSpot's new amount");
  await db.patch("deals:copy", { crmGoneAt: 9 * DAY });
  assert.equal((await totals()).deals, 4, "HubSpot deleted the copy");

  await hubspot.upsertDeals.handler(ctx, { orgId: "org1", deals: [CHANGED] });
  assert.equal((await totals()).deals, 5, "and brought it back");

  // A person who restores it keeps it.
  await db.patch("deals:copy", { archivedAt: undefined });
  assert.equal(await archive(), 0);
  // With one CRM no deal is here twice.
  await db.patch("i:s", { isActive: false });
  assert.equal(await candidates(), null);
  assert.equal(await archive(), 0);
});

test("the opportunity ids HubSpot holds are read in batches; a deal without one is left out", async () => {
  const sent: Array<{ properties: string[]; inputs: unknown[] }> = [];
  const client = createHubspotImportClient({
    getAccessToken: () => "t",
    fetchImpl: (async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      sent.push(body);
      return Response.json({ results: body.inputs.map(({ id }: { id: string }) => ({ id, properties: { opp: id === "7" ? null : `sf${id}` } })) });
    }) as unknown as typeof fetch,
  });
  const got = await client.propertyOf("deals", Array.from({ length: 101 }, (_, i) => String(i)), "opp");
  assert.deepEqual([got.size, got.get("100"), got.has("7")], [100, "sf100", false]);
  assert.deepEqual(sent.map((b) => [b.properties, b.inputs.length]), [[["opp"], 100], [["opp"], 1]]);
});

test("a deal here before its CRM was connected is a clear match only when nothing else could be meant", () => {
  const own: TwinDeal = { id: "own", name: "Rollout", companyId: "acc_1", amount: 500, currency: "USD", closeDate: "2026-12-01", isClosed: false, isWon: false };
  const crm = (over: Partial<TwinDeal> = {}): TwinDeal => ({ ...own, id: "crm", amount: 900, closeDate: "2026-12-20", ...over });
  const match = (deals: TwinDeal[], rivals = 0, ids?: Parameters<typeof twinsOf>[3]) => twinsOf(own, deals, rivals, ids).map((t) => [t.deal.id, t.clear]);
  assert.deepEqual(match([crm({ name: "rollout" })]), [["crm", true]], "one name, one company");
  assert.deepEqual(match([crm({ companyId: undefined })]), [["crm", false]], "a name alone");
  assert.deepEqual(match([crm({ companyId: "acc_2" })]), [["crm", false]], "a name at another company");
  assert.deepEqual(match([crm(), crm({ id: "crm2" })]), [["crm", false], ["crm2", false]], "two there with the name");
  assert.deepEqual(match([crm()], 1), [["crm", false]], "two here with the name");
  assert.deepEqual(match([crm({ isClosed: true, isWon: true })]), [["crm", false]], "won there, open here");
  assert.deepEqual(match([crm({ closeDate: "2027-12-01" })]), [["crm", false]], "a year apart: a renewal");
  assert.deepEqual(match([crm({ name: "Seats" })]), [], "only the company");
  assert.deepEqual(match([crm({ name: "Seats", amount: 500 })]), [["crm", false]], "the company and the money");
  // The id a file from that CRM gave it decides: renamed, it is still the one, and the namesake is not.
  assert.deepEqual(match([crm(), crm({ id: "same", name: "Renamed", companyId: "acc_9" })], 1, (d) => (d.id === "same" ? "same" : "other")), [["same", true]]);
  assert.deepEqual(match([crm()], 0, () => "other"), [["crm", false]], "the file gave it another id");
});
