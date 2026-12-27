import assert from "node:assert/strict";
import test from "node:test";
import { companyDomain, emailDomain, researchIsOff, resolveWorkspaceDomain, typedWebsite } from "../convex/lib/workspaceDomain.ts";

test("companyDomain keeps the host of a URL and refuses free mail and non-domains", () => {
  assert.equal(companyDomain("https://www.Acme.com/pricing"), "acme.com");
  assert.equal(companyDomain("acme.co.uk"), "acme.co.uk");
  assert.equal(companyDomain("gmail.com"), null);
  assert.equal(companyDomain("www.www.gmail.com"), null);
  assert.equal(companyDomain("www.www.acme.com"), "acme.com");
  assert.equal(companyDomain("localhost"), null);
  assert.equal(companyDomain("not a domain"), null);
  assert.equal(companyDomain(""), null);
});

test("emailDomain reads work mail only", () => {
  assert.equal(emailDomain("ryan@Acme.com"), "acme.com");
  assert.equal(emailDomain("someone@gmail.com"), null);
  assert.equal(emailDomain("no-at-sign"), null);
});

test("a stored domain wins, then signup research, then the work email", () => {
  assert.deepEqual(resolveWorkspaceDomain({ stored: { domain: "acme.com", domainSource: "research" }, researchDomain: "other.com", email: "a@mail.io" }), { domain: "acme.com", source: "research", stored: true });
  assert.deepEqual(resolveWorkspaceDomain({ stored: {}, researchDomain: "www.other.com", email: "a@mail.io" }), { domain: "other.com", source: "research", stored: false });
  assert.deepEqual(resolveWorkspaceDomain({ researchDomain: null, email: "a@mail.io" }), { domain: "mail.io", source: "email", stored: false });
  for (const provider of ["gmail.com", "gmx.de", "web.de", "yahoo.co.uk", "hotmail.fr", "outlook.es", "live.nl", "orange.fr", "free.fr", "libero.it", "t-online.de", "comcast.net", "zoho.eu", "fastmail.com", "hey.com"]) {
    assert.equal(resolveWorkspaceDomain({ email: `a@${provider}` }), null, provider);
    // Saved as a guess before the provider was known: asked again.
    assert.equal(resolveWorkspaceDomain({ stored: { domain: provider, domainSource: "email" }, email: `a@${provider}` }), null, provider);
  }
});

test("someone who works at a provider can say so, but a mailbox or an address is no website", () => {
  assert.deepEqual(["https://www.gmx.de/", "orange.fr", "gmail.com", "yahoo.co.uk", "anna@gmx.de", "anna@acme.com"].map(typedWebsite), ["gmx.de", "orange.fr", null, null, null, "acme.com"]);
  assert.deepEqual([researchIsOff(null, "orange.fr"), researchIsOff({ domain: "orange.fr", source: "manual", stored: true }, "orange.fr"), researchIsOff(null, "acme.com")], [true, false, false]);
  assert.deepEqual(resolveWorkspaceDomain({ stored: { domain: "gmx.de", domainSource: "manual" } }), { domain: "gmx.de", source: "manual", stored: true });
});
