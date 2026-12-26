/**
 * An address book as its owner exports it: contact cards (.vcf, versions 2.1 to 4.0) from a phone, iCloud or a Mac, and
 * the CSV files Google Contacts and Outlook write. Runs in the browser, which is where someone picks who they sell to:
 * the importer, and so the server, only gets the people picked (contactsCsv). Pictures, birthdays, home addresses and
 * fax numbers are not read at all.
 */
import { isCards } from "./sheet-accept.ts";
import { emailCompany, toCsv } from "../../convex/lib/addEntry.ts";
import { samePhone } from "../../convex/lib/dialer/telnyx.ts";
import { unguarded } from "../../convex/lib/objects/cellFormats.ts";
import { decodeCsvWithEncoding, parseCsv } from "../../convex/lib/objects/csvImport.ts";
import { MULTI_VALUES_MAX, readsAs, type FieldDef } from "../../convex/lib/objects/registry.ts";

export type Contact = {
  /** Blank only for someone with nothing but an address. */
  name: string;
  company: string;
  title: string;
  /** Work addresses first. */
  emails: string[];
  /** Mobiles first: the first is the one to call. */
  phones: string[];
  linkedinUrl: string;
  website: string;
  note: string;
};
/** `contacts`: those with a company or a work address first, each part by name. `left`: how many hold too little to add. */
export type ContactsFile = { contacts: Contact[]; atWork: number; left: number };

/** Cards hold their pictures, so an address book of them is large. */
const CARDS_MAX = 100 * 1024 * 1024;

type Labelled = { label: string; value: string };
type Raw = { name: string; company: string; title: string; emails: string[]; phones: Labelled[]; websites: string[]; notes: string[] };

const tidy = (s: string) => s.replace(/\s+/g, " ").trim();
const fits = (type: "emails" | "phones", s: string) => s !== "" && readsAs({ fieldId: "x", apiName: "x", label: "x", type } as unknown as FieldDef, s);
const MOBILE = /mobile|cell|iphone|m[oó]vil|celular|portable|handy/i;
const FAX = /fax|pager/i;
const LINKEDIN = /linkedin\.com\/in\/[^/?#\s]+/i;

/** What a file says of one person as Canon keeps it, or null when it is not enough to add them or tell them apart. */
function contactOf(raw: Raw): Contact | null {
  const emails = [...new Set(raw.emails.map((e) => e.trim().replace(/^mailto:/i, "").toLowerCase()).filter((e) => fits("emails", e)))];
  const rank = ({ label }: Labelled) => (MOBILE.test(label) ? 0 : /work|business|company/i.test(label) ? 1 : 2);
  const numbers = raw.phones.filter((p) => !FAX.test(p.label)).sort((a, b) => rank(a) - rank(b));
  const phones: string[] = [];
  for (const { value } of numbers) {
    const number = tidy(value.normalize("NFKC").replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, "").replace(/[\u2010-\u2015]/g, "-"));
    if (fits("phones", number) && !phones.some((p) => samePhone(p, number))) phones.push(number);
  }
  const company = tidy(raw.company);
  const name = [tidy(raw.name), company].find((n) => n && !emails.includes(n.toLowerCase())) ?? "";
  const profile = raw.websites.map((w) => LINKEDIN.exec(w)?.[0]).find(Boolean);
  const website = raw.websites.map((w) => w.trim()).find((w) => w && !LINKEDIN.test(w)) ?? "";
  if (!(emails.length || (name && (phones.length || company)))) return null;
  return {
    name, company, title: tidy(raw.title), phones, website, note: raw.notes.map((n) => n.trim()).filter((n, i, all) => n && all.indexOf(n) === i).join("\n"),
    emails: [...emails].sort((a, b) => Number(!emailCompany(a)) - Number(!emailCompany(b))), linkedinUrl: profile ? `https://www.${profile}` : "",
  };
}

/** Bytes written as =C3=A9, in the set the card names, else UTF-8, else Windows'. */
function quotedPrintable(text: string, charset: string | undefined): string {
  const parts = text.split(/((?:=[0-9a-f]{2})+)/i).map((part, i) => (i % 2 ? Uint8Array.from(part.slice(1).split("="), (hex) => parseInt(hex, 16)) : new TextEncoder().encode(part)));
  const said = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) { said.set(part, at); at += part.length; }
  if (charset && !/^utf-?8$/i.test(charset)) {
    try { return new TextDecoder(charset).decode(said); } catch { /* A set the browser doesn't know. */ }
  }
  return decodeCsvWithEncoding(said.buffer).text;
}

/** `text` cut at each `mark` that no backslash is before. */
const cut = (text: string, mark: string): string[] => {
  const out = [""];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && i + 1 < text.length) out[out.length - 1] += text[i] + text[++i];
    else if (text[i] === mark) out.push("");
    else out[out.length - 1] += text[i];
  }
  return out;
};

/** Where a card's property name and its parameters end: the first colon outside quotes. */
function colonOf(line: string): number {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ":" && !quoted) return i;
  }
  return -1;
}

const READ = new Set(["VERSION", "FN", "N", "NICKNAME", "ORG", "TITLE", "ROLE", "EMAIL", "TEL", "URL", "NOTE", "KIND", "X-ADDRESSBOOKSERVER-KIND", "X-ABLABEL", "X-SOCIALPROFILE"]);
type Property = { group: string; name: string; params: string; value: string };

/** The people on a file's cards. A card that is cut short or broken is read as far as it goes, and ends where the next begins. */
export function readCards(text: string): Raw[] {
  const out: Raw[] = [];
  let card: Property[] | null = null;
  /** The property being read, folded lines joined. Null for one that isn't kept, so a picture's lines are passed over. */
  let open: string | null = null;
  /** The last line was cut in the middle of its bytes, so the next goes on with it. */
  let soft = false;
  const close = () => {
    const property = open === null ? null : propertyOf(open);
    if (property) card?.push(property);
    open = null;
    soft = false;
  };
  const end = () => {
    close();
    const person = card && personOf(card);
    if (person) out.push(person);
    card = null;
  };
  // Files put together end to end can have one card's end and the next one's beginning on a line.
  for (const line of text.replace(/^\uFEFF/, "").replace(/(END:VCARD)\uFEFF?(?=BEGIN:VCARD)/gi, "$1\n").split(/\r\n|\r|\n/)) {
    const mark = /^\s*(BEGIN|END)\s*:\s*VCARD\s*$/i.exec(line)?.[1].toUpperCase();
    if (mark) {
      end();
      if (mark === "BEGIN") card = [];
      continue;
    }
    if (!card) continue;
    if (soft) open += line;
    else if (/^[ \t]/.test(line)) { if (open !== null) open += line.slice(1); }
    else { close(); open = line; }
    if (open === null) continue;
    const said: string = open, colon = colonOf(said);
    if (colon >= 0 && !propertyOf(said)) { open = null; soft = false; continue; }
    soft = said.endsWith("=") && /quoted-printable/i.test(said.slice(0, Math.max(colon, 0)));
    if (soft) open = said.slice(0, -1);
  }
  end();
  return out;
}

/** One line of a card, unfolded, or null for one that isn't read. */
function propertyOf(line: string): Property | null {
  const colon = colonOf(line);
  const [, group = "", name = "", params = ""] = colon < 0 ? [] : /^(?:([\w-]+)\.)?([\w-]+)((?:;[\s\S]*)?)$/.exec(line.slice(0, colon).trim()) ?? [];
  return READ.has(name.toUpperCase()) ? { group: group.toLowerCase(), name: name.toUpperCase(), params, value: line.slice(colon + 1) } : null;
}

function personOf(card: Property[]): Raw | null {
  const said = card.map((p) => ({ ...p, value: /quoted-printable/i.test(p.params) ? quotedPrintable(p.value, /charset="?([\w-]+)/i.exec(p.params)?.[1]) : p.value }));
  // Version 2.1 writes a line break as bytes, so there \n is two letters.
  const old = /^\s*2/.test(card.find((p) => p.name === "VERSION")?.value ?? "");
  const plain = (text: string) => (old ? text.replace(/\\([\\;,:])/g, "$1") : text.replace(/\\([\s\S])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c)));
  const all = (...names: string[]) => said.filter((p) => names.includes(p.name) && p.value.trim());
  const first = (...names: string[]) => { const p = all(...names)[0]; return p ? plain(p.value) : ""; };
  // A group is a list of people, not one of them.
  if (/^\s*group/i.test(first("KIND", "X-ADDRESSBOOKSERVER-KIND"))) return null;
  // Apple names a value's label on a line of its own: item1.TEL, item1.X-ABLabel.
  const labelOf = (p: Property) => `${p.params} ${p.group ? said.filter((l) => l.name === "X-ABLABEL" && l.group === p.group).map((l) => l.value).join(" ") : ""}`;
  const [family = "", given = "", middle = "", , suffix = ""] = cut(all("N")[0]?.value ?? "", ";").map((part) => cut(part, ",").map(plain).join(" "));
  return {
    name: [first("FN"), [given, middle, family, suffix].filter((p) => p.trim()).join(" "), first("NICKNAME")].find((n) => n.trim()) ?? "",
    company: plain(cut(all("ORG")[0]?.value ?? "", ";")[0]), title: first("TITLE") || first("ROLE"),
    emails: all("EMAIL").map((p) => plain(p.value)),
    phones: all("TEL").map((p) => ({ label: labelOf(p), value: plain(p.value).replace(/^\s*tel:/i, "").replace(/;ext=/i, " x").replace(/;.*$/, "") })),
    websites: all("URL", "X-SOCIALPROFILE").filter((p) => p.name === "URL" || LINKEDIN.test(p.value)).map((p) => plain(p.value)), notes: all("NOTE").map((p) => plain(p.value)),
  };
}

const key = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Whether a CSV's column names are the ones Google Contacts or Outlook writes. */
function addressBook(header: readonly string[]): "google" | "outlook" | null {
  const keys = new Set(header.map(key));
  if ([...keys].some((k) => /^(?:email|phone)1value$/.test(k)) || (keys.has("fileas") && keys.has("phoneticfirstname"))) return "google";
  // Outlook writes every column it has, used or not. Another tool's list of people has a few of these names, never all.
  return ["firstname", "lastname", "company", "emailaddress", "email2address", "homephone", "businessphone", "mobilephone"].every((k) => keys.has(k)) ? "outlook" : null;
}

function readRows(records: readonly string[][], kind: "google" | "outlook"): Raw[] {
  const keys = records[0].map(key);
  return records.slice(1).flatMap((row): Raw[] => {
    if (!row.some((c) => c.trim())) return [];
    const cell = (i: number) => (i < 0 ? "" : unguarded(row[i] ?? "").trim());
    const at = (...names: string[]) => names.map((n) => cell(keys.indexOf(n))).find(Boolean) ?? "";
    const columns = (test: RegExp) => keys.flatMap((k, i) => (test.test(k) && cell(i) ? [i] : []));
    // Google puts several values with one label in one cell.
    const several = (i: number) => cell(i).split(":::").map((s) => s.trim()).filter(Boolean);
    const google = kind === "google";
    return [{
      name: [at("firstname", "givenname"), at("middlename", "additionalname"), at("lastname", "familyname"), at("suffix", "namesuffix")].filter(Boolean).join(" ") || at("name", "fileas", "nickname"),
      company: at("company", "organizationname", "organization1name"),
      // Outlook's Title is Mr or Dr.
      title: at("jobtitle", "organizationtitle", "organization1title"),
      emails: columns(google ? /^email\d+value$/ : /^email\d*address$/).flatMap(several),
      phones: columns(google ? /^phone\d+value$/ : /phone|callback/).filter((i) => !/assistant|tty|radio/.test(keys[i])).flatMap((i) => several(i).map((value) => ({ label: google ? `${cell(i - 1)}` : keys[i], value }))),
      websites: columns(google ? /^website\d+value$/ : /^(?:personal)?webpage$/).flatMap(several), notes: [at("notes")],
    }];
  });
}

/** Cards of one person, as a phone that syncs several accounts holds them: one name, and a number or address in common. */
function together(raw: readonly Raw[]): { contacts: Contact[]; left: number } {
  const out: Array<{ raw: Raw; contact: Contact }> = [];
  const named = new Map<string, typeof out>();
  let left = 0;
  for (const card of raw) {
    const c = contactOf(card);
    if (!c) { left++; continue; }
    const name = c.name.toLowerCase(), known = named.get(name) ?? [];
    const same = known.find(({ contact: o }) => c.emails.some((e) => o.emails.includes(e)) || c.phones.some((p) => o.phones.some((q) => samePhone(p, q))));
    if (!same) {
      const own = { raw: card, contact: c };
      out.push(own);
      named.set(name, [...known, own]);
      continue;
    }
    // Read as one card, so a mobile or a work address on either still goes first.
    const o = same.raw;
    same.raw = { name: o.name.trim() ? o.name : card.name, company: o.company.trim() ? o.company : card.company, title: o.title.trim() ? o.title : card.title,
      emails: [...o.emails, ...card.emails], phones: [...o.phones, ...card.phones], websites: [...o.websites, ...card.websites], notes: [...o.notes, ...card.notes] };
    same.contact = contactOf(same.raw) ?? same.contact;
  }
  return { contacts: out.map((o) => o.contact), left };
}

const worksAt = (c: Contact) => Boolean(c.company || c.emails.some(emailCompany));

/** The contacts in a file, or null for one that is no address book: the importer reads those by their columns. */
export async function readContacts(file: File): Promise<ContactsFile | null> {
  let raw: Raw[];
  if (isCards(file)) {
    if (file.size > CARDS_MAX) throw new Error(`${file.name} is too large to read here. Export it again without photos, or export fewer contacts at a time.`);
    const bytes = await file.arrayBuffer();
    const [a, b] = new Uint8Array(bytes.slice(0, 2));
    const wide = a === 0xff && b === 0xfe ? "utf-16le" : a === 0xfe && b === 0xff ? "utf-16be" : null;
    raw = readCards(wide ? new TextDecoder(wide).decode(bytes) : decodeCsvWithEncoding(bytes).text);
  } else {
    if (!/\.csv$/i.test(file.name) && file.type !== "text/csv") return null;
    const head = parseCsv(new TextDecoder().decode(await file.slice(0, 65_536).arrayBuffer()))[0] ?? [];
    const kind = addressBook(head);
    if (!kind || file.size > CARDS_MAX / 2) return null;
    raw = readRows(parseCsv(decodeCsvWithEncoding(await file.arrayBuffer()).text), kind);
  }
  const { contacts, left } = together(raw);
  if (!contacts.length) throw new Error(`${file.name} has no contacts with a name and a number, an email or a company. Export it again and choose that file.`);
  const order = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
  contacts.sort((x, y) => Number(worksAt(y)) - Number(worksAt(x)) || order.compare(x.name || x.emails[0], y.name || y.emails[0]));
  return { contacts, atWork: contacts.filter(worksAt).length, left };
}

/** Someone Canon has, by one of the addresses looked up. */
export type HeldPerson = { id: string; fullName: string; emails: readonly string[] };
/** Whether two names can be one person's: "J. Doe" and "Jane Doe" can, "Anna Doe" and "Bob Doe" at their shared address can't. */
function couldBe(a: string, b: string): boolean {
  const [x, y] = [a, b].map((n) => n.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean));
  if (!x.length || !y.length) return true;
  const [few, many] = x.length < y.length ? [x, y] : [y, x];
  return few.every((w) => many.some((m) => m === w || ((m.length === 1 || w.length === 1) && m[0] === w[0])));
}
/** The columns Canon has no field for. The importer keeps each as one. */
export const KEPT_COLUMNS: readonly string[] = ["Website", "Note"];

/**
 * The people picked, as the file the importer reviews. Someone is found by one address, so the one Canon knows them by
 * goes first. An address is one person's: one that someone earlier in the list has is left off. Someone whose address
 * Canon has under another name is left out and named in `unsure`: they can be that person or share the address, and
 * guessing would rename one or add the other twice.
 */
export function contactsCsv(picked: readonly Contact[], held: readonly HeldPerson[] = []): { csv: string; people: number; unsure: Array<{ name: string; as: string }> } {
  const holder = new Map(held.flatMap((p) => p.emails.map((e) => [e.toLowerCase(), p] as const)));
  const taken = new Set<string>();
  // "Acme" and "ACME" are one company here, and an address at a company someone else names is that company.
  const spelled = new Map<string, string>(), at = new Map<string, string>();
  for (const c of picked) if (c.company) {
    if (!spelled.has(c.company.toLowerCase())) spelled.set(c.company.toLowerCase(), c.company);
    for (const e of c.emails) { const domain = emailCompany(e); if (domain && !at.has(domain)) at.set(domain, spelled.get(c.company.toLowerCase())!); }
  }
  const unsure: Array<{ name: string; as: string }> = [];
  const rows = picked.flatMap((c) => {
    const free = c.emails.filter((e) => !taken.has(e));
    const theirs = (e: string) => { const p = holder.get(e); return p && couldBe(p.fullName, c.name); };
    // Asked of every address on the card: one another card took first still says Canon may have this person.
    const other = free.some(theirs) ? undefined : c.emails.find((e) => holder.has(e));
    if (other) { unsure.push({ name: c.name, as: holder.get(other)!.fullName || other }); return []; }
    const main = free.find(theirs) ?? free[0];
    const who = main && holder.get(main);
    const emails = main ? [main, ...free.filter((e) => e !== main && (!holder.has(e) || holder.get(e)!.id === (who && who.id)))].slice(0, MULTI_VALUES_MAX) : [];
    for (const e of emails) taken.add(e);
    const domain = c.emails.map(emailCompany).find(Boolean);
    return [{
      "Full name": c.name, Title: c.title, Company: c.company ? spelled.get(c.company.toLowerCase())! : domain ? at.get(domain) ?? domain : "",
      Email: emails[0] ?? "", "Additional emails": emails.slice(1).join(";"), Phone: c.phones[0] ?? "", "Additional phones": c.phones.slice(1, MULTI_VALUES_MAX + 1).join(";"),
      LinkedIn: c.linkedinUrl, Website: c.website, Note: c.note,
    }];
  });
  const columns = (Object.keys(rows[0] ?? {}) as Array<keyof (typeof rows)[number]>).filter((h) => h === "Full name" || rows.some((r) => r[h]));
  return { csv: toCsv([columns, ...rows.map((r) => columns.map((h) => r[h]))]), people: rows.length, unsure };
}
