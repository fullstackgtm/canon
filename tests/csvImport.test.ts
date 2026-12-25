import assert from "node:assert/strict";
import test from "node:test";
import { autoMap, classify, classifyDeals, cleanCell, columnsFor, companyCells, dayFirstColumn, importColumns, matchCompanies, normalizeDay, parseCsv, readRows, summarize, type ImportMatch } from "../convex/lib/objects/csvImport.ts";
import { knownHeaders, planNewFields, typeOf } from "../convex/lib/objects/csvNewFields.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "../convex/lib/objects/registry.ts";
import { resolvePipelines } from "../convex/lib/pipelines.ts";

const account = resolveObjectDef(STANDARD_OBJECTS.account);
const contact = resolveObjectDef(STANDARD_OBJECTS.contact);
const deal = resolveObjectDef(STANDARD_OBJECTS.deal);
const COMPANIES = [
  { id: "acc_acme", name: "Acme", domain: "acme.com" },
  { id: "acc_globex", name: "Globex", domain: "globex.com" },
  { id: "acc_hooli1", name: "Hooli", domain: "hooli.com" },
  { id: "acc_hooli2", name: "Hooli", domain: "hooli.xyz" },
];

test("headers map to registry fields by apiName, label or a common synonym; first and last name share the full name", () => {
  assert.deepEqual(
    autoMap("account", account, ["Company", "Website", "Employees", "Annual revenue", "Notes", "company name"]),
    ["name", "domain", "employees", "annualRevenue", null, null],
  );
  assert.deepEqual(autoMap("contact", contact, ["First Name", "Last Name", "Email Address", "Job Title", "Company"]), ["fullName", "fullName", "email", "title", "company"]);
});

test("a dry run sorts rows into create, update by domain, skip and error, with row numbers and reasons", () => {
  const csv = [
    "Company,Website,Employees,Status,Annual revenue",
    "Acme,https://www.acme.com/,\"1,200\",Working,\"$1,200.50\"",
    "Globex,globex.com,50,,",
    "Acme again,ACME.com,,,",
    ",,,,",
    "Initech,initech.com,lots,,",
    ",nameless.com,10,,",
    "Umbrella,umbrella.com,10,Sleeping,",
  ].join("\r\n");
  const records = parseCsv(csv);
  const mapping = autoMap("account", account, records[0]);
  const match: ImportMatch = { recordId: "acc_globex", stream: null, snapshot: { id: "acc_globex", domain: "globex.com", name: "Globex Corp", updatedAt: 1 } };
  const outcomes = classify("account", account, readRows("account", account, mapping, records), new Map([["globex.com", match]]))
    .map((o) => (o.kind === "error" ? { ...o, errors: o.errors.map((e) => ({ field: e.field })) } : o));
  assert.deepEqual(outcomes, [
    { kind: "create", row: 2, key: "acme.com", values: { name: "Acme", domain: "acme.com", employees: 1200, status: "working", annualRevenue: 120050 }, company: null },
    { kind: "update", row: 3, key: "globex.com", values: { name: "Globex", domain: "globex.com", employees: 50 }, match, company: null },
    { kind: "skip", row: 4, reason: "Same domain as row 2" },
    { kind: "skip", row: 5, reason: "Empty row" },
    { kind: "error", row: 6, errors: [{ field: "employees" }] },
    { kind: "error", row: 7, errors: [{ field: "name" }] },
    { kind: "error", row: 8, errors: [{ field: "status" }] },
  ]);
});

test("a company file's checkbox cells read Yes and No as Canon's export writes them", () => {
  const withPartner = resolveObjectDef(STANDARD_OBJECTS.account, { registryVersion: 1, customFields: [{ fieldId: "custom.partner" as never, apiName: "custom.partner", label: "Partner", type: "checkbox" }] });
  const records = parseCsv("Company,Website,Partner\nAcme,acme.com,Yes\nGlobex,globex.com,No\n");
  const rows = readRows("account", withPartner, autoMap("account", withPartner, records[0]), records);
  assert.deepEqual(rows.map((r) => (r.kind === "read" ? r.values["custom.partner"] : r.kind)), [true, false]);
});

test("a Company cell links by domain first, then by exact name; several names are ambiguous; none is unmatched or created", () => {
  const cells = ["https://www.ACME.com/", "Globex", "Hooli", "Umbrella", "globex.io"];
  assert.deepEqual([...matchCompanies(cells, COMPANIES, false).values()], [
    { kind: "linked", companyId: "acc_acme" },
    { kind: "linked", companyId: "acc_globex" },
    { kind: "ambiguous", cell: "Hooli", count: 2 },
    { kind: "unmatched", cell: "Umbrella" },
    { kind: "unmatched", cell: "globex.io" },
  ]);

  const csv = parseCsv("Email,Name,Company\njane@acme.com,Jane,acme.com\n,Bob,Globex\nkim@x.com,Kim,Hooli\nlee@x.com,Lee,Umbrella\n");
  const rows = readRows("contact", contact, autoMap("contact", contact, csv[0]), csv);
  const outcomes = classify("contact", contact, rows, new Map(), matchCompanies(companyCells(rows), COMPANIES, true));
  assert.deepEqual(outcomes.map((o) => [o.row, o.kind, o.kind === "create" ? o.links?.[0].targets[0] : o.kind === "error" ? o.errors[0].field : null]), [
    [2, "create", { kind: "linked", companyId: "acc_acme" }],
    [3, "create", { kind: "linked", companyId: "acc_globex" }],
    [4, "error", "company"],
    [5, "create", { kind: "created", cell: "Umbrella" }],
  ]);
  assert.deepEqual(summarize(outcomes).companies, { linked: 2, created: 1, unmatched: 0, ambiguous: 1 });
});

test("only a singular Company selects a primary, even when the mixed cells match the same company", () => {
  const csv = parseCsv("Email,Company,Companies\na@x.test,acme.com, ; \nb@x.test,acme.com,Acme;ACME.COM\nc@x.test,,acme.com");
  for (const field of ["email", "company", "companies"]) {
    assert.throws(() => readRows("contact", contact, ["email", field, field], csv), /column/);
  }
  const rows = readRows("contact", contact, ["email", "company", "companies"], csv);
  const matches = matchCompanies(companyCells(rows), COMPANIES, false);
  const outcomes = classify("contact", contact, rows, new Map(), matches);
  const targets = [{ kind: "linked", companyId: "acc_acme" }];
  assert.deepEqual(outcomes.map(o => o.kind === "create" && o.links), [
    [{ field: "company", op: "promote", targets }],
    [{ field: "company", op: "add", targets }, { field: "companies", op: "add", targets }],
    [{ field: "companies", op: "add", targets }],
  ]);
});

test("a deals dry run: stage by label in its pipeline, money in cents, duplicates by name and company, matches, and row errors, never a duplicate of a CRM deal", () => {
  const stage = deal.byApiName.get("stage")!;
  const pipelines = resolvePipelines("options" in stage ? stage.options : [], [
    { id: "p1", name: "Sales", stages: [{ value: "prospecting", probability: 10, forecastCategory: "pipeline" }, { value: "proposal", probability: 50, forecastCategory: "pipeline" }], createdAt: 1 },
    { id: "p2", name: "Renewals", stages: [{ value: "negotiation", probability: 70, forecastCategory: "commit" }], createdAt: 2 },
  ]);
  const csv = parseCsv([
    "Deal name,Company,Amount,Close date,Stage,Pipeline",
    'Acme expansion,acme.com,"$12,500.50",2026-12-01,Proposal,Sales',
    "Acme expansion,Acme,1000,2026-12-01,Prospecting,sales",
    "Acme expansion,Globex,,2026-12-15,prospecting,",
    "Initech renewal,acme.com,,2026-11-01,Negotiation,Sales",
    "Hooli deal,Hooli,,2026-11-01,Proposal,",
    "Pied Piper,acme.com,,,Proposal,",
    "Umbrella,Umbrella,,2026-11-01,Proposal,Enterprise",
    "Globex renewal,Globex,,2026-11-01,Proposal,",
  ].join("\n"));
  const mapping = autoMap("deal", deal, csv[0]);
  assert.deepEqual(mapping, ["name", "company", "amount", "closeDate", "stage", "pipeline"]);
  const rows = readRows("deal", deal, mapping, csv, pipelines);
  const existing = new Map([["Acme expansion", [{ dealId: "d1", companyId: "acc_globex", crmAccount: false }, { dealId: "d2", companyId: null, crmAccount: false }]],
    ["Globex renewal", [{ dealId: "d3", companyId: null, crmAccount: true }]]]);
  const outcomes = classifyDeals(rows, existing, matchCompanies(["acme.com", "Acme", "Globex", "Hooli", "Umbrella"], COMPANIES, false), pipelines, true);
  assert.deepEqual(outcomes.map((o) => (o.kind === "error" ? { kind: o.kind, row: o.row, fields: o.errors.map((e) => e.field) } : o.kind === "skip" ? { kind: o.kind, row: o.row } : o)), [
    { kind: "create", row: 2, key: "Acme expansion", values: { name: "Acme expansion", amount: 1250050, closeDate: "2026-12-01", stage: "proposal" }, company: { kind: "linked", companyId: "acc_acme" } },
    { kind: "skip", row: 3 },
    { kind: "update", row: 4, key: "Acme expansion", values: { name: "Acme expansion", closeDate: "2026-12-15", stage: "prospecting" }, match: { dealId: "d1", companyId: "acc_globex", crmAccount: false }, company: { kind: "linked", companyId: "acc_globex" } },
    { kind: "error", row: 5, fields: ["stage"] },
    { kind: "error", row: 6, fields: ["company"] },
    { kind: "error", row: 7, fields: ["deal"] },
    { kind: "error", row: 8, fields: ["pipeline"] },
    { kind: "error", row: 9, fields: ["name"] },
  ]);
  // A figure written short reads as its number: 7.5k dollars is 750,000 cents.
  assert.deepEqual(["7.5k", "$1.2M", "48,000"].map((c) => cleanCell("deal", deal.byApiName.get("amount")!, c)), ["750000", "120000000", "4800000"]);
});

test("a deal's Owner column names a member by email or name, as the export writes it: a known one owns the deal, an unknown one is listed and the row still imports", () => {
  const stage = deal.byApiName.get("stage")!;
  const pipelines = resolvePipelines("options" in stage ? stage.options : [], [{ id: "p1", name: "Sales", stages: [{ value: "proposal", probability: 50, forecastCategory: "pipeline" }], createdAt: 1 }]);
  const csv = parseCsv(["Deal name,Close date,Stage,Deal owner", "A,2026-12-01,Proposal,Rep@Co.com", "B,2026-12-01,Proposal,nobody@co.com", "C,2026-12-01,Proposal,Rita Rep"].join("\n"));
  const mapping = autoMap("deal", deal, csv[0]);
  assert.equal(mapping[3], "owner");
  const owners = new Map([["Rep@Co.com", "user_rep"], ["Rita Rep", "user_rita"]]);
  const outcomes = classifyDeals(readRows("deal", deal, mapping, csv, pipelines), new Map(), new Map(), pipelines, false, deal, { owners });
  assert.deepEqual(outcomes.map((o) => [o.kind, "ownerId" in o ? o.ownerId : null]), [["create", "user_rep"], ["create", null], ["create", "user_rita"]]);
  assert.deepEqual(summarize(outcomes).owners, { matched: 2, unknown: ["nobody@co.com"] });
});

test("a deal file's revenue type, contract length and products are typed for the row; an unknown owner's rows can be skipped", () => {
  const stage = deal.byApiName.get("stage")!;
  const pipelines = resolvePipelines("options" in stage ? stage.options : [], [{ id: "p1", name: "Sales", stages: [{ value: "proposal", probability: 50, forecastCategory: "pipeline" }], createdAt: 1 }]);
  const csv = parseCsv(["Deal name,Close date,Stage,Owner,Revenue type,Contract length,Products", "A,2026-12-01,Proposal,rep@co.com,One time,12 months,Core; Seats", "B,2026-12-01,Proposal,nobody@co.com,recurring,24,", "C,2026-12-01,Proposal,rep@co.com,weekly,,"].join("\n"));
  const mapping = autoMap("deal", deal, csv[0]);
  assert.deepEqual(mapping.slice(4), ["revenueType", "contractLength", "products"]);
  const outcomes = classifyDeals(readRows("deal", deal, mapping, csv, pipelines), new Map(), new Map(), pipelines, false, deal, { owners: new Map([["rep@co.com", "user_rep"]]) }, { skipUnknownOwners: true });
  assert.deepEqual(outcomes.map((o) => [o.kind, "columns" in o ? o.columns : null]), [
    ["create", { revenueType: "one_time", contractLengthMonths: 12, products: ["Core", "Seats"] }], ["skip", null], ["error", null],
  ]);
});

test("a stage no pipeline has fails its rows and is counted once; a stage map imports them as a stage the pipeline has", () => {
  const stage = deal.byApiName.get("stage")!;
  const pipelines = resolvePipelines("options" in stage ? stage.options : [], [{ id: "p1", name: "Sales", stages: [{ value: "proposal", probability: 50, forecastCategory: "pipeline" }], createdAt: 1 }]);
  const csv = parseCsv(["Deal name,Close date,Stage", "A,2026-12-01,Discovery", "B,2026-12-01,discovery", "C,2026-12-01,Proposal", "D,2026-12-01,Demo"].join("\n"));
  const mapping = autoMap("deal", deal, csv[0]);
  const before = summarize(classifyDeals(readRows("deal", deal, mapping, csv, pipelines), new Map(), new Map(), pipelines, false, deal));
  assert.equal(before.counts.error, 3);
  // Cells differing only in case are one stage, with all of its rows.
  assert.deepEqual(before.unknownValues, [{ field: "stage", value: "Discovery", rows: 2 }, { field: "stage", value: "Demo", rows: 1 }]);
  const after = summarize(classifyDeals(readRows("deal", deal, mapping, csv, pipelines, [{ field: "stage", from: "discovery", to: "Proposal" }]), new Map(), new Map(), pipelines, false, deal));
  assert.deepEqual(after.counts, { create: 3, update: 0, skip: 0, error: 1 });
  assert.deepEqual(after.unknownValues, [{ field: "stage", value: "Demo", rows: 1 }]);
});

test("date cells read in the shapes spreadsheets save them", () => {
  const cases: [string, string | null][] = [
    ["2027-01-11", "2027-01-11"], ["2027/1/11", "2027-01-11"], ["2027-01-11T00:00:00Z", "2027-01-11"],
    ["1/11/27", "2027-01-11"], ["01/11/2027", "2027-01-11"], ["1/11/2027 0:00", "2027-01-11"], ["10/24/26", "2026-10-24"],
    ["11-Jan-2027", "2027-01-11"], ["11 Jan 27", "2027-01-11"], ["Jan 11, 2027", "2027-01-11"], ["January 11th 2027", "2027-01-11"], ["Sept 3 2026", "2026-09-03"],
    ["46398", "2027-01-11"], ["12/31/99", "1999-12-31"],
    // Not dates, or not real days: left for the registry to refuse.
    ["2/30/2027", null], ["13/13/2027", null], ["next week", null], ["123", null], ["Foo 3 2026", null],
  ];
  for (const [cell, want] of cases) assert.equal(normalizeDay(cell), want, cell);
  // A first part over 12 can only be a day.
  assert.equal(normalizeDay("24/10/2026"), "2026-10-24");
  assert.equal(normalizeDay("03/04/2026", true), "2026-04-03");
});

test("a column is day first only when some first part is over 12 and no second part is", () => {
  assert.equal(dayFirstColumn(["03/04/2026", "25/04/2026"]), true);
  assert.equal(dayFirstColumn(["03/04/2026", "04/25/2026"]), false);
  assert.equal(dayFirstColumn(["2026-04-03", "Jan 4 2026"]), false);
});

test("a deal's close date imports from an Excel-saved file, and a day-first column reads as one", () => {
  const stage = deal.byApiName.get("stage")!;
  const pipelines = resolvePipelines("options" in stage ? stage.options : [], [{ id: "p1", name: "Sales", stages: [{ value: "proposal", probability: 50, forecastCategory: "pipeline" }], createdAt: 1 }]);
  const us = parseCsv(["Deal name,Close date,Stage", "A,1/11/27,Proposal", "B,46398,Proposal"].join("\n"));
  const rows = readRows("deal", deal, autoMap("deal", deal, us[0]), us, pipelines);
  assert.deepEqual(rows.map((r) => (r.kind === "read" ? r.values.closeDate : r.kind)), ["2027-01-11", "2027-01-11"]);
  // 03/04 reads as 3 April here, because 25/04 in the same column can only be day first.
  const eu = parseCsv(["Deal name,Close date,Stage", "A,03/04/2026,Proposal", "B,25/04/2026,Proposal"].join("\n"));
  const euRows = readRows("deal", deal, autoMap("deal", deal, eu[0]), eu, pipelines);
  assert.deepEqual(euRows.map((r) => (r.kind === "read" ? r.values.closeDate : r.kind)), ["2026-04-03", "2026-04-25"]);
  assert.equal(cleanCell("deal", deal.byApiName.get("closeDate")!, "not a date"), "not a date");
});

test("a CSV fills a person's email but never their email status, which a lookup sets", () => {
  const columns = importColumns("contact", resolveObjectDef(STANDARD_OBJECTS.contact)).map((c) => c.apiName);
  assert.ok(columns.includes("email") && !columns.includes("emailStatus"), columns.join(", "));
});

test("a sheet with a row per contact and no website is one company, one person each and one deal with what any of its rows says", () => {
  const records = parseCsv([
    "Company,First Name,Last Name,Email,Phone,Status,Est. Value,Close date",
    "Initech,Ana,Duarte,,555-0101,Working,,",
    "Initech,Bo,Lin,bo@initech.test,,,,",
    'Initech,Ana,Duarte,,555-0101,Working,"$60,000",2026-12-15',
  ].join("\n"));
  const read = (object: "account" | "contact" | "deal", def: typeof account) => readRows(object, def, autoMap(object, def, records[0]), records);
  const kinds = (rows: { kind: string }[]) => rows.map((o) => o.kind);
  assert.deepEqual(columnsFor("account", account, records[0]), [0, 5]);
  assert.deepEqual(kinds(classify("account", account, read("account", account), new Map())), ["create", "skip", "skip"]);
  // A bare Name is the person's beside their phone or email, and the deal's in a plain list of deals.
  const bare = ["Company", "Name", "Phone", "Status", "Value"];
  assert.deepEqual([columnsFor("account", account, bare), columnsFor("contact", contact, bare)], [[0, 3], [0, 1, 2]]);
  assert.deepEqual(autoMap("deal", deal, bare), ["company", "contactName", null, "stage", "amount"]);
  assert.deepEqual(autoMap("deal", deal, ["Name", "Company", "Amount"]), ["name", "company", "amount"]);
  const linked = matchCompanies(["Initech"], [{ id: "acc_initech", name: "Initech", domain: "" }], false);
  assert.deepEqual(kinds(classify("contact", contact, read("contact", contact), new Map(), linked)), ["create", "create", "skip"]);

  const deals = readRows("deal", deal, autoMap("deal", deal, records[0]).map((f) => (f === "stage" ? null : f)), records);
  const people = { people: new Map([["bo@initech.test", "con_bo"]]), named: new Map([["ana duarte\u0000acc_initech", "con_ana"]]), owners: new Map() };
  const stage = deal.byApiName.get("stage")!;
  const pipelines = resolvePipelines("options" in stage ? stage.options : [], []);
  // With no default close date, the first row cannot make the deal itself and joins the last one's.
  const undated = readRows("deal", deal, autoMap("deal", deal, records[0]), records.map((r) => r.map((c) => (c === "Working" ? "Proposal" : c))), pipelines);
  assert.deepEqual(kinds(classifyDeals(undated, new Map(), linked, pipelines, true, deal, people)), ["skip", "skip", "create"]);
  const outcomes = classifyDeals(deals, new Map(), linked, pipelines, true, deal, people, { defaults: { closeDate: "2027-01-31", stage: "proposal" } });
  assert.deepEqual(outcomes.map((o) => (o.kind === "create" ? [o.values.amount, o.values.closeDate, o.members?.map((m) => m.contactId)] : o.kind)),
    ["skip", "skip", [6_000_000, "2026-12-15", ["con_ana", "con_bo"]]]);
});

test("a column Canon has no field for is proposed as the type every value reads as, and a code stays text", () => {
  const typed = (header: string, ...cells: string[]) => typeOf(header, new Map(cells.map((c) => [c, 1]))).type;
  assert.equal(typed("Zip", "02139", "94105"), "text");
  assert.equal(typed("Account ID", "10442", "10443"), "text");
  assert.equal(typed("Number of locations", "4", "46315"), "number");
  assert.equal(typed("Renewal date", "46315", "2027-03-01"), "date");
  assert.equal(typed("Visits", "46315", "46316"), "number");
  assert.equal(typed("Renewal date", "2027-03-01", "TBD"), "text");
  assert.equal(typed("Plan fee", "$450", "2,100"), "currency");
  assert.equal(typed("Reference", "Yes", "no"), "checkbox");
  assert.deepEqual(typeOf("Source", new Map([["Webinar", 3], ["webinar", 1], ["Referral", 2]])).type, "picklist");
  assert.equal(typed("City", "Boston", "Lyon", "Quito"), "text");
  assert.equal(typed("Blank"), null);
});

test("columns that share a header each find their own field, and a new field takes no other file's", () => {
  const field = (id: string, label: string) => ({ fieldId: id as never, apiName: id, label, type: "text" as const });
  // The second column's field was made first: only later rows filled the first.
  const ext = { registryVersion: 2, customFields: [field("custom.b", "Billing"), field("custom.a", "Supplier")], csvHeaders: [{ header: "sourceid#2", fieldId: "custom.b" }, { header: "sourceid", fieldId: "custom.a" }] };
  const file = [["Name", "Source ID", "Source-ID"], ["Acme", "1", "2"]];
  assert.deepEqual(autoMap("account", resolveObjectDef(STANDARD_OBJECTS.account, ext), file[0], knownHeaders(ext)), ["name", "custom.a", "custom.b"]);
  assert.throws(() => planNewFields("account", ext, [{ column: 1, label: "Supplier", type: "text" }], [["Name", "Vendor"], ["Acme", "1"]], ["name", null], new Set()), /already a field named Supplier/);
});

test("a lone currency sign clears nothing, and a list made from a column takes the column's own cells", () => {
  const ext = { registryVersion: 1, customFields: [{ fieldId: "custom.arr" as never, apiName: "custom.arr", label: "ARR", type: "currency" as const }] };
  const rows = [["Name", "Revenue", "ARR", "Plan"], ["Acme", "$", "$", "Big  Co"], ["Globex", "5", "7", "'+Growth"]];
  const made = planNewFields("account", ext, [{ column: 3, label: "Plan", type: "picklist" }], rows, ["name", "annualRevenue", "custom.arr", null], new Set());
  const [first, second] = readRows("account", made.def, made.mapping, rows);
  assert.deepEqual(first.kind === "read" && Object.keys(first.values), ["name", "custom.plan"]);
  assert.equal(second.kind, "read");
});

test("headers with no Latin letters are told apart", () => {
  const def = resolveObjectDef(STANDARD_OBJECTS.account, { registryVersion: 1, customFields: [{ fieldId: "custom.f_field" as never, apiName: "custom.f_field", label: "\u0413\u043e\u0440\u043e\u0434", type: "text" }] });
  assert.deepEqual(autoMap("account", def, ["Name", "\u0422\u0430\u0440\u0438\u0444", "\u0433\u043e\u0440\u043e\u0434", ""]), ["name", null, "custom.f_field", null]);
});
