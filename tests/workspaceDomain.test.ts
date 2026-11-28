import assert from "node:assert/strict";
import test from "node:test";
import { companyDomain, emailDomain, resolveWorkspaceDomain } from "../convex/lib/workspaceDomain.ts";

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
  assert.equal(resolveWorkspaceDomain({ email: "a@gmail.com" }), null);
});
