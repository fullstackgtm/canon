// GENERATED from convex/lib/objects/duplicates.ts by scripts/sync-object-core.ts. Edit the source, then rerun the script.
/**
 * Duplicate candidates over the register (CP15b, docs/core-crm-parity.md).
 *
 * Pure and Node-free: the record service runs it over its register rows (a copy under src/core, see
 * scripts/sync-object-core.ts) and the in-memory fake runs the same code, so tests and the service agree.
 *
 * The keys are engine/src/dedupe.ts's (a normalized domain, a lowercased email, a lowercased name) plus the
 * ones a CRM user expects: LinkedIn URL, a company name without its legal suffix, one company's related websites
 * (us.acme.com, acme.com and acme.co.uk), and the same name at the same company. Rows that share any key are one group
 * (union-find), so A~B by email and B~C by name is one group of three. Each group carries every reason that linked it.
 */

import { nameKey } from "./companyName.ts";
import { companySite } from "./companySite.ts";

export type DuplicateObject = "account" | "contact";
export type MatchReason = "email" | "linkedin" | "domain" | "name_at_company" | "name" | "domain_family";

/** What matching reads of one register row, and what the view shows of it. */
export type DuplicateRow = {
  id: string;
  /** A company's name or a person's full name. */
  name: string;
  domain?: string | null;
  email?: string | null;
  /** A person's other emails (#299): any one of them shared with another person is a match, as the primary is. */
  otherEmails?: readonly string[] | null;
  linkedinUrl?: string | null;
  /** A contact's company (record id). */
  accountId?: string | null;
  /** One line to tell records apart: a company's industry, a person's title. */
  detail?: string | null;
};

export type DuplicateGroup = {
  /** At most `GROUP_IDS_MAX` members, the merge dialog's limit. */
  members: DuplicateRow[];
  /** How many records the group really has. */
  size: number;
  /** Every reason that linked members, with the value they share, strongest first. */
  matches: Array<{ reason: MatchReason; value: string }>;
  score: number;
};

export const GROUP_IDS_MAX = 9;
/** A key shared by more rows than this is generic ("unknown", a parked domain), never proof. */
const BUCKET_MAX = 50;

/** Strength per reason: an identifier first, a name alone last. */
export const REASON_WEIGHT: Record<MatchReason, number> = { email: 100, linkedin: 90, domain: 80, name_at_company: 70, name: 50, domain_family: 40 };

export { nameKey };

const personKey = (name: string | null | undefined) => (name ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

export function linkedinKey(url: string | null | undefined, object?: DuplicateObject): string {
  const match = /^(?:https?:\/\/)?(?:(?:www|[a-z]{2}(?:-[a-z]{2})?)\.)?linkedin\.com\/(in|pub|company|school)\/([^?#]+)/i.exec((url ?? "").trim());
  if (!match) return "";
  const type = match[1].toLowerCase();
  if (object && (type === "in" || type === "pub") !== (object === "contact")) return "";
  try {
    const path = match[2].replace(/\/+$/, "").split("/", type === "pub" ? undefined : 1)
      .map((part) => decodeURIComponent(part).normalize("NFC").toLowerCase());
    if (path.some((part) => !/^[\p{L}\p{M}\p{N}._-]+$/u.test(part) || !/[\p{L}\p{N}]/u.test(part))) return "";
    return `linkedin.com/${type}/${path.join("/")}`;
  } catch {
    return "";
  }
}

/** The name a company's site is registered under: acme.com, us.acme.com and acme.co.uk are all "acme". */
export const brandKey = (domain: string | null | undefined): string => companySite(domain)?.label ?? "";

/** What a CRM or a form writes where it has no company name. */
const NO_NAME = new Set(["unknown", "none", "n a", "na", "test", "untitled", "my site", "home", "home page", "homepage", "website"]);
const companyNameKey = (name: string | null | undefined) => { const key = nameKey(name); return NO_NAME.has(key) ? "" : key; };

const SMALL_WORDS = new Set(["a", "and", "de", "for", "in", "of", "the"]);
const joined = (s: string) => s.normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");

/** Whether a company's name and its site's name say the same: AAA MWG and aaa, IBM's full name and ibm, L'Oréal and loreal. */
function namedLike(name: string, label: string): boolean {
  const words = nameKey(name).split(" ").filter(Boolean);
  const [mine, theirs] = [joined(words.join("")), joined(label)];
  if (!mine || !theirs) return false;
  if (words.some((word) => joined(word) === theirs)) return true;
  if ((theirs.length >= 4 && mine.includes(theirs)) || (mine.length >= 4 && theirs.includes(mine))) return true;
  const initials = (list: string[]) => list.map((word) => word[0]).join("");
  return theirs.length >= 2 && (initials(words) === theirs || initials(words.filter((word) => !SMALL_WORDS.has(word))) === theirs);
}

/** The host a company's domain names; "" for none, or for a site many companies share unless it is the company's own (Google on google.com). */
export function domainKey({ name, domain }: { name: string; domain?: string | null }): string {
  const site = companySite(domain);
  return site && (site.own || namedLike(name, site.label)) ? site.host : "";
}

/**
 * The companies among those sharing a name that the name can speak for. A CRM fills a name in from whatever a website
 * shows, so a page that parked domains share names them all after itself (RealNames, on amick.com and swanson.com): with
 * three or more sites called something else, only the companies whose own site fits the name, or who have none, count.
 * A shared site (a Facebook page) is no site of their own.
 */
function sameName(rows: readonly DuplicateRow[]): DuplicateRow[][] {
  const elsewhere = new Set(rows.flatMap((r) => { const site = companySite(r.domain); return site && !site.shared && !namedLike(r.name, site.label) ? [site.label] : []; }));
  return [elsewhere.size < 3 ? [...rows] : rows.filter((r) => !elsewhere.has(brandKey(r.domain)))];
}

/**
 * One company's websites among those registered under one name (`rows`), as one or several sets. Everything on a site
 * of its own is that company's (us.acme.com, shop.acme.com). Another ending may be another company, so acme.com and
 * acme.de go together only where a company on each is called Acme; and on a site companies share, only the ones called
 * after it are its own (Google Cloud on cloud.google.com, not a clinic on sites.google.com).
 */
function relatedSites(rows: readonly DuplicateRow[]): DuplicateRow[][] {
  const roots = new Map<string, DuplicateRow[]>();
  for (const r of rows) { const { root } = companySite(r.domain)!; roots.set(root, [...(roots.get(root) ?? []), r]); }
  const called: DuplicateRow[] = [];
  const sets = [called];
  for (const on of roots.values()) {
    const { label, shared } = companySite(on[0].domain)!;
    const named = on.filter((r) => namedLike(r.name, label));
    if (shared) called.push(...named);
    else if (named.length) called.push(...on);
    else sets.push(on);
  }
  // On one host they share a domain, which is its own reason.
  return sets.filter((set) => new Set(set.map((r) => companySite(r.domain)!.host)).size > 1);
}

const emailKey = (email: string | null | undefined) => (email ?? "").trim().toLowerCase();

/** A row's keys for one reason: one, or several (a person's emails), "" for none. */
type Bucketer = {
  reason: MatchReason;
  keyOf: (r: DuplicateRow) => string | readonly string[];
  /** Which of the rows sharing a key it really links, as sets; all of them without it. */
  linked?: (rows: readonly DuplicateRow[]) => DuplicateRow[][];
};

const BUCKETERS: Record<DuplicateObject, Bucketer[]> = {
  account: [
    { reason: "linkedin", keyOf: (r) => linkedinKey(r.linkedinUrl, "account") },
    { reason: "domain", keyOf: domainKey },
    { reason: "name", keyOf: (r) => companyNameKey(r.name), linked: sameName },
    { reason: "domain_family", keyOf: (r) => brandKey(r.domain), linked: relatedSites },
  ],
  contact: [
    { reason: "email", keyOf: (r) => [...new Set([r.email, ...(r.otherEmails ?? [])].map(emailKey).filter(Boolean))] },
    { reason: "linkedin", keyOf: (r) => linkedinKey(r.linkedinUrl, "contact") },
    { reason: "name_at_company", keyOf: (r) => (r.accountId && personKey(r.name).includes(" ") ? `${personKey(r.name)}@${r.accountId}` : "") },
  ],
};

/** Candidate groups among `rows`, strongest first (ties by the smallest member id). Rows with no key match nothing. */
export function findDuplicates(object: DuplicateObject, rows: readonly DuplicateRow[]): DuplicateGroup[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    while (parent.get(x) !== root) {
      const next = parent.get(x)!;
      parent.set(x, root);
      x = next;
    }
    return root;
  };
  for (const r of rows) parent.set(r.id, r.id);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const links: Array<{ reason: MatchReason; value: string; ids: string[] }> = [];
  for (const { reason, keyOf, linked } of BUCKETERS[object]) {
    const buckets = new Map<string, DuplicateRow[]>();
    for (const r of rows) {
      const keys = keyOf(r);
      for (const key of typeof keys === "string" ? [keys] : keys) {
        if (!key) continue;
        const bucket = buckets.get(key);
        if (bucket) bucket.push(r);
        else buckets.set(key, [r]);
      }
    }
    for (const [value, bucket] of buckets) {
      if (bucket.length < 2 || bucket.length > BUCKET_MAX) continue;
      for (const set of linked ? linked(bucket) : [bucket]) {
        if (set.length < 2) continue;
        const ids = set.map((r) => r.id);
        links.push({ reason, value, ids });
        for (const id of ids.slice(1)) parent.set(find(id), find(ids[0]));
      }
    }
  }
  const groups = new Map<string, { ids: Set<string>; matches: Map<MatchReason, string> }>();
  for (const link of links) {
    const root = find(link.ids[0]);
    const g = groups.get(root) ?? { ids: new Set<string>(), matches: new Map<MatchReason, string>() };
    for (const id of link.ids) g.ids.add(id);
    // A name at a company is keyed by both; the view shows the name.
    if (!g.matches.has(link.reason)) g.matches.set(link.reason, link.reason === "name_at_company" ? link.value.slice(0, link.value.lastIndexOf("@")) : link.value);
    groups.set(root, g);
  }
  return [...groups.values()]
    .map((g) => {
      const ids = [...g.ids].sort();
      const matches = [...g.matches].map(([reason, value]) => ({ reason, value })).sort((a, b) => REASON_WEIGHT[b.reason] - REASON_WEIGHT[a.reason]);
      return {
        members: ids.slice(0, GROUP_IDS_MAX).map((id) => byId.get(id)!),
        size: ids.length,
        matches,
        score: REASON_WEIGHT[matches[0].reason] + 5 * (matches.length - 1),
      };
    })
    .sort((a, b) => b.score - a.score || (a.members[0].id < b.members[0].id ? -1 : 1));
}

/** Every pair of ids, each as `a|b` with a < b: what a dismissal stores and what a group is checked against. */
export function pairKeys(ids: readonly string[]): string[] {
  const sorted = [...ids].sort();
  const out: string[] = [];
  for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) out.push(`${sorted[i]}|${sorted[j]}`);
  return out;
}
