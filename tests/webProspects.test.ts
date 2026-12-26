import assert from "node:assert/strict";
import test from "node:test";
import { findLeads, findPeople, leadFrom, openWebsite, ownWebsite, personFrom, type WebAsk, type WebDeps, type WebPage } from "../convex/lib/research/webProspects.ts";

const page = (url: string, text: string, offSite: WebPage["offSite"] = []): WebPage => ({ url, text, links: [], offSite });
const ask: WebAsk = { market: { industries: ["Food & Beverages"], countries: ["germany"], employeeBands: [] }, persona: { levels: ["cxo", "founder"], departments: [], titles: [] } };

test("a buyer is only who a sentence on a page read names, in that role, at that company", () => {
  const company = { name: "Kestrel Foods GmbH", domain: "kestrel-foods.test" };
  const own = "https://kestrel-foods.test/team", news = "https://news.test/a";
  const on = (url: string, text: string, name: string, title: string, quote = text) => personFrom({ name, title, quote, sourceUrl: url }, [page(url, text)], company)?.title ?? null;
  assert.equal(on(own, "Lena Vogt, Chief Executive Officer", "Lena Vogt", "Chief Executive Officer"), "Chief Executive Officer");
  assert.equal(on(own, "Lena Vogt, Founder and CEO", "Lena Vogt", "CEO"), "CEO");
  assert.equal(on(news, "Lena Vogt, CEO of Kestrel Foods, said so. kestrel-foods.test", "Lena Vogt", "CEO", "Lena Vogt, CEO of Kestrel Foods, said so."), "CEO");
  for (const text of ["CEO Lena Vogt", "Lena Vogt is our CEO.", "Lena Vogt of Kestrel Foods, CEO", "Lena Vogt, Co-Founder & CEO of Kestrel Foods"]) assert.equal(on(own, text, "Lena Vogt", "CEO"), "CEO", text);
  assert.equal(on(news, "Kestrel Foods CEO Lena Vogt said so. kestrel-foods.test", "Lena Vogt", "CEO", "Kestrel Foods CEO Lena Vogt said so."), "CEO");
  const regional = [page(own, "Lena Vogt, CEO")];
  assert.ok(personFrom({ name: "Lena Vogt", title: "CEO", quote: "Lena Vogt, CEO" }, regional, { ...company, domain: "us.kestrel-foods.test" }), "an account stored with part of its site");
  // What the model wrote but no page says, a role that is someone else's, one that is over, and a namesake elsewhere.
  const refused: Array<[string, string, string, string, string?]> = [
    [own, "Lena Vogt runs the bakery", "Lena Vogt", "CEO", "Lena Vogt, CEO"],
    [own, "Lena Vogt runs the bakery", "Lena Vogt", "CEO"],
    [own, "Lena Vogt, CEO, Jan Roth, CFO", "Lena Vogt", "CFO"],
    [own, "CFO Jan Roth, CEO Lena Vogt", "Lena Vogt", "CFO"],
    [own, "Lena Vogt introduced Jan Roth, our CEO.", "Lena Vogt", "CEO"],
    [own, "Lena Vogt, Baker, Jan Roth, CEO", "Lena Vogt", "CEO"],
    [own, "CEO Jan Roth. Lena Vogt joined in 2024.", "Lena Vogt", "CEO"],
    [own, "CEO Lena Vogt, CFO Jan Roth", "Lena Vogt", "CFO"],
    [own, "Jan Roth, CEO Lena Vogt, CFO", "Lena Vogt", "CEO"],
    [own, "Lena Vogt, CEO Jan Roth, CFO", "Lena Vogt", "CEO"],
    [news, "Lena Vogt, CEO at Globex, praised Kestrel Foods. kestrel-foods.test", "Lena Vogt", "CEO"],
    [news, "Lena Vogt, CEO of Kestrel Foods. See my-kestrel-foods.test and kestrel-foods.test.example", "Lena Vogt", "CEO"],
    [own, "Lena Vogt, former CEO", "Lena Vogt", "CEO"],
    [own, "Lena, CEO", "Lena", "CEO"],
    [own, "\"Great bread\" Ada Berg, CEO at Globex", "Ada Berg", "CEO"],
    [news, "Lena Vogt, CEO of Kestrel Foods", "Lena Vogt", "CEO"],
    [news, "Lena Vogt, CEO of Merlin. See kestrel-foods.test", "Lena Vogt", "CEO", "Lena Vogt, CEO of Merlin."],
  ];
  // The model stops its quote before the words that say whose person it is.
  for (const text of ["Lena Vogt, CEO at Globex, praised our bread.", "Lena Vogt, CEO, Globex", "Globex's Lena Vogt, CEO, praised our bread.", "Lena Vogt, CEO until 2022"]) refused.push([own, text, "Lena Vogt", "CEO", "Lena Vogt, CEO"]);
  refused.push([own, "Globex CEO Lena Vogt praised our bread.", "Lena Vogt", "CEO", "CEO Lena Vogt"], [own, "Our former CEO Lena Vogt", "Lena Vogt", "CEO", "CEO Lena Vogt"]);
  for (const text of ["Our team: Lena Vogt, CEO, Jan Roth, CFO", "Lena Vogt, CEO, Europe", "Lena Vogt, CEO at Kestrel Foods", "Ada Berg, Baker Lena Vogt, CEO Jan Roth, CFO"]) assert.equal(on(own, text, "Lena Vogt", "CEO", "Lena Vogt, CEO"), "CEO", text);
  for (const text of ["Our Team CEO Lena Vogt", "Kestrel Foods CEO Lena Vogt"]) assert.equal(on(own, text, "Lena Vogt", "CEO", "CEO Lena Vogt"), "CEO", text);
  for (const [url, text, name, title, quote] of refused) assert.equal(on(url, text, name, title, quote), null, text);
});

test("an address is taken only when a page shows it at the company's domain in the person's name", () => {
  const email = (text: string) => personFrom({ name: "Lena Vogt", title: "CEO", quote: "Lena Vogt, CEO" }, [page("https://kestrel.test/team", `Lena Vogt, CEO ${text}`)], { name: "Kestrel", domain: "kestrel.test" })?.email;
  assert.equal(email("lena.vogt@kestrel.test"), "lena.vogt@kestrel.test");
  for (const text of ["", "info@kestrel.test", "jan.roth@kestrel.test", "lena.vogt@agency.test"]) assert.equal(email(text), undefined, text);
});

test("a company needs a sentence that names it, and its own website, opened", async () => {
  const list = page("https://guild.test/members", "Members: Kestrel Foods GmbH , Hamburg.", [{ href: "https://kestrel-foods.test/", text: "Website" }, { href: "https://facebook.com/kestrelfoods", text: "Kestrel Foods" }]);
  assert.equal(leadFrom({ name: "Kestrel Foods GmbH", quote: "Kestrel Foods GmbH, Hamburg." }, [list])?.domain, "kestrel-foods.test");
  assert.equal(leadFrom({ name: "Merlin Bakery", quote: "Merlin Bakery, Hamburg." }, [list]), null);
  assert.equal(leadFrom({ name: "Merlin Bakery", quote: "Kestrel Foods GmbH, Hamburg." }, [list]), null);
  const filler = " Bread and rolls from the north, baked every night.".repeat(6);
  assert.equal(ownWebsite(page("https://kestrel-foods.test/", `Kestrel Foods${filler}`), "Kestrel Foods GmbH"), "kestrel-foods.test");
  for (const other of [page("https://portal.test/", `Company directory.${filler}${filler} Kestrel Foods`), page("https://kestrel-foods.test/", `Merlin${filler}`), page("https://linkedin.com/", `Kestrel Foods${filler}`), page("https://food-news.test/", `Kestrel Foods opens a second bakery.${filler}`), page("https://kestrel.test/", `Company directory.${filler}${filler} Kestrel Foods`), null]) assert.equal(ownWebsite(other, "Kestrel Foods GmbH"), null, other?.url);
  // An address unlike the name counts when a page that names the company links to it.
  assert.equal(ownWebsite(page("https://kf-bakery.test/", `Kestrel Foods${filler}`), "Kestrel Foods GmbH", true), "kf-bakery.test");
  // Only a link to a front page says where a company lives: a profile on a sponsor's site doesn't, whatever that site opens with.
  const award = (href: string) => leadFrom({ name: "Kestrel Foods", quote: "Kestrel Foods wins Bakery of the Year" }, [page("https://news.test/a", "Kestrel Foods wins Bakery of the Year", [{ href, text: "Kestrel Foods" }])])?.domain;
  for (const href of ["https://sponsor.test/winners/kestrel-foods", "https://sponsor.test/?winner=7", "https://kestrel.sponsor.test/"]) assert.equal(award(href), undefined, href);
  for (const href of ["https://www.kf-bakery.test/", "https://kf-bakery.test/de/"]) assert.equal(award(href), "kf-bakery.test", href);
  // A longer address that starts with a short name is another company's when its page opens with all of it.
  assert.equal(ownWebsite(page("https://bright-horizons.test/", `Bright Horizons${filler}`), "Bright Ltd"), null);
  for (const url of ["https://bright-group.test/", "https://brightbakery.test/"]) assert.ok(ownWebsite(page(url, `Bright${filler}`), "Bright Ltd"), url);
  // Search results that are all about the company but never its own site leave it without one.
  const deps: WebDeps = { signal: new AbortController().signal, call: async () => ({}), search: async () => [{ url: "https://portal.test/kestrel", title: "", snippet: "" }] as never, fetchPage: async (url) => page(url, `Company directory.${filler}${filler} Kestrel Foods`) };
  assert.equal(await openWebsite({ name: "Kestrel Foods GmbH" }, deps), null);
});

test("one search that fails keeps what the others found and says so; all failing is an error", async () => {
  let partly = 0;
  const deps = (fails: (query: string) => boolean): WebDeps => ({
    signal: new AbortController().signal, partly: () => partly++,
    search: async (query) => { if (fails(query)) throw new Error("limit"); return [{ url: "https://guild.test/members", title: "", snippet: "" }] as never; },
    fetchPage: async (url) => page(url, "Members: Kestrel Foods GmbH, Hamburg."),
    call: async (_prompt, tool) => tool === "web_searches" ? { searches: ["one", "two"] } : { companies: [{ name: "Kestrel Foods GmbH", quote: "Kestrel Foods GmbH, Hamburg." }, { name: "Made Up AG", quote: "Made Up AG, Hamburg." }] },
  });
  assert.deepEqual((await findLeads(ask, deps((q) => q === "one"))).map((lead) => lead.name), ["Kestrel Foods GmbH"]);
  assert.equal(partly, 1);
  await assert.rejects(findLeads(ask, deps(() => true)), /limit/);
});

test("people come from the company's own pages, and one search is spent only when those name nobody in the role", async () => {
  const run = async (team: string, persona = ask.persona) => {
    let searches = 0;
    const people = await findPeople({ name: "Kestrel Foods", domain: "kestrel-foods.test" }, { ...ask, persona }, {
      signal: new AbortController().signal,
      search: async () => { searches++; return [{ url: "https://news.test/a", title: "", snippet: "" }] as never; },
      fetchPage: async (url) => url.includes("news") ? page(url, "Jan Roth, CEO of Kestrel Foods. kestrel-foods.test") : page(url, team),
      call: async (prompt) => ({ people: prompt.includes("news.test") ? [{ name: "Jan Roth", title: "CEO", quote: "Jan Roth, CEO of Kestrel Foods" }] : [{ name: "Lena Vogt", title: team.split(", ")[1], quote: team }] }),
    });
    return [people.map((p) => p.fullName), searches];
  };
  assert.deepEqual(await run("Lena Vogt, Founder"), [["Lena Vogt"], 0]);
  assert.deepEqual(await run("Lena Vogt, Baker"), [["Jan Roth"], 1]);
  // Nobody in the department asked for: who runs it, not just anyone there.
  const finance = { levels: ["cxo"], departments: ["Finance"], titles: [] };
  assert.deepEqual(await run("Lena Vogt, Founder", finance), [["Lena Vogt", "Jan Roth"], 1]);
  assert.deepEqual(await run("Lena Vogt, Baker", finance), [["Jan Roth"], 1]);
});
