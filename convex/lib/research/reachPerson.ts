/**
 * How to reach one buyer Canon knows only by name and company: an address, a LinkedIn profile or a number that a page
 * Canon opened or a search result shows, with where it stands (webProspects.ts has the rules of what counts). No model
 * answers here: a ChatGPT plan only runs the searches. And the address they may have, worked out from how others at the
 * company write theirs, which is a guess and always said to be one. Pure and Node-free (convex/reachActions.ts runs it).
 */
import { emailGuesses, type EmailPattern } from "../emailFinder.ts";
import { isSharedMailbox } from "../personName.ts";
import { rootDomain } from "../tam/dedupe.ts";
import { FREE_EMAIL_DOMAINS } from "../../../engine/src/freeEmailDomains.ts";
import { SHARED_SITES } from "../workspaceDomain.ts";
import { SENIORITY, classifyTitle } from "../../../modules/kernel/titles.ts";
import { brandName } from "./agentLoop.ts";
import { ADDRESS, emailOf, escaped, JOINS, NO_LONGER, openWebsite, ownWebsite, PEOPLE_LINKS, profileOf, rankLink, squeezed, textOf, wordPairs, type WebDeps, type WebPage } from "./webProspects.ts";
import { unreadable, type SearchHit } from "./webSearch.ts";

export const WAY_KINDS = ["email", "linkedin", "phone", "office"] as const;
/** `phone`: the person's own number. `office`: their company's main one, to ask for them there. */
export type WayKind = (typeof WAY_KINDS)[number];
export type FoundWay = { kind: WayKind; value: string; url: string };
/** How addresses are written at a company, as `count` of them on the page at `url` show it. */
export type PagePattern = { pattern: EmailPattern; host: string; count: number; url: string };

/** Pages of the company's own read for one person, beside its front page, and pages read of one search. */
const OWN_PAGES = 4;
const SEARCH_PAGES = 3;

// ───────────────────────────── What a page shows ─────────────────────────────

const PHONE = /(?<![\p{L}\d+])(?:\+|\(\+|00)?\(?\d(?:[\s()./–-]{0,3}\d){6,14}(?!\d)/gu;
/** Two years, or a date, is no number to call. */
const NO_PHONE = /^(?:(?:19|20)\d\d\s*[–-]\s*(?:19|20)\d\d|\d{4}-\d\d-\d\d.*|\d{1,2}[./]\d{1,2}[./]\d{4}.*)$/;
const OFFICE_LABEL = /(?<!\p{L})(?:tel|telefon|telephone|phone|fon|call(?: us)?(?: (?:on|at))?|switchboard|zentrale|reception|t)[.:\s]*$/iu;
const LABELS = /(?<!\p{L})(?:e-?mail|mail|tel|telefon|telephone|phone|mobile|mobil|handy|cell|direct|direkt|durchwahl|dial|line|call|linkedin|t|m|p|d)(?!\p{L})[.:]*/giu;
/** Pages whose number is the company's, whoever stands beside it: a German imprint names its director first. */
const IMPRINT = /impressum|imprint|legal/i;
/** Pages about the company as a whole: its front page, and where it says how to reach it. */
const ABOUT_COMPANY = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/?)?$|contact|kontakt|impressum|imprint|legal/i;

const digits = (number: string) => number.replace(/\D/g, "");
const phonesIn = (text: string) => [...text.matchAll(PHONE)].filter(([number]) => !NO_PHONE.test(number.trim()) && digits(number).length <= 15);

/** What follows this person's name on a page, once for each time it stands there. Not where it says they left. */
function besideName(text: string, fullName: string): string[] {
  const words = fullName.trim().split(/\s+/).map(escaped).join("\\s+");
  return [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, "giu"))]
    .flatMap(({ index, 0: name }) => (NO_LONGER.test(text.slice(Math.max(0, index - 30), index)) || phonesIn(text.slice(Math.max(0, index - 30), index)).length
      // A number right before a name belongs to whoever is listed before them, or to them: the page doesn't say.
      ? [] : [text.slice(index + name.length, index + name.length + 220)]));
}

/** Whether nothing but their title, labels and their own address stands between a name and what follows it. */
function onlyTheirs(gap: string, title: string, own: readonly string[]): boolean {
  if (NO_LONGER.test(gap)) return false;
  let rest = gap;
  if (title.trim()) rest = rest.replace(new RegExp(escaped(title.trim()), "iu"), " ");
  for (const address of own) rest = rest.replace(new RegExp(escaped(address), "giu"), " ");
  return JOINS.test(rest.replace(LABELS, " "));
}

/** The person's own number: right beside their name on the company's site, and beside nobody else's. Never the company's main one. */
export function phoneOf(person: { fullName: string; title: string }, own: readonly WebPage[], domains: readonly string[], office: string | null): { value: string; url: string } | null {
  const theirs = domains.flatMap((domain) => emailOf(person.fullName, own, domain)?.quote ?? []);
  const found = new Map<string, { value: string; url: string }>();
  for (const page of own) for (const after of besideName(textOf(page), person.fullName)) {
    const number = phonesIn(after)[0];
    if (number && onlyTheirs(after.slice(0, number.index), person.title, theirs)) found.set(digits(number[0]), { value: number[0].trim(), url: page.url });
  }
  const [only, ...others] = [...found.values()];
  return only && !others.length && !(office && sameLine(only.value, office)) ? only : null;
}
/** One number written with its country and without. */
const sameLine = (a: string, b: string) => { const [x, y] = [a, b].map((n) => digits(n).replace(/^0+/, "")); return x!.endsWith(y!) || y!.endsWith(x!); };

/** Capitalised words that open a line about a company, not a person's name. */
const NOT_A_NAME = new Set("contact call visit write our your the main head office customer client service sales support general press media reception switchboard opening get in for please welcome company address headquarters kontakt adresse zentrale unsere ihr gmbh ag kg ltd inc llc".split(" "));
/** Whether the words before a number may name whose it is: two or more capitalised ones that are not the company's, a street's or a town's after its number. */
function namesSomeone(before: string, company: string): boolean {
  const known = new Set([...NOT_A_NAME, ...company.split(/\s+/).map(squeezed)]);
  // What stands before another number went with that one, and "12 Main Street" is a street.
  const said = before.replace(OFFICE_LABEL, "").replace(/^.*\d\S*(?:\s+\p{Lu}[\p{L}'’.-]*)*/u, "");
  return [...said.matchAll(/(?<![\p{L}\p{N}@.])(\p{Lu}[\p{L}'’-]+)(?:\s+\p{Lu}[\p{L}'’.-]*)+/gu)].some(([, first]) => !known.has(squeezed(first!)));
}

/**
 * The company's main number: one its own pages call its phone, the one they give most often. It has to stand on a page
 * about the company or on more than one, as a footer does: any other may be somebody's line. Not a fax, and not one
 * beside a name.
 */
export function officePhoneOf(own: readonly WebPage[], person: string, company: string): { value: string; url: string } | null {
  const found = new Map<string, { value: string; url: string; times: number; whole: boolean }>();
  for (const page of own) {
    const text = textOf(page), { pathname } = new URL(page.url), whole = ABOUT_COMPANY.test(pathname);
    for (const { index, 0: number } of phonesIn(text)) {
      if (!OFFICE_LABEL.test(text.slice(Math.max(0, index - 24), index))) continue;
      const before = text.slice(Math.max(0, index - 60), index);
      if (!IMPRINT.test(pathname) && (classifyTitle(SENIORITY, before) || before.toLowerCase().includes(person.toLowerCase()) || namesSomeone(before, company))) continue;
      const key = [...found.keys()].find((other) => sameLine(other, number)) ?? digits(number);
      const prior = found.get(key);
      found.set(key, prior ? { ...prior, times: prior.times + 1, whole: prior.whole || whole || prior.url !== page.url } : { value: number.trim(), url: page.url, times: 1, whole });
    }
  }
  const best = [...found.values()].filter((one) => one.whole).sort((a, b) => b.times - a.times)[0];
  return best ? { value: best.value, url: best.url } : null;
}

/** An address that is a first or last name alone, right beside this person's whole name on the company's own page. */
function shortEmailOf(person: { fullName: string; title: string }, own: readonly WebPage[], domains: readonly string[]): { value: string; url: string } | null {
  const names = person.fullName.split(/\s+/).map(squeezed).filter(Boolean);
  for (const page of own) for (const after of besideName(textOf(page), person.fullName)) {
    const [match] = after.matchAll(ADDRESS);
    if (!match) continue;
    const [local, host] = match[0].toLowerCase().split("@");
    if (domains.includes(rootDomain(host) ?? "") && [names[0], names[names.length - 1]].includes(squeezed(local!)) && onlyTheirs(after.slice(0, match.index), person.title, [])) return { value: match[0].toLowerCase(), url: page.url };
  }
  return null;
}

// ───────────────────────────── The address they may have ─────────────────────────────

/** A first and a last name whose spelling in an address leaves nothing to choose: two words, no "ü" that may be "u" or "ue". Null for any other. */
export function plainName(fullName: string): string | null {
  const words = fullName.trim().split(/\s+/).filter((word) => !/^(?:dr|prof|mr|mrs|ms|herr|frau)\.?$/i.test(word) && !/^\p{L}\.?$/u.test(word));
  const plain = words.map((word) => word.normalize("NFD").replace(/[aou]\u0308/gi, "ü").replace(/\p{M}/gu, ""));
  return words.length === 2 && plain.every((word) => /^[a-z]{2,}$/i.test(word)) ? plain.join(" ") : null;
}

/** The ways of writing an address under which this one is this person's. */
const patternsOf = (name: string, email: string) => emailGuesses(name, email.split("@")[1] ?? "").flatMap((guess) => (guess.email === email.toLowerCase() ? [guess.pattern] : []));

/** The one way of writing addresses that each of these allows, or null. */
function agreed(evidence: ReadonlyArray<readonly EmailPattern[]>): EmailPattern | null {
  const [first, ...rest] = evidence;
  const left = (first ?? []).filter((pattern) => rest.every((patterns) => patterns.includes(pattern)));
  return left.length === 1 ? left[0]! : null;
}

/** How the company's addresses are written, as the pages read show it for people they name in full. A first name alone shows nothing. */
export function patternOn(pages: readonly WebPage[], domains: readonly string[]): PagePattern | null {
  const seen = new Map<string, { patterns: EmailPattern[]; url: string }>();
  for (const page of pages) {
    const text = textOf(page);
    for (const { index, 0: raw } of text.matchAll(ADDRESS)) {
      const email = raw.toLowerCase(), [local, host] = email.split("@");
      if (seen.has(email) || !domains.includes(rootDomain(host) ?? "") || isSharedMailbox(local!)) continue;
      const near = `${text.slice(Math.max(0, index - 160), index)} . ${text.slice(index + raw.length, index + raw.length + 80)}`;
      const names = wordPairs(near).map(([first, last]) => plainName(`${first} ${last}`));
      const patterns = new Set(names.flatMap((name) => (name ? patternsOf(name, email) : [])).filter((pattern) => pattern !== "first" && pattern !== "last"));
      // One beside a name that is written some other way speaks against every way. One beside no name, or a name with an umlaut, says nothing.
      if (patterns.size || (names.length && names.every(Boolean))) seen.set(email, { patterns: [...patterns], url: page.url });
    }
  }
  const pattern = agreed([...seen.values()].map((one) => one.patterns));
  const hosts = new Set([...seen.keys()].map((email) => email.split("@")[1]!));
  return pattern && hosts.size === 1 ? { pattern, host: [...hosts][0]!, count: seen.size, url: [...seen.values()][0]!.url } : null;
}

export type Guess = { address: string; pattern: EmailPattern; count: number; /** The page that shows it, where no colleague on record does. */ url: string | null };

/**
 * The address this person would have if theirs is written like the others at their company: null unless every address
 * known there agrees on one way. `domain`: the company's website, null where it has none on record.
 */
export function guessAddress(fullName: string, domain: string | null, colleagues: ReadonlyArray<{ name: string; email: string }>, page: PagePattern | null): Guess | null {
  const name = plainName(fullName), root = domain && rootDomain(domain);
  if (!name) return null;
  const theirs = colleagues.flatMap(({ name: whose, email: raw }) => {
    const email = raw.trim().toLowerCase(), [local, host] = email.split("@");
    if (!local || !host || isSharedMailbox(local) || FREE_EMAIL_DOMAINS.has(host) || SHARED_SITES.has(host) || (root && rootDomain(host) !== root)) return [];
    const known = plainName(whose);
    // How an umlaut or a double name was written says nothing about a plain one.
    return known ? [{ email, host, patterns: patternsOf(known, email) }] : [];
  });
  const seen = [...new Map(theirs.map((one) => [one.email, one])).values()];
  const shown = page && (!root || rootDomain(page.host) === root) ? page : null;
  const pattern = agreed([...seen.map((one) => one.patterns), ...(shown ? [[shown.pattern]] : [])]);
  const hosts = new Set([...seen.map((one) => one.host), ...(shown ? [shown.host] : [])]);
  if (!pattern || hosts.size !== 1) return null;
  const address = emailGuesses(name, [...hosts][0]!).find((guess) => guess.pattern === pattern)!.email;
  return { address, pattern, ...(seen.length ? { count: seen.length, url: null } : { count: shown!.count, url: shown!.url }) };
}

/** "first.last", as a person reads a way of writing addresses. */
export const PATTERN_WORDS: Record<EmailPattern, string> = {
  "first.last": "first.last", flast: "first initial and last name", first: "first name only", firstlast: "firstlast", firstl: "first name and last initial", first_last: "first_last", last: "last name only",
};

// ───────────────────────────── Looking ─────────────────────────────

export type Looked = { found: FoundWay[]; pattern: PagePattern | null; /** The company's website opened. */ site: boolean };

/**
 * Look for the `wanted` ways to reach a person: on their company's own pages first, then with at most two searches for
 * what is still missing. `into` fills as it goes, so what was found before a plan ran out is kept.
 */
export async function lookForWays(person: { fullName: string; title: string }, company: { name: string; domain: string | null }, wanted: ReadonlySet<WayKind>, deps: WebDeps, into: Looked): Promise<void> {
  const has = (kind: WayKind) => !wanted.has(kind) || into.found.some((way) => way.kind === kind);
  const keep = (kind: WayKind, way: { value: string; url: string } | null) => { if (way && !has(kind)) into.found.push({ kind, ...way }); };
  const read = async (urls: readonly string[]) => (await Promise.all(urls.map((url) => deps.fetchPage(url).catch(() => null)))).filter((page): page is WebPage => Boolean(page?.text));

  const root = company.domain && (rootDomain(company.domain) ?? null);
  const home = root ? await deps.fetchPage(`https://${company.domain}/`).catch(() => null) : (await openWebsite({ name: company.name }, deps))?.home ?? null;
  // A website that moved counts only where the page it moved to is this company's too, not a seller of old domains.
  const moved = home && rootDomain(home.url);
  const site = home && moved && (!root || moved === root || ownWebsite(home, company.name)) ? moved : root;
  const domains = [...new Set([root, site].filter((domain): domain is string => Boolean(domain)))];
  into.site = Boolean(home?.text);

  const last = squeezed(person.fullName.trim().split(/\s+/).at(-1) ?? "");
  const theirPage = (link: { href: string; text: string }) => last.length > 2 && squeezed(`${new URL(link.href).pathname} ${link.text}`).includes(last);
  const links = [...new Set((home?.links ?? []).filter((link) => theirPage(link) || PEOPLE_LINKS.test(`${new URL(link.href).pathname} ${link.text}`))
    .sort((a, b) => Number(theirPage(b)) - Number(theirPage(a)) || rankLink(a) - rankLink(b)).map((link) => link.href))].slice(0, OWN_PAGES);
  let pages = [...home?.text ? [home] : [], ...await read(links)];
  const hits: SearchHit[] = [];

  const take = () => {
    const own = pages.filter((page) => rootDomain(page.url) === site);
    for (const domain of domains) { const shown = emailOf(person.fullName, pages, domain); keep("email", shown && { value: shown.quote, url: shown.url }); }
    keep("email", shortEmailOf(person, own, domains));
    const profile = profileOf(person.fullName, company.name, own, hits);
    keep("linkedin", profile && { value: profile.url, url: profile.source });
    // Every page read has a say in which number is the company's: a later one may show it for somebody's line.
    into.found = into.found.filter((way) => way.kind !== "office" && way.kind !== "phone");
    const office = officePhoneOf(own, person.fullName, company.name);
    keep("phone", phoneOf(person, own, domains, office?.value ?? null));
    keep("office", office);
    into.pattern = patternOn(pages, domains);
  };
  take();
  const search = async (query: string) => {
    deps.signal.throwIfAborted();
    const found = await deps.search(query);
    hits.push(...found);
    const urls = [...new Set(found.map((hit) => hit.url))].filter((url) => !unreadable(url) && !pages.some((page) => page.url === url)).slice(0, SEARCH_PAGES);
    pages = [...pages, ...await read(urls)];
    take();
  };
  const who = `"${person.fullName}" "${brandName(company.name)}"`;
  if (!has("email") || !has("phone")) await search(`${who} ${site ?? ""} email phone contact`);
  if (!has("linkedin")) await search(`${who} site:linkedin.com/in`);
}
