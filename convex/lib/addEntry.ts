/**
 * What someone typed or pasted into the Add box, read from its text alone: companies (a domain, a company page or a
 * name per line), people (a name, an email or a LinkedIn profile per line), or a CSV with a header row, which the
 * importer maps. Pure and Node-free (the UI imports it); what the CRM and the shared index know is addRecords.lookup.
 */
import { cells, DOMAIN_RE, type NamedAccount } from "./addRecords.ts";
import { autoMap, parseCsv } from "./objects/csvImport.ts";
import { domainFamily, nameKey } from "./objects/duplicates.ts";
import { resolveObjectDef, STANDARD_OBJECTS } from "./objects/registry.ts";
import { normDomain } from "./peopleSources.ts";
import { FREE_MAIL } from "./workspaceDomain.ts";

/** `company` is a domain where the line has one, its email's included, else the name as written. */
export type PersonDraft = {
  fullName?: string;
  /** The name was read from the email or profile address, so it never replaces one the CRM has. */
  nameGuessed?: boolean;
  email?: string;
  linkedinUrl?: string;
  phone?: string;
  title?: string;
  company?: string;
  /** The employer as written, where `company` is the email's domain in its place. */
  employer?: string;
};

export type Entry =
  | { kind: "empty" }
  /** `names`: companies given without a domain. `unread`: lines that name nothing of this kind. */
  | { kind: "companies"; accounts: NamedAccount[]; names: string[]; unread: string[] }
  | { kind: "people"; people: PersonDraft[]; unread: string[] }
  | { kind: "csv"; rows: number };

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const PROFILE = /linkedin\.com\/in\/([^/?#\s]+)/i;
const COMPANY_PAGE = /linkedin\.com\/company\/([^/?#\s]+)/i;
/** A number to call, on its own or after a name: at least seven digits, so a year or a count is not one. */
const NUMBER = /^(.*?)(?:^|[\s:])((?:\+|00)?\(?\d[\d\s().-]{5,}\d(?:\s*(?:x|ext\.?)\s*\d{1,6})?)$/iu;
const CALL_LABEL = /\s*\b(?:tel|telephone|phone|mobile|mob|cell|direct|office|work)\b[.:]?\s*$/i;
const DATE = /^\d{4}[-.]\d{1,2}[-.]\d{1,2}$|^\d{1,2}[-.]\d{1,2}[-.]\d{4}$/;
/** A cell as the words in it and the number it ends with. */
function numbered(part: string): { words: string; phone?: string } {
  const [, words, phone] = NUMBER.exec(part.replace(/^tel:/i, "")) ?? [];
  if (!phone || phone.replace(/\D/g, "").length < 7 || DATE.test(phone)) return { words: part };
  return { words: words.replace(CALL_LABEL, "").replace(/[\s:–-]+$/, ""), phone: phone.trim() };
}
/** Mailboxes that name a team, not a person. */
const SHARED_MAILBOX = new Set(["info", "sales", "support", "hello", "contact", "admin", "team", "office", "help", "billing", "marketing"]);

const title = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const slugWords = (slug: string) => slug.split(/[._\-+]+/).filter(Boolean);
/** A person's name from an address: a part with a digit in it ("jane.doe2", "jane-doe-8a1b") is no part of the name. */
const personName = (slug: string) => slugWords(slug).filter((w) => !/\d/.test(w)).map(title).join(" ");
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** The company an email's address names: none for a personal mailbox, or an address still being typed. */
export function emailCompany(email: string): string | undefined {
  const domain = normDomain(email.slice(email.lastIndexOf("@") + 1));
  return EMAIL.test(email) && DOMAIN_RE.test(domain) && !FREE_MAIL.has(domain) ? domain : undefined;
}

export function nameFromEmail(email: string): string | undefined {
  const box = email.slice(0, email.indexOf("@")).toLowerCase();
  return SHARED_MAILBOX.has(box) ? undefined : personName(box) || undefined;
}

const IDENTITY = new Set(["name", "domain", "fullName", "email", "company", "linkedinUrl"]);
const DEFS = (["account", "contact"] as const).map((object) => [object, resolveObjectDef(STANDARD_OBJECTS[object])] as const);

/**
 * Whether a row names columns: the importer knows more of them as a record's name or address than look like a website.
 * "LinkedIn, linkedin.com" is a company, and "Account.Name, Domain, custom.tier" are columns.
 */
const isHeader = (row: readonly string[]) => !row.some((cell) => EMAIL.test(cell)) && DEFS.some(([object, def]) => {
  const columns = autoMap(object, def, row);
  return columns.filter((field) => field !== null && IDENTITY.has(field)).length > row.filter((cell, i) => columns[i] === null && DOMAIN_RE.test(normDomain(cell))).length;
});

const ADDRESS = /[^\s,;<>"]+@[^\s,;<>"]+/g;
const AFTER_ADDRESS = /(?<=@[^\s,;<>"]+>?)\s*[,;\t]\s*/;

/** One record per line, except a copied "To" field, which is one per address, and a line of nothing but websites, which is one each. */
function splitLine(raw: string): string[] {
  const parts = cells(raw).filter(Boolean);
  if ((raw.match(ADDRESS)?.length ?? 0) > 1 && (raw.includes("<") || parts.every((p) => EMAIL.test(p)))) return raw.split(AFTER_ADDRESS).filter(Boolean);
  return parts.length > 1 && parts.every((p) => DOMAIN_RE.test(normDomain(p))) ? parts : [raw];
}

type Line = { raw: string; domain?: string; email?: string; profile?: string; phone?: string; startsWithCompany: boolean; words: string[] };

/** "Doe, Jane <jane@acme.com>" as its name and its address, else null. */
function named(text: string): string[] | null {
  const m = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/.exec(text);
  return m && [m[1].replace(/^"|"$/g, ""), m[2]];
}

function readLine(raw: string): Line {
  const line: Line = { raw, startsWithCompany: false, words: [] };
  const parts = (named(raw) ?? cells(raw).flatMap((cell) => named(cell) ?? [cell])).filter((part) => /[\p{L}\p{N}]/u.test(part));
  parts.forEach((whole, i) => {
    const { words: part, phone } = numbered(whole);
    if (phone) line.phone ??= phone;
    if (!part) return;
    const domain = normDomain(part);
    const email = part.replace(/^mailto:/i, "");
    // The first address of a kind is the line's: a second one is never read as a name or a title.
    if (EMAIL.test(email)) line.email ??= email.toLowerCase();
    else if (PROFILE.test(part)) line.profile ??= `https://www.linkedin.com/in/${PROFILE.exec(part)![1]}`;
    else if (COMPANY_PAGE.test(part)) {
      line.words.push(slugWords(decode(COMPANY_PAGE.exec(part)![1])).map(title).join(" "));
      line.startsWithCompany ||= i === 0;
    } else if (DOMAIN_RE.test(domain) && domain !== "linkedin.com") {
      line.domain ??= domain;
      line.startsWithCompany ||= i === 0;
    } else line.words.push(part);
  });
  return line;
}

/**
 * The company a person's line puts them at: a domain where it has one, as a name may be several companies or none Canon
 * has. An email somewhere else (a contractor's, a parent company's) never overrules the employer the line names.
 */
function employerOf({ words: [, , employer], domain, email }: Line): string | undefined {
  const mail = email ? emailCompany(email) : undefined;
  const spelled = !employer || (mail && nameKey(employer).replace(/ /g, "") === domainFamily(mail));
  return domain ?? (spelled ? mail : employer);
}

function readCompanies(lines: Line[]): Entry {
  const byDomain = new Map<string, NamedAccount>();
  const names = new Set<string>();
  const unread: string[] = [];
  for (const line of lines) {
    const person = Boolean(line.email || line.profile);
    const at = person ? employerOf(line) : line.domain;
    const domain = at && DOMAIN_RE.test(at) ? at : undefined;
    // A person's line starts with their own name, which is never their company's.
    const name = (person ? (domain ? undefined : at) : line.words[0])?.slice(0, 120);
    if (domain) {
      const prior = byDomain.get(domain);
      if (!prior) byDomain.set(domain, { domain, ...(name ? { name } : {}) });
      else if (!prior.name && name) prior.name = name;
    } else if (name) names.add(name);
    else unread.push(line.raw.slice(0, 80));
  }
  return { kind: "companies", accounts: [...byDomain.values()], names: [...names], unread };
}

function readPerson(line: Line): PersonDraft {
  const [given, jobTitle] = line.words;
  const guess = given ? undefined : (line.email && nameFromEmail(line.email)) || (line.profile && personName(decode(line.profile.split("/in/")[1])));
  const company = employerOf(line);
  const employer = line.words[2];
  return {
    ...(given ? { fullName: given.slice(0, 120) } : guess ? { fullName: guess, nameGuessed: true } : {}),
    ...(line.email ? { email: line.email } : {}),
    ...(line.profile ? { linkedinUrl: line.profile } : {}),
    ...(line.phone ? { phone: line.phone } : {}),
    ...(jobTitle ? { title: jobTitle } : {}),
    ...(company ? { company } : {}),
    ...(employer && !line.domain && company !== employer ? { employer } : {}),
  };
}

/**
 * The box's text, as the dialog it is in reads it: Add companies reads a person's line as their company, and Add
 * people reads a list of nothing but companies as the places to find people.
 */
export function readEntry(text: string, object: "account" | "contact"): Entry {
  const written = text.split(/\r?\n/).filter((l) => l.trim());
  if (!written.length) return { kind: "empty" };
  // Read before trimming: a column with no name still is one.
  const header = parseCsv(written[0])[0] ?? [];
  const raw = written.map((l) => l.trim());
  // LinkedIn is also a company: on its own it heads only a list of its pages.
  const headed = raw.length > 1 && isHeader(header) && !(/^linkedin$/i.test(raw[0]) && !/linkedin\.com\//i.test(raw[1]));
  if (headed && header.length > 1) return { kind: "csv", rows: parseCsv(text).filter((row) => row.some((cell) => cell.trim())).length - 1 };
  // One headed column is a list with a title on it.
  const lines = (headed ? raw.slice(1) : raw).flatMap(splitLine).map(readLine).filter((line, i, all) => {
    // A number on a line of its own belongs to whoever the line above names.
    const above = all[i - 1];
    if (!line.phone || line.words.length || line.email || line.profile || line.domain || !above || above.phone || !(above.words.length || above.email || above.profile)) return true;
    above.phone = line.phone;
    return false;
  });
  const isCompany = (l: Line) => l.startsWithCompany && !l.email && !l.profile;
  if (object === "account" || lines.every(isCompany)) return readCompanies(lines);
  const isPerson = (l: Line) => !isCompany(l) && Boolean(l.words.length || l.email || l.profile || l.phone);
  const people = new Map<string, PersonDraft>();
  for (const line of lines.filter(isPerson)) {
    const person = readPerson(line);
    const key = person.email ?? (person.linkedinUrl ?? line.raw).toLowerCase();
    const prior = people.get(key);
    // Lines about one person add up: the first to give a value keeps it, and a written name beats a guessed one.
    const written = [prior, person].find((p) => p?.fullName && !p.nameGuessed)?.fullName;
    const { nameGuessed, ...rest } = { ...person, ...prior };
    people.set(key, { ...rest, ...(written ? { fullName: written } : nameGuessed ? { nameGuessed } : {}) });
  }
  return { kind: "people", people: [...people.values()], unread: lines.filter((l) => !isPerson(l)).map((l) => l.raw.slice(0, 80)) };
}

const csvCell = (v: string | undefined) => (v && /[",;\t\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v ?? "");
/** Rows as a file the importer reads back cell for cell. For a person's spreadsheet use src/lib/csv-export.ts, which guards formulas. */
export const toCsv = (rows: ReadonlyArray<ReadonlyArray<string | undefined>>, comma = ",") => rows.map((r) => r.map(csvCell).join(comma)).join("\n");

/** A pasted list of people as the file the importer reviews. `isNew` false or unknown leaves a guessed name out: an import writes the cells it has. */
export function peopleCsv(people: readonly PersonDraft[], isNew: (p: PersonDraft) => boolean): string {
  const phones = people.some((p) => p.phone);
  return toCsv([["Full name", "Email", "Title", "LinkedIn", "Company", ...(phones ? ["Phone"] : [])],
    ...people.map((p) => [p.nameGuessed && !isNew(p) ? undefined : p.fullName, p.email, p.title, p.linkedinUrl, p.company, ...(phones ? [p.phone] : [])])]);
}

/** Named companies as text parseAccountList reads back, or as the importer's file. */
export function companiesText(accounts: readonly NamedAccount[]): string {
  return toCsv(accounts.map((a) => (a.name ? [a.domain, a.name] : [a.domain])), ", ");
}
export function companiesCsv(accounts: readonly NamedAccount[]): string {
  return toCsv([["Name", "Domain"], ...accounts.map((a) => [a.name, a.domain])]);
}
