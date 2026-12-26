import assert from "node:assert/strict";
import test from "node:test";
import { apartPairs, familyParent, settledFamily } from "../convex/lib/objects/companyFamily.ts";

const parent = (...companies: Array<[name: string, domain: string]>) => familyParent(companies.map(([name, domain]) => ({ id: domain, name, domain })));

test("the parent of related websites is the global site's company, one added for it, or nobody's guess", () => {
  assert.deepEqual(parent(["AAA MWG", "mwg.aaa.com"], ["American Automobile Association", "aaa.com"], ["CSAA", "csaa.aaa.com"]), { id: "aaa.com" });
  assert.deepEqual(parent(["Bosch Global", "br.bosch.com"], ["Bosch Global", "de.bosch.com"], ["Bosch US", "us.bosch.com"]), { add: { name: "Bosch Global", domain: "bosch.com" } });
  // More of them are on mcd.com, but only mcdonalds.com has a company of its own.
  assert.deepEqual(parent(["McDonald's", "ph.mcd.com"], ["McDonald's", "ch.mcd.com"], ["McDonald's Corporation", "mcdonalds.com"], ["McDonald's UK", "mcdonalds.co.uk"]), { id: "mcdonalds.com" });
  assert.deepEqual(parent(["Tls", "tls.edu.pe"], ["Talento", "talento.tls.edu.pe"]), { id: "tls.edu.pe" });
  assert.deepEqual(parent(["TB Germany", "eu.turtlebeach.com"], ["Turtle Beach Japan", "jp.turtlebeach.com"]), { add: { name: "Turtle Beach", domain: "turtlebeach.com" } });
  assert.deepEqual(parent(["American Automobile Association", "norcal.aaa.com"], ["AAA MWG", "mwg.aaa.com"], ["CSAA", "csaa.aaa.com"]), { add: { name: "AAA", domain: "aaa.com" } });
  assert.deepEqual(parent(["CT Bauer College", "bauer.uh.edu"], ["University of Houston", "central.uh.edu"]), { add: { name: "UH", domain: "uh.edu" } });
  assert.deepEqual(parent(["Google France", "google.fr"], ["Google Cloud", "cloud.google.com"], ["Google LLC", "google.com"]), { id: "google.com" });
  assert.equal(parent(["Publicis Spain", "publicis.es"], ["Publicis Romania", "publicis.ro"]), null);
});

test("a group is settled when parent links leave nobody to place", () => {
  const settled = (domains: string[], parentOf: Record<string, string>) => settledFamily(domains.map((d) => ({ id: d, name: "Acme", domain: d })), parentOf);
  // Held together by a company outside the group, at any level.
  assert.equal(settled(["acme.de", "acme.fr"], { "acme.de": "europe", "acme.fr": "europe" }), true);
  assert.equal(settled(["acme.de", "acme.com"], { "acme.de": "europe", europe: "acme.com" }), true);
  // One has another parent, which it keeps: grouping the rest is all there was to do.
  assert.equal(settled(["acme.com", "acme.de", "acme.fr"], { "acme.de": "other", "acme.fr": "acme.com" }), true);
  assert.equal(settled(["acme.com", "acme.de"], { "acme.de": "other" }), true);
  // A branch is still to be placed.
  assert.equal(settled(["acme.com", "acme.de", "acme.fr"], { "acme.de": "acme.com" }), false);
  assert.equal(settled(["acme.de", "acme.fr"], { "acme.de": "europe" }), false);
  assert.equal(settled(["acme.com", "acme.de"], { "acme.com": "acme.de", "acme.de": "acme.com" }), true, "a loop does not hang");
});

test("saying a family is not related leaves two records on one of its websites to be merged", () => {
  const on = (id: string, domain: string) => ({ id, name: "Acme", domain });
  assert.deepEqual(apartPairs([on("a", "acme.com"), on("b", "acme.com"), on("c", "us.acme.com")]), ["a|c", "b|c"]);
  assert.deepEqual(apartPairs([on("a", "acme.com"), on("b", "acme.com")]), ["a|b"]);
});
