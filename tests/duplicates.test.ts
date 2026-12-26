import assert from "node:assert/strict";
import test from "node:test";
import { findDuplicates, pairKeys } from "../convex/lib/objects/duplicates.ts";
import { createMemoryRecordStore, recordClient } from "../convex/lib/recordClient.ts";

test("companies group by name without its legal suffix, LinkedIn URL and domain family, strongest first", () => {
  const groups = findDuplicates("account", [
    { id: "a1", name: "Northwind Traders Inc", domain: "northwind-traders.com" },
    { id: "a2", name: "Northwind Traders, LLC", domain: "northwindtraders.com" },
    { id: "a3", name: "Contoso", domain: "contoso.com" },
    { id: "a4", name: "Contoso UK", domain: "contoso.co.uk" },
    { id: "a5", name: "Globex", domain: "globex.com", linkedinUrl: "https://www.linkedin.com/company/globex" },
    { id: "a6", name: "Globex Holdings", domain: "globex.io", linkedinUrl: "linkedin.com/company/globex/" },
    { id: "a7", name: "Unrelated Co", domain: "unrelated.com" },
  ]);
  assert.deepEqual(groups.map((g) => [g.members.map((m) => m.id), g.matches.map((m) => m.reason), g.score]), [
    [["a5", "a6"], ["linkedin", "domain_family"], 95],
    [["a1", "a2"], ["name"], 50],
    [["a3", "a4"], ["domain_family"], 40],
  ]);
  assert.equal(groups[0].matches[0].value, "linkedin.com/company/globex");
});

test("a website's ending, a site many companies share and a parked domain's name never join companies", () => {
  const rows = [
    // Endings: uk.com and nhs.uk are where these are registered, not who they are.
    ["Alder Shop", "alder.uk.com"], ["Birch Foods", "birch.uk.com"], ["Cedar Trust", "cedar.nhs.uk"], ["Dogwood Trust", "dogwood.nhs.uk"], ["Larch Shop", "larch.co.nl"], ["Maple Foods", "maple.co.nl"],
    // One name a parking page gives them all, one of them on another company's name.
    ["RealNames", "amick.com"], ["RealNames", "swanson.com"], ["RealNames", "ecker.com"], ["RealNames", "kohler.net"],
    ["Kohler", "kohler.com"], ["Kohler", "us.kohler.com"],
    // Pages on Google's site, next to Google's own.
    ["Balance Clinic", "sites.google.com/balance"], ["Corner Bakery", "sites.google.com/corner"], ["Google", "google.com"], ["Google Cloud", "cloud.google.com"],
    ["GitHub", "github.com"], ["GitHub Enterprise", "github.com"], ["Oak Studio", "github.com/oak"],
    // Whoever is on a company's own site is the company's, whatever it is called there.
    ["American Automobile Association", "norcal.aaa.com"], ["CSAA Insurance", "csaa-insurance.aaa.com"], ["Unknown Company", "ace.aaa.com"], ["Unknown Company", "elm.com"],
    // A shop at one address twice, next to another company's shop on the same host.
    ["Fir Outdoors", "fir.myshopify.com"], ["Fir Store", "fir.myshopify.com"], ["Hazel Shop", "hazel.myshopify.com"],
    // Shared pages called something else say nothing about the name.
    ["Joe's Pizza", "facebook.com/joes"], ["Joe's Pizza", "instagram.com/joes"], ["Joe's Pizza", "linktr.ee/joes"],
  ].map(([name, domain], i) => ({ id: String(i).padStart(2, "0"), name, domain }));
  assert.deepEqual(findDuplicates("account", rows).map((g) => g.members.map((m) => m.domain)), [
    ["github.com", "github.com"],
    ["fir.myshopify.com", "fir.myshopify.com"],
    ["kohler.com", "us.kohler.com"],
    ["facebook.com/joes", "instagram.com/joes", "linktr.ee/joes"],
    ["google.com", "cloud.google.com"],
    ["norcal.aaa.com", "csaa-insurance.aaa.com", "ace.aaa.com"],
  ]);
});

test("a company that only shares a name with a family is its main website's possible duplicate, never one of the family", () => {
  const groups = findDuplicates("account", [["Acme", "acme.com"], ["Acme", "us.acme.com"], ["Acme", "ACME.com"], ["Acme", "elsewhere.org"], ["Acme Co", ""]].map(([name, domain], i) => ({ id: `a${i}`, name: name!, domain })));
  assert.deepEqual(groups.map((g) => [g.members.map((m) => m.id), g.matches.map((m) => m.reason)]), [
    [["a0", "a2", "a3", "a4"], ["domain", "name"]],
    [["a0", "a1", "a2"], ["name", "domain_family"]],
  ]);
});

test("a record that matches two websites of a family joins the one it matches best, and never brings them together", () => {
  const usa = "linkedin.com/company/acme-usa";
  const groups = findDuplicates("account", [
    { id: "a", name: "Acme", domain: "acme.com" }, { id: "b", name: "Acme USA", domain: "us.acme.com", linkedinUrl: usa }, { id: "c", name: "Acme", domain: null, linkedinUrl: usa },
  ]);
  assert.deepEqual(groups.map((g) => [g.members.map((m) => m.id), g.matches.map((m) => m.reason)]), [[["b", "c"], ["linkedin"]], [["a", "b"], ["domain_family"]]]);
});

test("people group by email, LinkedIn URL and the same name at the same company, not the same name elsewhere", () => {
  const groups = findDuplicates("contact", [
    { id: "p1", name: "Dana Whitfield", email: "Dana@contoso.com", accountId: "a1" },
    { id: "p2", name: "D. Whitfield", email: "dana@contoso.com", accountId: "a1" },
    { id: "p3", name: "Marcus Oyelaran", linkedinUrl: "https://www.linkedin.com/in/marcus/", accountId: "a2" },
    { id: "p4", name: "Marc Oyelaran", linkedinUrl: "linkedin.com/in/marcus", accountId: "a3" },
    { id: "p5", name: "Sam Lee", accountId: "a4" },
    { id: "p6", name: "sam lee", accountId: "a4" },
    { id: "p7", name: "Sam Lee", accountId: "a5" },
  ]);
  assert.deepEqual(groups.map((g) => [g.members.map((m) => m.id), g.matches.map((m) => m.reason)]), [
    [["p1", "p2"], ["email"]],
    [["p3", "p4"], ["linkedin"]],
    [["p5", "p6"], ["name_at_company"]],
  ]);
});

test("a group of more than nine keeps its size, and a pair is named the same whichever order it is seen in", () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ id: `c${String(i).padStart(2, "0")}`, name: "Acme", domain: `acme${i}.com` }));
  const [group] = findDuplicates("account", rows);
  assert.equal(group.members.length, 9);
  assert.equal(group.size, 12);
  assert.deepEqual(pairKeys(["b", "a", "c"]), ["a|b", "a|c", "b|c"]);
});

test("the in-memory record client lists the same groups with a total beyond the limit", async () => {
  const client = recordClient({ env: {}, store: createMemoryRecordStore() });
  await client.upsertAccounts("w", { records: [
    { domain: "a.com", name: "Acme" }, { domain: "b.com", name: "ACME Inc" }, { domain: "c.com", name: "Zed" }, { domain: "d.com", name: "Zed LLC" },
  ], source: "test", idempotencyKey: "k" });
  const { groups, total } = await client.listDuplicates("w", "account", 1);
  assert.equal(total, 2);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].matches.map((m) => m.value), ["acme"]);
});

test("only real LinkedIn pages identify a duplicate, regardless of locale, escaping or subpage", () => {
  const groups = (object: "account" | "contact", a: string, b: string) => findDuplicates(object, [
    { id: "a", name: "One", linkedinUrl: a }, { id: "b", name: "Two", linkedinUrl: b },
  ]);
  for (const junk of ["n/a", "linkedin.com", "linkedin.com/in/", "linkedin.com/in/%2F", "linkedin.com/company/example", "notlinkedin.com/in/test"]) {
    assert.deepEqual(groups("contact", junk, junk), []);
  }
  assert.equal(groups("contact", "https://fr.linkedin.com/in/%C3%89ve/details?x", "linkedin.com/in/éve/").length, 1);
  assert.equal(groups("account", "linkedin.com/school/ALPHA/about", "www.linkedin.com/school/alpha").length, 1);
});

test("legacy LinkedIn profiles with the same name and different paths are distinct", () => {
  assert.deepEqual(findDuplicates("contact", ["11/222/333", "11/222/334"].map((path) => ({
    id: path, name: "Sam Lee", linkedinUrl: "https://linkedin.com/pub/sam-lee/" + path,
  }))), []);
});
