import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isUnder,
  normalizeDomain,
  probeSystems,
  redirectsToOwnDomain,
  salesforceOrgId,
  salesforceSlugCandidates,
  spfSignals,
} from "../engine/src/systemsProbe.ts";

/** Fake DoH + portal: `dns` maps "name TYPE" to answers; `portals` maps URL to a redirect. */
function fakeFetch(dns: Record<string, string[]>, portals: Record<string, { status: number; location?: string }> = {}) {
  const calls: string[] = [];
  const impl = (async (input: string | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith("https://cloudflare-dns.com/")) {
      const q = new URL(url).searchParams;
      const key = `${q.get("name")} ${q.get("type")}`;
      const typeNum = { A: 1, CNAME: 5, TXT: 16 }[q.get("type") as "A"];
      const data = dns[key];
      if (data?.[0] === "SERVFAIL") return Response.json({ Status: 2 });
      return Response.json(
        data ? { Status: 0, Answer: data.map((d) => ({ name: q.get("name"), type: typeNum, data: d })) } : { Status: 3 },
      );
    }
    const p = portals[url];
    if (!p) throw new Error(`unexpected fetch ${url}`);
    return new Response(null, { status: p.status, headers: p.location ? { location: p.location } : {} });
  }) as typeof fetch;
  return { impl, calls };
}

test("normalizeDomain strips scheme, www, path and port", () => {
  assert.equal(normalizeDomain("https://www.Acme.com:443/about?x=1"), "acme.com");
  assert.equal(normalizeDomain("not a domain"), null);
});

test("slug candidates: domain label first, legal suffixes dropped, max four", () => {
  assert.deepEqual(salesforceSlugCandidates("acme-tools.com", "Acme Tools, Inc."), ["acme-tools", "acmetools"]);
  assert.deepEqual(salesforceSlugCandidates("ab.com", "Alpha & Beta Corp"), ["ab", "alphaandbeta", "alpha-and-beta"]);
});

test("SPF: reads each vendor include and ignores non-SPF TXT", () => {
  const kinds = spfSignals(
    "x.com",
    '"v=spf1 include:_spf.salesforce.com include:aspmx.pardot.com include:cust-spf.exacttarget.com include:123.spf06.hubspotemail.net ~all"',
  ).map((s) => s.kind);
  assert.deepEqual(kinds, ["salesforce_spf", "pardot_spf", "marketing_cloud_spf", "hubspot_spf"]);
  assert.deepEqual(spfSignals("x.com", "google-site-verification=include:_spf.salesforce.com"), []);
});

test("org ID is read from the URL-encoded SAML redirect", () => {
  assert.equal(
    salesforceOrgId("https://a.my.salesforce.com/saml?saml_acs=https%3A%2F%2Fa.my.salesforce.com%3Fso%3D00D300000000PSF&x=1"),
    "00D300000000PSF",
  );
});

test("portal plus SPF is confirmed; an untied portal's org ID stays on its signal", async () => {
  const { impl } = fakeFetch(
    {
      "acme.com TXT": ['"v=spf1 include:_spf.salesforce.com include:42.spf01.hubspotemail.net ~all"'],
      "acme.my.salesforce.com A": ["1.2.3.4"],
    },
    { "https://acme.my.salesforce.com/": { status: 302, location: "https://acme.my.salesforce.com/saml?x=%3Fso%3D00D000000000ABC" } },
  );
  const r = await probeSystems({ domain: "acme.com" }, { fetchImpl: impl });
  assert.equal(r.salesforce.verdict, "confirmed");
  assert.equal(r.salesforce.orgId, undefined);
  assert.equal(r.salesforce.signals.find((x) => x.kind === "salesforce_my_domain")?.orgId, "00D000000000ABC");
  assert.equal(r.hubspot.verdict, "likely");
  assert.equal(r.hubspot.portalId, "42");
  assert.deepEqual(r.errors, []);
});

test("a portal alone is only likely; nothing found is none", async () => {
  const { impl } = fakeFetch({ "acme.my.salesforce.com A": ["1.2.3.4"] }, { "https://acme.my.salesforce.com/": { status: 200 } });
  assert.equal((await probeSystems({ domain: "acme.com" }, { fetchImpl: impl })).salesforce.verdict, "likely");
  const empty = await probeSystems({ domain: "quiet.com" }, { fetchImpl: fakeFetch({}).impl });
  assert.equal(empty.salesforce.verdict, "none");
  assert.equal(empty.hubspot.verdict, "none");
});

test("SSO redirect to the company's own domain confirms a portal", async () => {
  const { impl } = fakeFetch(
    { "acme.my.salesforce.com A": ["1.2.3.4"] },
    { "https://acme.my.salesforce.com/": { status: 302, location: "https://sso.acme.com/login" } },
  );
  assert.equal((await probeSystems({ domain: "acme.com" }, { fetchImpl: impl })).salesforce.verdict, "confirmed");
});

test("HubSpot needs two signals to confirm", async () => {
  const one = fakeFetch({ "hs1._domainkey.acme.com CNAME": ["acme-com.hs01a.dkim.hubspotemail.net."] });
  assert.equal((await probeSystems({ domain: "acme.com" }, { fetchImpl: one.impl })).hubspot.verdict, "likely");
  const two = fakeFetch({
    "hs1._domainkey.acme.com CNAME": ["acme-com.hs01a.dkim.hubspotemail.net."],
    "hs2._domainkey.acme.com CNAME": ["acme-com.hs01b.dkim.hubspotemail.net."],
  });
  assert.equal((await probeSystems({ domain: "acme.com" }, { fetchImpl: two.impl })).hubspot.verdict, "confirmed");
});

test("failed lookups make the verdict unknown, never none", async () => {
  const failing = (async () => new Response("", { status: 503 })) as typeof fetch;
  const r = await probeSystems({ domain: "acme.com" }, { fetchImpl: failing });
  assert.ok(r.errors.length > 0);
  assert.equal(r.salesforce.verdict, "unknown");
  const servfail = fakeFetch({ "acme.com TXT": ["SERVFAIL"] });
  const s = await probeSystems({ domain: "acme.com" }, { fetchImpl: servfail.impl });
  assert.match(s.errors.join(" "), /DNS status 2/);
  assert.equal(s.hubspot.verdict, "unknown");
});

test("a hung DNS lookup times out instead of holding the probe", async () => {
  // A ref'd fallback timer keeps the event loop alive; AbortSignal.timeout's own timer is unref'd.
  const hang = ((_: unknown, init?: RequestInit) =>
    new Promise((_, reject) => {
      const fallback = setTimeout(() => reject(new Error("never aborted")), 2000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(fallback);
        reject(new Error("aborted"));
      });
    })) as typeof fetch;
  const { dohQuery } = await import("../engine/src/systemsProbe.ts");
  await assert.rejects(dohQuery("acme.com", "TXT", hang, 20), /aborted/);
});

test("SPF: fail-qualified includes and lookalike vendor domains do not count", () => {
  assert.deepEqual(spfSignals("x.com", "v=spf1 -include:_spf.salesforce.com ~include:1.spf01.hubspotemail.net ~all"), []);
  assert.deepEqual(spfSignals("x.com", "v=spf1 include:otherhubspotemail.net include:evilsalesforce.com ~all"), []);
  assert.deepEqual(spfSignals("x.com", "v=spf10 include:_spf.salesforce.com"), []);
  assert.equal(spfSignals("x.com", "v=spf1 +include:_spf.salesforce.com ~all").length, 1);
  assert.equal(isUnder("otherhubspotemail.net", "hubspotemail.net"), false);
  assert.equal(isUnder("a.hubspotemail.net.", "hubspotemail.net"), true);
});

test("own-domain redirect needs a 3xx, an absolute HTTPS target on the company domain", () => {
  const portal = "https://acme.my.salesforce.com/";
  assert.equal(redirectsToOwnDomain(302, "https://sso.acme.com/x", portal, "acme.com"), true);
  assert.equal(redirectsToOwnDomain(200, "https://sso.acme.com/x", portal, "acme.com"), false);
  assert.equal(redirectsToOwnDomain(302, "acme.com/login", portal, "acme.com"), false);
  assert.equal(redirectsToOwnDomain(302, "https://idp.okta.com/acme.com", portal, "acme.com"), false);
  assert.equal(redirectsToOwnDomain(302, "http://sso.acme.com/", portal, "acme.com"), false);
  assert.equal(redirectsToOwnDomain(302, "https://notacme.com/", portal, "acme.com"), false);
});

test("repeated evidence counts once: one SPF include listed twice stays likely", async () => {
  const { impl } = fakeFetch({ "acme.com TXT": ["v=spf1 include:1.spf01.hubspotemail.net include:1.spf01.hubspotemail.net ~all"] });
  const r = await probeSystems({ domain: "acme.com" }, { fetchImpl: impl });
  assert.equal(r.hubspot.verdict, "likely");
  assert.equal(r.hubspot.signals.length, 1);
});

test("304 with an own-domain Location is not an SSO redirect", () => {
  assert.equal(redirectsToOwnDomain(304, "https://sso.acme.com/", "https://acme.my.salesforce.com/", "acme.com"), false);
});

test("a failure on one vendor's lookup leaves the other vendor's none intact", async () => {
  const { impl } = fakeFetch({ "hs1._domainkey.acme.com CNAME": ["SERVFAIL"] });
  const r = await probeSystems({ domain: "acme.com" }, { fetchImpl: impl });
  assert.equal(r.hubspot.verdict, "unknown");
  assert.equal(r.salesforce.verdict, "none");
});

test("portal HTTP errors are recorded", async () => {
  const { impl } = fakeFetch({ "acme.my.salesforce.com A": ["1.2.3.4"] }, { "https://acme.my.salesforce.com/": { status: 503 } });
  const r = await probeSystems({ domain: "acme.com" }, { fetchImpl: impl });
  assert.match(r.errors.join(" "), /HTTP 503/);
  assert.equal(r.salesforce.verdict, "likely");
});

test("an untied first slug does not hide a later slug that redirects to the company", async () => {
  const { impl } = fakeFetch(
    { "acme.my.salesforce.com A": ["1.2.3.4"], "acmewidgets.my.salesforce.com A": ["1.2.3.5"] },
    {
      "https://acme.my.salesforce.com/": { status: 200 },
      "https://acmewidgets.my.salesforce.com/": {
        status: 302,
        location: "https://sso.acme.com/saml?x=%3Fso%3D00D000000000XYZ",
      },
    },
  );
  const r = await probeSystems({ domain: "acme.com", companyName: "Acme Widgets" }, { fetchImpl: impl });
  assert.equal(r.salesforce.verdict, "confirmed");
  assert.equal(r.salesforce.orgId, "00D000000000XYZ");
});

test("include: and +include: of one target count once", async () => {
  const { impl } = fakeFetch({ "acme.com TXT": ["v=spf1 include:1.spf01.hubspotemail.net +include:1.spf01.hubspotemail.net ~all"] });
  assert.equal((await probeSystems({ domain: "acme.com" }, { fetchImpl: impl })).hubspot.verdict, "likely");
});

test("a DNS failure on one slug does not stop later slugs", async () => {
  const { impl } = fakeFetch(
    { "acme.my.salesforce.com A": ["SERVFAIL"], "acmewidgets.my.salesforce.com A": ["1.2.3.5"] },
    { "https://acmewidgets.my.salesforce.com/": { status: 302, location: "https://sso.acme.com/" } },
  );
  const r = await probeSystems({ domain: "acme.com", companyName: "Acme Widgets" }, { fetchImpl: impl });
  assert.equal(r.salesforce.verdict, "confirmed");
  assert.match(r.errors.join(" "), /acme\.my\.salesforce\.com/);
});
