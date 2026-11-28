import assert from "node:assert/strict";
import test from "node:test";
import { exportFileName, listCsv } from "../src/lib/list-csv.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";

test("a deal list exports picklist labels, money in units with its currency, lookups by title and id, owners by name, ISO dates, quoted and formula-safe cells", () => {
  const deal = resolveObjectDef(STANDARD_OBJECTS.deal);
  const csv = listCsv({
    fields: deal.fields,
    titleLabel: "Deal name",
    columns: ["stage", "amount", "companyId", "crmOwnerId", "nextStep", "updatedAt"],
    rows: [
      { id: "d1", title: "Acme, renewal", createdAt: 0, updatedAt: Date.UTC(2026, 9, 9, 12), values: { stage: "closed_won", amount: 125050, currency: "EUR", companyId: "acc_1", crmOwnerId: "u1", nextStep: "=HYPERLINK(\"x\")" } },
      { id: "d2", title: "Line\nbreak", createdAt: 0, updatedAt: Date.UTC(2026, 0, 2), values: { stage: "prospecting", amount: null, companyId: null, crmOwnerId: null, nextStep: "-2+3+cmd|calc" } },
    ],
    users: new Map([["u1", "Ada Lovelace"]]),
    titles: { acc_1: "Acme Corp" },
  });
  assert.equal(csv, [
    "ID,Deal name,Stage,Amount,Amount currency,Account,Account ID,CRM owner,Next step,Last modified",
    "d1,\"Acme, renewal\",Closed won,1250.50,EUR,Acme Corp,acc_1,Ada Lovelace,\"'=HYPERLINK(\"\"x\"\")\",2026-10-09T12:00:00.000Z",
    "d2,\"Line\nbreak\",Prospecting,,,,,,'-2+3+cmd|calc,2026-01-02T00:00:00.000Z",
    "",
  ].join("\n"));
  assert.equal(exportFileName("Deals", new Date(Date.UTC(2026, 9, 9))), "deals-2026-10-09.csv");
});

test("People exports company values and multiple opportunities with their own currencies", () => {
  const fields = [
    ...resolveObjectDef(STANDARD_OBJECTS.account).fields.map((f) => ({ ...f, apiName: `company.${f.apiName}`, label: `Company › ${f.label}` })),
    ...resolveObjectDef(STANDARD_OBJECTS.deal).fields.map((f) => ({ ...f, apiName: `deal.${f.apiName}`, label: `Opportunity › ${f.label}` })),
  ];
  const row = { id: "p1", title: "Ada", createdAt: 0, updatedAt: 0, values: {} };
  assert.equal(listCsv({ fields, titleLabel: "Name", columns: ["company.employees", "deal.amount"], users: new Map(), titles: {}, currency: "USD",
    rows: [{ ...row, related: { company: [{ ...row, values: { employees: 500 } }], deal: [
      { ...row, values: { amount: 125050, currency: "EUR" } }, { ...row, values: { amount: 20000, currency: "GBP" } },
    ] } }, { ...row, id: "p2", related: {} }],
  }), "ID,Name,Company › Employees,Opportunity › Amount,Opportunity › Amount currency\np1,Ada,500,1250.50; 200.00,EUR; GBP\np2,Ada,,,\n");
});

test("related system timestamps export from row properties with qualified headers", () => {
  const row = { id: "p1", title: "Ada", createdAt: 0, updatedAt: 0, values: {} };
  assert.equal(listCsv({ fields: [], titleLabel: "Name", columns: ["company.updatedAt", "deal.createdAt", "deal.updatedAt"], users: new Map(), titles: {},
    rows: [{ ...row, related: {
      company: [{ ...row, updatedAt: Date.UTC(2026, 0, 1) }],
      deal: [{ ...row, createdAt: Date.UTC(2026, 1, 1), updatedAt: Date.UTC(2026, 2, 1) }, { ...row, createdAt: Date.UTC(2026, 3, 1), updatedAt: Date.UTC(2026, 4, 1) }],
    } }, { ...row, id: "p2", related: {} }],
  }), "ID,Name,Company › Last modified,Opportunity › Created,Opportunity › Last modified\np1,Ada,2026-01-01T00:00:00.000Z,2026-02-01T00:00:00.000Z; 2026-04-01T00:00:00.000Z,2026-03-01T00:00:00.000Z; 2026-05-01T00:00:00.000Z\np2,Ada,,,\n");
});

test("deal credit splits export their typed rows without losing member, percentage or kind", () => {
  const csv = listCsv({ fields: resolveObjectDef(STANDARD_OBJECTS.deal).fields, titleLabel: "Deal", columns: ["splitAllocations"],
    rows: [{ id: "d1", title: "Acme", createdAt: 0, updatedAt: 0, values: { splitAllocations: [{ userId: "u1", percentage: 100, kind: "revenue" }] } }],
    users: new Map(), titles: {},
  });
  assert.equal(csv, 'ID,Deal,Credit splits\nd1,Acme,"[{""userId"":""u1"",""percentage"":100,""kind"":""revenue""}]"\n');
});

test("money on an object with no currency field exports with the workspace's currency code", () => {
  const product = resolveObjectDef(STANDARD_OBJECTS.product);
  const csv = listCsv({
    fields: product.fields, titleLabel: "Product name", columns: ["unitPrice"], currency: "EUR",
    rows: [{ id: "p1", title: "Seat", createdAt: 0, updatedAt: 0, values: { unitPrice: 2400050 } }, { id: "p2", title: "Free", createdAt: 0, updatedAt: 0, values: {} }],
    users: new Map(), titles: {},
  });
  assert.equal(csv, "ID,Product name,Unit price,Unit price currency\np1,Seat,24000.50,EUR\np2,Free,,\n");
});

test("a deal list that shows its Currency column exports no workspace currency beside its amounts", () => {
  const csv = listCsv({
    fields: resolveObjectDef(STANDARD_OBJECTS.deal).fields, titleLabel: "Deal", columns: ["amount", "currency"], currency: "USD",
    rows: [{ id: "d1", title: "Acme", createdAt: 0, updatedAt: 0, values: { amount: 1000, currency: "EUR" } }], users: new Map(), titles: {},
  });
  assert.equal(csv, "ID,Deal,Amount,Currency\nd1,Acme,10.00,EUR\n");
});
