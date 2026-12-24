import { test } from "node:test";
import assert from "node:assert/strict";
import { groupActivitySearchHits, groupSearchHits } from "../src/components/shell/record-search.ts";
import { moduleActivityOf } from "../modules/kernel/activities.ts";

test("the palette groups search hits by object, open opportunities, then companies, then people, keeping the server's order otherwise", () => {
  const groups = groupSearchHits([
    { object: "task", id: "s-t", title: "Call Acme", updatedAt: 5 },
    { object: "deal", id: "s-w", title: "Acme pilot", updatedAt: 6, detail: { stage: "closed_won" } },
    { object: "deal", id: "s-d", title: "Acme renewal", updatedAt: 4, detail: { amount: 1200000, currency: "USD", stage: "proposal" } },
    { object: "contact", id: "con_2", title: "Ada Acme", updatedAt: 3, detail: { email: null, company: "Acme" } },
    { object: "account", id: "acc_1", title: "Acme", updatedAt: 2, detail: { domain: "acme.com" } },
    { object: "contact", id: "con_1", title: "Bo Lane", updatedAt: 1, detail: { email: "bo@acme.com", company: "Acme" } },
  ]);
  assert.deepEqual(groups, [
    { object: "deal", label: "Opportunities", records: [
      { key: "deal:s-d", id: "s-d", title: "Acme renewal", detail: "$12,000.00 · Proposal", href: "/dashboard/records/deal/s-d" },
      { key: "deal:s-w", id: "s-w", title: "Acme pilot", detail: "Closed won", href: "/dashboard/records/deal/s-w" },
    ] },
    { object: "account", label: "Accounts", records: [{ key: "account:acc_1", id: "acc_1", title: "Acme", detail: "acme.com", href: "/dashboard/accounts/acc_1" }] },
    {
      object: "contact", label: "People", records: [
        { key: "contact:con_2", id: "con_2", title: "Ada Acme", detail: "Acme", href: "/dashboard/records/contact/con_2" },
        { key: "contact:con_1", id: "con_1", title: "Bo Lane", detail: "bo@acme.com", href: "/dashboard/records/contact/con_1" },
      ],
    },
    { object: "task", label: "Tasks", records: [{ key: "task:s-t", id: "s-t", title: "Call Acme", detail: null, href: "/dashboard/records/task/s-t" }] },
  ]);
});

test("deal search shows the workspace stage label and never exposes a pending HubSpot stage ID", () => {
  const hits = [{ object: "deal", title: "Renewal", id: "s-r", updatedAt: 1, detail: { stage: "7001001" } }];
  assert.equal(groupSearchHits(hits)[0].records[0].detail, null);
  for (const label of ["7001001", "Unnamed stage ·1001"]) {
    assert.equal(groupSearchHits(hits, {}, [{ value: "7001001", label }])[0].records[0].detail, null);
  }
  const stages = [{ value: "7001001", label: "Renewal due" }];
  assert.equal(groupSearchHits(hits, {}, stages)[0].records[0].detail, "Renewal due");
});

test("deal search only prices amounts with a visible currency, including zero", () => {
  const deal = { object: "deal", title: "Renewal", updatedAt: 1 };
  const [group] = groupSearchHits([
    { ...deal, id: "hidden", detail: { amount: 12500, stage: "proposal" } },
    { ...deal, id: "zero", detail: { amount: 0, currency: "EUR" } },
    { ...deal, id: "invalid", detail: { amount: 12500, currency: "US dollars" } },
    { ...deal, id: "precise", detail: { amount: 9000000000000001, currency: "JPY" } },
  ]);
  assert.deepEqual(group.records.map((r) => r.detail), ["Proposal", "€0.00", null, "¥90,000,000,000,000.01"]);
});

test("the palette keeps declared module activity links and identities in one Activities group", () => {
  const declaration = { kind: "visit", subject: "title", targets: {}, path: "visits/:key" };
  const doc = { key: "a/b?c", version: 1, owner: null, parentKey: null, data: { title: "Atlas visit" }, createdAt: 1, updatedAt: 2 };
  const hits = ["@test/first", "@test/second"].map((moduleId) => {
    const { activity } = moduleActivityOf(moduleId, "events", "visits", declaration, doc);
    return { id: activity.id, title: activity.subject, activityKind: activity.activityKind, moduleTitle: "Events", source: activity.source };
  });
  assert.deepEqual(groupActivitySearchHits(hits), [{ object: "module-activity", label: "Activities", records: [
    { key: "module:%40test%2Ffirst/visits/a%2Fb%3Fc", id: "module:%40test%2Ffirst/visits/a%2Fb%3Fc", title: "Atlas visit", detail: "Events · visit", href: "/dashboard/m/events/visits/a%2Fb%3Fc" },
    { key: "module:%40test%2Fsecond/visits/a%2Fb%3Fc", id: "module:%40test%2Fsecond/visits/a%2Fb%3Fc", title: "Atlas visit", detail: "Events · visit", href: "/dashboard/m/events/visits/a%2Fb%3Fc" },
  ] }]);
  assert.deepEqual(groupActivitySearchHits([]), []);
});
