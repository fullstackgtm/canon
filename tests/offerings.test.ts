import assert from "node:assert/strict";
import test from "node:test";
import { competitorFinding, offeringFromResearch, verifiedPricing, websiteRefreshPatch } from "../convex/lib/offerings.ts";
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
