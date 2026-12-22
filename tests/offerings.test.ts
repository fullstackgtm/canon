import assert from "node:assert/strict";
import test from "node:test";
import { loadConvex, memoryDb } from "./convexHandlers.ts";
import { competitorFinding, offeringFromResearch, verifiedPricing, websiteRefreshPatch, yearlySeatPriceUsd } from "../convex/lib/offerings.ts";
import { resolveObjectDef, STANDARD_OBJECTS, coerce } from "../convex/lib/objects/registry.ts";

const evidence = [{ url: "https://acme.example/", quote: "Acme schedules field crews." }];
const company = {
  name: "Acme",
  summary: "Scheduling for field crews.",
  evidence,
  brand: { sourceUrl: "https://acme.example/", customers: [{ name: "Northwind", logoUrl: "" }, { name: "northwind ", logoUrl: "" }, { name: "Contoso", logoUrl: "" }] },
};

test("signup research becomes an offering the registry accepts, with its quotes as evidence", () => {
  const draft = offeringFromResearch({
    domain: "acme.example",
    companyFinding: company,
    companySummaryEdit: "Crew scheduling for field service teams.",
    brief: {
      positioning: [
        { kind: "claim", text: "Fewer missed visits.", evidence: [] },
        { kind: "alternative", text: "Spreadsheets and phone calls", evidence: [{ url: "https://acme.example/why", quote: "Stop scheduling on spreadsheets." }] },
      ],
    },
  });
  assert.ok(draft);
  // The visitor's corrected summary wins; customers are one per line, duplicates dropped; only alternatives are kept.
  assert.deepEqual(draft.values, {
    name: "Acme", active: true, summary: "Crew scheduling for field service teams.", website: "https://acme.example",
    customers: "Northwind\nContoso", alternatives: "Spreadsheets and phone calls",
  });
  assert.equal(draft.evidence, '"Acme schedules field crews." (https://acme.example/)\n"Stop scheduling on spreadsheets." (https://acme.example/why)');
  const coerced = coerce(resolveObjectDef(STANDARD_OBJECTS.offering), draft.values, { mode: "create" });
  assert.deepEqual(coerced.ok ? [] : coerced.errors, []);
});

test("research that found no company makes no offering", () => {
  assert.equal(offeringFromResearch({ domain: "acme.example" }), null);
  assert.equal(offeringFromResearch({ domain: "acme.example", companyFinding: { ...company, name: "  " } }), null);
});

test("a website refresh fills blanks, preserves zero, and includes receipts only for changed fields", () => {
  const url = "https://atlas.example/plans";
  const quote = "Plans start at USD 49 per month";
  const findings = verifiedPricing({
    startingPrice: { value: 4900, page: 0, quote },
    billingPeriod: { value: "month", page: 0, quote },
    pricingModel: { value: "seat", page: 0, quote },
    pricingNotes: { value: "Discount available", page: 0, quote: "Discount available" },
  }, [{ url, text: quote }]);
  findings.competitors = competitorFinding([{ name: "Rival\n A", url: "https://www.rival.example/" }]);
  const existing = { name: "Atlas", summary: "Original summary", startingPrice: 0, billingPeriod: " ", competitors: "Manual rival", customers: "Existing customer" };
  const fill = websiteRefreshPatch(existing, findings, false);
  assert.deepEqual(fill.values, { billingPeriod: "month" });
  assert.deepEqual(fill.evidenceByField, { billingPeriod: `"${quote}" (${url})` });

  const overwrite = websiteRefreshPatch(existing, findings, true);
  assert.deepEqual(overwrite.values, { startingPrice: 4900, billingPeriod: "month", competitors: "Rival A (rival.example)" });
  assert.match(overwrite.evidenceByField.competitors!, /Market competitor discovery:\nRival A \(rival\.example\)/);
  assert.deepEqual(websiteRefreshPatch({ ...existing, ...overwrite.values }, findings, true), { values: {}, evidenceByField: {} });
});

test("only recurring per-seat prices become annual dollars", () => {
  for (const [pricingModel, startingPrice, billingPeriod, expected] of [
    ["per_seat", 1299, "month", 155.88],
    ["per_seat", 12345, "year", 123.45],
    ["per_seat", 0, "year", null],
    ["per_seat", -100, "month", null],
    ["per_seat", 500, "one_time", null],
    ["per_seat", 500, undefined, null],
    ["flat", 500, "month", null],
  ] as const) {
    assert.equal(yearlySeatPriceUsd({ pricingModel, startingPrice, billingPeriod }), expected);
  }
});

test("TAM uses a typed price, then the first offering’s visible price, then the placeholder", async () => {
  const tam = loadConvex(["tamSettings.ts"])["tamSettings.ts"]!;
  const orgId = "organizations:acme";
  const db = memoryDb({
    organizations: [{ _id: orgId, defaultCurrency: "USD" }],
    users: [{ _id: "users:editor", orgId, role: "manager", clerkUserId: "editor", isActive: true }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "editor" }) } };
  const get = async () => structuredClone(await tam.get!.handler(ctx, {}));
  const set = (seatPriceUsd: number | null) => tam.setSeatPrice!.handler(ctx, { seatPriceUsd });
  const add = (name: string, startingPrice: number, createdAt: number, status = "active") => db.insert("recordRows", {
    orgId, object: "offering", lifecycle: { status }, createdAt, streamId: `canonEntities:${name}`, title: name,
    values: { name, active: false, pricingModel: "per_seat", startingPrice, billingPeriod: "month" },
  });
  await add("Old", 400, 1, "archived");
  // A workspace import writes rows out of order: the older offering is first, not the one written first.
  await add("Plus", 2000, 3);
  const first = await add("Atlas", 0, 2);
  const plus = { id: "canonEntities:Plus", name: "Plus", seatPriceUsd: 240 };
  const placeholder = { seatPriceUsd: 100, source: "placeholder", isDefault: true, firstOffering: null, canEdit: true, offeringPrices: {} };
  assert.deepEqual(await get(), { ...placeholder, offeringPrices: { [plus.id]: plus } });
  await db.patch(first, { lifecycle: { status: "archived" } });
  const priced = { seatPriceUsd: 240, source: "offering", isDefault: false, firstOffering: plus, canEdit: true, offeringPrices: { [plus.id]: plus } };
  assert.deepEqual(await get(), priced);
  await set(100);
  assert.deepEqual(await get(), { ...priced, source: "typed", seatPriceUsd: 100 });
  await set(null);
  assert.deepEqual(await get(), priced);
  const rule = await db.insert("rolePermissions", { orgId, role: "manager", rules: [{ object: "offering", read: false }] });
  assert.deepEqual(await get(), placeholder);
  await db.patch(rule, { rules: [{ object: "offering", fields: [{ apiName: "startingPrice", level: "hidden" }] }] });
  assert.deepEqual(await get(), placeholder);
  await db.patch(rule, { rules: [] });
  await db.patch(orgId, { defaultCurrency: "EUR" });
  assert.deepEqual(await get(), placeholder);
});
