import assert from "node:assert/strict";
import test from "node:test";
import { guessAddress, lookForWays, officePhoneOf, patternOn, phoneOf, WAY_KINDS, type Looked, type WayKind } from "../convex/lib/research/reachPerson.ts";
import { emailOf, findPeople, profileOf, webPageFromHtml, type WebDeps, type WebPage } from "../convex/lib/research/webProspects.ts";

const html = (url: string, body: string) => webPageFromHtml(`<html><body>${body}</body></html>`, url);
const web = (pages: Record<string, string>, results: Array<{ url: string; title: string }> = []) => {
  const asked: string[] = [];
  const deps: WebDeps = {
    signal: new AbortController().signal, call: async () => { throw new Error("no model reads here"); },
    search: async (query) => { asked.push(query); return results; },
    fetchPage: async (url): Promise<WebPage | null> => (pages[url] ? html(url, pages[url]) : null),
  };
  return { deps, asked };
};
const look = async (pages: Record<string, string>, results: Array<{ url: string; title: string }> = [], wanted: readonly WayKind[] = WAY_KINDS) => {
  const { deps, asked } = web(pages, results), into: Looked = { found: [], pattern: null, site: false };
  await lookForWays({ fullName: "Lena Vogt", title: "Head of Buying" }, { name: "Kestrel Foods GmbH", domain: "kestrel.test" }, new Set(wanted), deps, into);
  return { ...into, asked, ways: Object.fromEntries(into.found.map((way) => [way.kind, way.value])) };
};

test("a buyer's own ways are kept with their page, and nothing of a namesake elsewhere", async () => {
  const there = await look({
    "https://kestrel.test/": 'Kestrel Foods <a href="/team">Team</a> <a href="/contact">Contact</a>',
    "https://kestrel.test/team": 'Lena Vogt, Head of Buying <a href="mailto:lena.vogt@kestrel.test">Email</a> <a href="tel:+4940555012">Call</a> <a href="https://www.linkedin.com/in/lena-vogt-8a1b">LinkedIn</a>',
    "https://kestrel.test/contact": "Phone: +49 40 555 0100 Fax: +49 40 555 0199",
  });
  assert.deepEqual(there.ways, { email: "lena.vogt@kestrel.test", linkedin: "https://www.linkedin.com/in/lena-vogt-8a1b", phone: "+4940555012", office: "+49 40 555 0100" });
  assert.deepEqual(there.asked, [], "nothing is searched for once the company's own pages answer");

  const namesake = await look({
    "https://kestrel.test/": "Kestrel Foods bakes bread.",
    "https://globex.test/team": 'Lena Vogt, CEO at Globex. lena.vogt@globex.test Tel. +49 30 999 1234 <a href="https://www.linkedin.com/in/lena-vogt-globex">LinkedIn</a>',
  }, [{ url: "https://globex.test/team", title: "Globex team" }, { url: "https://www.linkedin.com/in/lena-vogt-globex", title: "Lena Vogt - CEO - Globex | LinkedIn" }]);
  assert.deepEqual([namesake.found, namesake.pattern, namesake.asked.length], [[], null, 2]);
});

test("a number taken for the company's goes when a later page shows whose it is", async () => {
  const { ways } = await look({ "https://kestrel.test/": "Kestrel Foods. Phone 040 555 0112", "https://kestrel.test/lena": "Lena Vogt, Head of Buying, Tel. 040 555 0112", "https://kestrel.test/contact": "Phone 040 555 0100. Phone 040 555 0100" },
    [{ url: "https://kestrel.test/lena", title: "Lena" }, { url: "https://kestrel.test/contact", title: "Contact" }], ["phone", "office"]);
  assert.equal(ways.office, "040 555 0100");
});

test("a profile is only the person's: their name and company in one result, and one that fits", () => {
  const url = (slug: string) => `https://de.linkedin.com/in/${slug}`;
  const of = (...titles: string[]) => profileOf("Lena Vogt", "Kestrel Foods GmbH", [], titles.map((title, i) => ({ url: url(`lv${i}`), title })))?.url ?? null;
  for (const title of ["Lena Vogt - Kestrel Foods | LinkedIn", "Lena Vogt – Head of Buying – Kestrel Foods GmbH", "Lena Vogt - Head of Buying at Kestrel Foods | LinkedIn"]) assert.equal(of(title), "https://www.linkedin.com/in/lv0", title);
  for (const title of ["", "Lena Vogt", "Lena Vogt - Globex | LinkedIn", "Lena Vogt - Kestrel Foods Alumni Club", "Lena Vogtmann - Kestrel Foods", "Jan Roth - Kestrel Foods", "Lena Vogt - former buyer - Kestrel Foods"]) assert.equal(of(title), null, title);
  assert.equal(of("Lena Vogt - Kestrel Foods", "Lena Vogt - Kestrel Foods"), null);
});

test("a number is somebody's only right beside their name, and the company's only where a page calls it that", () => {
  const phone = (text: string, office: string | null = null) => phoneOf({ fullName: "Lena Vogt", title: "Head of Buying" }, [html("https://kestrel.test/team", text)], ["kestrel.test"], office)?.value ?? null;
  for (const text of ["Lena Vogt, Head of Buying, Tel. 040 555 0112", "Lena Vogt lena.vogt@kestrel.test Direct: 040 555 0112"]) assert.equal(phone(text), "040 555 0112", text);
  for (const text of ["Lena Vogt, Head of Buying, Fax 040 555 0112", "Lena Vogt and Jan Roth Tel. 040 555 0112", "Lena Vogt, Buying. Jan Roth Tel. 040 555 0112", "Tel. 040 555 0111 Lena Vogt Tel. 040 555 0112", "Former buyer Lena Vogt 040 555 0112", "Lena Vogt 2019-2024"]) assert.equal(phone(text), null, text);
  assert.equal(phone("Lena Vogt Tel. 040 555 0100", "+49 40 555 0100"), null);
  const office = (path: string, text: string) => officePhoneOf([html(`https://kestrel.test/${path}`, text)], "Lena Vogt", "Kestrel Foods GmbH")?.value ?? null;
  assert.equal(office("contact", "Phone +49 40 555 0100"), "+49 40 555 0100");
  assert.equal(office("impressum", "Managing Director: Jan Roth Telefon: 040 555 0100"), "040 555 0100");
  for (const text of ["Contact Us Phone 040 555 0100", "Kestrel Foods GmbH, 20095 Hamburg Germany Tel. 040 555 0100", "Jan Roth Tel. 040 555 0112 Kestrel Foods Phone 040 555 0100"]) assert.equal(office("contact", text), "040 555 0100", text);
  const footer = (...paths: string[]) => officePhoneOf(paths.map((path) => html(`https://kestrel.test/${path}`, "Tel. 040 555 0100")), "Lena Vogt", "Kestrel Foods GmbH")?.value ?? null;
  assert.deepEqual([footer("team"), footer("team", "jobs")], [null, "040 555 0100"], "a page about people proves it only with another");
  // Somebody's line is not the company's, also where a site gives no other.
  assert.equal(office("contact", "Lena Vogt, Head of Buying, Phone 040 555 0100"), null);
  for (const link of ['Call <a href="tel:+49 40 555 0100">us</a>', "Call <a href='tel:+49 40 555 0100?x=1'>us</a>"]) assert.equal(office("contact", link), "+49 40 555 0100", link);
  for (const link of ['Fax: <a href="tel:+49405550199">040 555 0199</a>', '<a href="tel:+49405550199">Fax us</a>']) assert.equal(office("contact", link), null, link);
  for (const text of ["Fax: 040 555 0100", "Tel/Fax: 040 555 0100", "Jan Roth, Director, Tel. 040 555 0112", "Jan Roth · Engineer · Tel: 040 555 0112", "Anna Berg Baker Phone 040 555 0112", "Order 040 555 0100"]) assert.equal(office("contact", text), null, text);
});

test("a short address is taken only where it can be nobody else's", () => {
  const email = (text: string) => emailOf("Lena Vogt", [html("https://kestrel.test/team", text)], "kestrel.test")?.quote ?? null;
  assert.equal(email("Lena Vogt lvogt@kestrel.test"), "lvogt@kestrel.test");
  assert.equal(email("Lars Vogt, Lena Vogt: lvogt@kestrel.test"), null);
  assert.equal(email("Write to lvogt@kestrel.test"), null, "a page that names nobody says nobody's");
  assert.equal(emailOf("Lena Vogt", [html("https://kestrel.test/team", "Lena Vogt"), html("https://kestrel.test/jobs", "lvogt@kestrel.test")], "kestrel.test"), null, "nor does her name on another page");
  assert.equal(email("Lena Vogt, Buying. Jan Roth jan.roth@kestrel.test, lvogt@kestrel.test"), null, "nor one after somebody else's");
});

test("a guess needs addresses that agree, for a name that is written one way", () => {
  const guess = (name: string, colleagues: Array<[string, string]>, page: Parameters<typeof guessAddress>[3] = null, domain: string | null = "kestrel.test") =>
    guessAddress(name, domain, colleagues.map(([name, email]) => ({ name, email })), page)?.address ?? null;
  const anna: [string, string] = ["Anna Berg", "anna.berg@kestrel.test"], shown = { pattern: "flast" as const, host: "kestrel.test", count: 2, url: "https://kestrel.test/team" };
  assert.equal(guess("Lena Vogt", [anna]), "lena.vogt@kestrel.test");
  assert.equal(guess("Dr. Lena M. Vogt", [anna, ["Info", "info@kestrel.test"], ["Ada Roth", "ada@gmail.com"]]), "lena.vogt@kestrel.test");
  assert.equal(guess("Lena Vogt", [], shown), "lvogt@kestrel.test");
  assert.equal(guess("Lena Vogt", [anna], null, null), "lena.vogt@kestrel.test");
  assert.equal(guess("Lena Vogt", []), null);
  assert.equal(guess("Lena Vogt", [anna, ["Jan Roth", "jroth@kestrel.test"]]), null);
  assert.equal(guess("Lena Vogt", [anna, ["Jan Roth", "bakery7@kestrel.test"]]), null);
  assert.equal(guess("Lena Vogt", [anna], shown), null);
  assert.equal(guess("Lena Vogt", [["Anna Berg", "anna.berg@other.test"]]), null);
  for (const name of ["Lena", "Lena Müller", "Lena van Vogt", "Lena Vogt-Roth"]) assert.equal(guess(name, [anna]), null, name);
  const on = (text: string) => patternOn([html("https://kestrel.test/team", text)], ["kestrel.test"])?.pattern ?? null;
  assert.equal(on("Anna Berg, Sales, aberg@kestrel.test. Jan Roth, CFO, jroth@kestrel.test"), "flast");
  for (const text of ["Anna Berg anna@kestrel.test", "Write to info@kestrel.test", "Anna Berg aberg@kestrel.test Jan Roth jan.roth@kestrel.test", "Anna Berg aberg@kestrel.test, our whole team is listed here with all of the numbers and addresses that you may ever need to write to us or to call us about bread. Jan Roth, CFO, bakery7@kestrel.test", "Anna Berg anna.berg@agency.test"]) assert.equal(on(text), null, text);
});

test("the search for buyers keeps the profile it already saw", async () => {
  const { deps } = web({ "https://kestrel.test/": 'Lena Vogt, CEO <a href="https://linkedin.com/in/lena-vogt">in</a>' });
  const people = await findPeople({ name: "Kestrel", domain: "kestrel.test" }, { market: { industries: [], countries: [], employeeBands: [] }, persona: { levels: ["cxo"], departments: [], titles: [] } },
    { ...deps, call: async () => ({ people: [{ name: "Lena Vogt", title: "CEO", quote: "Lena Vogt, CEO", sourceUrl: "https://kestrel.test/" }] }) });
  assert.deepEqual(people.map((person) => person.linkedinUrl), ["https://www.linkedin.com/in/lena-vogt"]);
});
