import assert from "node:assert/strict";
import test from "node:test";
import { accountQueries, DOMAINS_PER_SEARCH, marketIsNarrow, marketQueries, nameStartsWithAny, parseAccountList } from "../convex/lib/addRecords.ts";
import { companiesText, peopleCsv, readEntry } from "../convex/lib/addEntry.ts";
import { splitFilters } from "../convex/lib/leadsforge.ts";
import { filterGroups } from "../convex/lib/objects/listSpec.ts";

test("parseAccountList: domains, URLs and names, deduplicated, junk reported", () => {
  const { accounts, invalid } = parseAccountList("acme.com\nhttps://www.Globex.com/about, Globex Corp\nacme.com, Acme Inc\nnot a domain\n\n");
  assert.deepEqual(accounts, [{ domain: "acme.com", name: "Acme Inc" }, { domain: "globex.com", name: "Globex Corp" }]);
  assert.deepEqual(invalid, ["not a domain"]);
});

test("parseAccountList: a CSV header picks the domain and name columns", () => {
  const { accounts } = parseAccountList('Account Name,Website,Owner\n"Initech, LLC",initech.com,Bill\nUmbrella,umbrella.io,Ann');
  assert.deepEqual(accounts, [{ domain: "initech.com", name: "Initech, LLC" }, { domain: "umbrella.io", name: "Umbrella" }]);
});

test("a pasted list reaches the fill and the importer with the values it was given", () => {
  const accounts = [{ domain: "acme.com", name: 'Smith; Sons, "Ltd"' }, { domain: "globex.com" }];
  assert.deepEqual(parseAccountList(companiesText(accounts)).accounts, accounts);

  const entry = readEntry("Jane Doe, VP Sales, Acme, jane@acme.com\nbob.lee@globex.com", "contact");
  assert.ok(entry.kind === "people");
  // An import writes every cell it has, so a name read from an email address must not reach a record that has its own.
  assert.deepEqual(peopleCsv(entry.people, () => false).split("\n").slice(1), ["Jane Doe,jane@acme.com,VP Sales,,acme.com", ",bob.lee@globex.com,,,globex.com"]);
  assert.match(peopleCsv(entry.people, () => true), /^Bob Lee,bob\.lee@globex\.com/m);
});

test("a pasted entry keeps every record it names, and a table goes to the importer whole", () => {
  const people = (text: string) => { const e = readEntry(text, "contact"); return e.kind === "people" ? e.people.map((p) => [p.fullName, p.email]) : e.kind; };
  assert.deepEqual(people("Jane Doe <jane@acme.com>, Bob Lee <bob@globex.com>"), [["Jane Doe", "jane@acme.com"], ["Bob Lee", "bob@globex.com"]]);
  assert.deepEqual(people("jane@acme.com, bob@globex.com"), [["Jane", "jane@acme.com"], ["Bob", "bob@globex.com"]]);
  assert.deepEqual(people("jane@acme.com\nJane Doe, VP Sales, jane@acme.com"), [["Jane Doe", "jane@acme.com"]]);
  assert.deepEqual(people("jane@acme.com, Bob Lee <bob@globex.com>"), [["Jane", "jane@acme.com"], ["Bob Lee", "bob@globex.com"]]);
  assert.deepEqual(people("Bob Lee <bob@globex.com>, VP Sales, Globex"), [["Bob Lee", "bob@globex.com"]]);
  // A column with no name still is one, so what's under it is never read as people's names.
  assert.deepEqual(readEntry("Email\t\njane@acme.com\tVP Sales", "contact"), { kind: "csv", rows: 1 });
  assert.deepEqual(readEntry("Account.Name,Domain,custom.tier\nAcme,acme.com,1", "account"), { kind: "csv", rows: 1 });
  assert.equal(readEntry("LinkedIn, linkedin.com\nAcme, acme.com", "account").kind, "companies");
  // A cell may hold a line break, and a header may be any name the importer knows.
  assert.deepEqual(readEntry('Organization,Headcount\n"Acme\nHoldings",50', "account"), { kind: "csv", rows: 1 });
});

test("the employer a line names is not overruled by an email somewhere else", () => {
  const company = (text: string) => { const e = readEntry(text, "contact"); return e.kind === "people" && e.people[0].company; };
  assert.equal(company("Jane Doe, VP Sales, Acme Holdings, jane@staffing.example"), "Acme Holdings");
  assert.equal(company("Jane Doe, VP Sales, Acme, Inc., jane@acme.com"), "acme.com");
  assert.equal(company("Jane Doe, VP Sales, Acme, jane@acme.staffing.example"), "Acme");
  assert.equal(company("Jane Doe, VP Sales, Acme, jane@mail.acme.co.uk"), "mail.acme.co.uk");
  assert.equal(company("Jane Doe, VP Sales, Acme, jane@acme.uk.com"), "acme.uk.com");
  assert.equal(company("Jane Doe, VP Sales, jane@acme.com"), "acme.com");
  // A personal mailbox names no employer, and GMX is still a company to whoever gives its website.
  assert.deepEqual([company("Uwe Kern, uwe@web.de"), company("Uwe Kern, CEO, Kern GmbH, uwe@web.de"), company("Uwe Kern, uwe@gmx.de, gmx.de")], [undefined, "Kern GmbH", "gmx.de"]);
  assert.deepEqual(readEntry("Jane Doe, VP Sales, Acme Holdings, jane@staffing.example", "account"), { kind: "companies", accounts: [], names: ["Acme Holdings"], unread: [] });
});

test("a lookup by several names finds the companies any of them names", () => {
  const { required, alternatives } = filterGroups(nameStartsWithAny(["Acme", "Globex"]));
  assert.deepEqual([required.length, alternatives.map((terms) => terms.map((term) => term.length))], [0, [[1, 1]]]);
});

test("accountQueries: one search pair per chunk of domains, persona filters only", () => {
  const domains = Array.from({ length: DOMAINS_PER_SEARCH + 1 }, (_, i) => `co${i}.com`);
  const qs = accountQueries(domains, { levels: ["vp"], departments: ["Sales"], titles: [] });
  assert.equal(qs.length, 2);
  assert.equal(qs[1].leadsforge.companyDomains?.include.length, 1);
  assert.deepEqual(qs[0].leadsforge.leadSeniorities, { include: ["vp"] });
  assert.equal(qs[0].leadsforge.companyIndustries, undefined);
  assert.deepEqual(qs[1].quickenrich.company_url, { include: ["co100.com"], exclude: [] });
});

test("a saturated search for named companies halves its domain list first", () => {
  const split = splitFilters({ companyDomains: { include: ["a.com", "b.com", "c.com"] }, leadSeniorities: { include: ["vp", "director"] } });
  assert.deepEqual(split?.map((f) => f.companyDomains?.include), [["a.com", "b.com"], ["c.com"]]);
});

test("a market search needs a firmographic filter and maps to both sources", () => {
  assert.equal(marketIsNarrow({ industries: [], countries: [], employeeBands: [] }), false);
  const q = marketQueries({ industries: ["computer games"], countries: ["ie"], employeeBands: ["11-50"] }, { levels: [], departments: [], titles: [] });
  assert.deepEqual(q.leadsforge.companyIndustries, { include: ["computer games"] });
  assert.deepEqual(q.leadsforge.companyLocations, { include: ["Ireland"] });
  assert.deepEqual(q.quickenrich.country_code, { include: ["IE"], exclude: [] });
});

test("buyer location narrows people by where they are, apart from where the company is", () => {
  const persona = { levels: [], departments: [], titles: [], countries: ["us"] };
  const q = marketQueries({ industries: ["software development"], countries: ["us"], employeeBands: [] }, persona);
  // QuickEnrich's country_code is the company's HQ; locality is the person's.
  assert.deepEqual(q.quickenrich.country_code, { include: ["US"], exclude: [] });
  assert.deepEqual(q.quickenrich.locality, { include: ["United States"], exclude: [] });
  assert.deepEqual(q.leadsforge.leadLocations, { include: ["United States"] });
  // Named companies keep it too, and survive Leadsforge's splitting.
  const [named] = accountQueries(["a.com", "b.com"], persona);
  assert.deepEqual(named.quickenrich.locality, { include: ["United States"], exclude: [] });
  assert.ok(splitFilters(named.leadsforge)!.every((f) => f.leadLocations?.include[0] === "United States"));
  assert.equal(marketQueries({ countries: ["us"] }, { levels: [], departments: [], titles: [] }).quickenrich.locality, undefined);
});
