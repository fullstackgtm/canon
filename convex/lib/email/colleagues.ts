/**
 * The colleague an answer leads to (docs/gmail-sending.md, "Someone else at the company"): who wrote in place of the
 * person emailed, whom a reply copies in, and whom its words name. Canon keeps who they are, never what was written.
 *
 * Pure: no database access, no Node-only imports.
 */
import { FREE_EMAIL_DOMAINS } from "../../../engine/src/freeEmailDomains.ts";
import { nameFromEmail } from "../personName.ts";
import type { ReplyClass } from "./replies.ts";

/** `class` and `backOn`: what the one who wrote said, and the day they named. It is never what the person emailed said. */
export type Colleague = { how: "wrote" | "copied" | "named"; address?: string; name?: string; class?: ReplyClass; backOn?: string };
type Person = { email: string; name?: string };

/** Colleagues kept from one reply. */
const KEPT = 5;
/** More people outside the team on one email than this is a mailing, not an introduction. */
const COPIED_MAX = 10;

/** The colleague who wrote this answer in place of the person it is kept on; undefined for that person's own reply. */
export const writerOf = (reply: { colleagues?: readonly Colleague[] } | undefined): Colleague | undefined => reply?.colleagues?.find((c) => c.how === "wrote");
/** What to call them: the name the mail gave, else what their address says. */
export const colleagueName = (c: Pick<Colleague, "name" | "address">): string => c.name ?? (nameFromEmail(c.address ?? "") || c.address || "Someone");
/** One colleague on a reply: by address where there is one. */
export const sameColleague = (a: Pick<Colleague, "name" | "address">, b: Pick<Colleague, "name" | "address">) => (a.address || b.address ? a.address === b.address : a.name === b.name);

/**
 * Whose colleague `from` is, of the people that email went to: one with an address at the writer's domain, first one it
 * was addressed to, unless that is a personal mail provider's. Else the only person on it, if nobody else outside the team (`ours`) was, in Canon or not. Otherwise
 * nobody: it can't be told.
 */
export function answeredFor<P extends { addresses: readonly string[] }>(people: readonly P[], email: { on: readonly string[]; others: boolean }, ours: (address: string) => boolean, from: string): P | undefined {
  const at = from.split("@")[1];
  const near = (address: string) => !FREE_EMAIL_DOMAINS.has(at) && address.split("@")[1] === at;
  const others = email.others || email.on.some((a) => !ours(a) && !people.some((p) => p.addresses.includes(a)));
  return people.find((p) => p.addresses.some(near)) ?? (people.length === 1 && !others ? people[0] : undefined);
}

/** A name as a person says it: "Doe, Jane" is how some directories write Jane Doe. */
export const spokenName = (name: string) => name.replace(/^["'\s]+|["'\s]+$/g, "")
  // "Jane Doe, CFO" is no directory name.
  .replace(/^(\S+ .*\S),\s*(?:[A-Z]{2,5}|[JS]r\.?|II+)$/, "$1").replace(/^([^,()]+),\s*([^,()]+)$/, "$2 $1").replace(/\s+/g, " ").trim().slice(0, 120);
/** The name a mail gives someone, where it gives one. */
export const nameOf = (given: string | undefined): { name?: string } => { const name = spokenName(given ?? ""); return name ? { name } : {}; };
const words = (s: string) => s.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length > 1);
/** Whether an address or a name could be the person of this name. */
const fits = (name: string, p: { address?: string; name?: string }) => {
  const theirs = [...words(p.name ?? ""), ...words((p.address ?? "").split("@")[0])];
  return words(name).some((w) => theirs.some((t) => t === w || (p.address !== undefined && w.length > 3 && t.includes(w))));
};
/** Whether a name is the writer's own, or an address made of it. Sharing a surname is not enough. */
const isWriter = (writer: string, p: { address?: string; name?: string }) => {
  const own = words(writer), first = own[0] ?? "", last = own.at(-1) ?? "";
  if (!own.length) return false;
  if (p.name !== undefined) return words(p.name).length > 0 && words(p.name).every((w) => own.includes(w));
  const local = p.address!.split("@")[0].toLowerCase().replace(/[^\p{L}]+/gu, "");
  return [...own, own.join(""), first + last, last + first, first.charAt(0) + last, first + last.charAt(0), last + first.charAt(0)].includes(local);
};

/** Words that point to someone else, for asking the model who, and for a stop that still says whom to write to. */
const REFERS = /\b(colleagues?|co-?workers?|(reach out|speak|talk|write|turn) (to|with)|get in touch with|(please|better|best|should|can|could|to) (contact|ask|email)|in charge of|responsible for|(handles?|leads?|runs?|owns?|manages?|looks? after) (this|that|our|these|it)|(right|better|best) (person|contact)|cc'?(ed|ing)?|copy(ing)?|copied|loop(ing|ed)? in|adding|forward(ed|ing)?|no longer (with|at)|has left|took over|taken over|taking over|successor|my (boss|manager|assistant))\b/i;
export const refersOn = (text: string): boolean => REFERS.test(text);

const ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** Second-level endings, as in example.com.au, which name no company. */
const ENDINGS = new Set(["com", "net", "org", "gov", "edu"]);
const companyWords = (address: string) => address.split("@")[1].split(".").slice(0, -1).filter((w) => w.length > 2 && !ENDINGS.has(w));
/** Whether two addresses read as one company's: acme.com, mail.acme.com and acme.co.uk do. */
const sameCompany = (a: string, b: string) => a.split("@")[1] === b.split("@")[1] || companyWords(a).some((w) => companyWords(b).includes(w));

/**
 * The colleagues a person's own reply leads to: whom it copies in, and whose address or name its text gives. `known`:
 * addresses that are no news (the inbox, the writer's own, whoever was on the email it answers). `own`: the writer's
 * addresses; one at another company is a partner or an agency, whom the step would add at the wrong company. `named`: whom the
 * model read in it, which counts only as far as the text itself says it.
 */
export function colleaguesIn(mail: { from: Person; own?: readonly string[]; recipients: readonly Person[]; body: string }, known: (address: string) => boolean, named: { name: string; address: string } | null, stop: boolean): Colleague[] {
  if (stop && !refersOn(mail.body)) return [];
  const own = [mail.from.email, ...mail.own ?? []];
  const news = (address: string) => address !== mail.from.email && !known(address) && own.some((a) => sameCompany(a, address));
  const copied = mail.recipients.filter((p) => news(p.email));
  const out: Colleague[] = copied.length > COPIED_MAX ? [] : copied.map((p) => ({ how: "copied", address: p.email, ...nameOf(p.name) }));
  for (const [found] of mail.body.matchAll(ADDRESS)) {
    const address = found.toLowerCase();
    // A shared mailbox is nobody, and a signature often has the writer's other address.
    if (!news(address) || out.some((c) => c.address === address) || !nameFromEmail(address) || (mail.from.name && isWriter(mail.from.name, { address }))) continue;
    out.push({ how: "named", address });
  }
  const name = named && spokenName(named.name);
  const theirs = named?.address.trim().toLowerCase();
  // Named with an address that was left out above: they are left out with it.
  const leftOut = Boolean(theirs && mail.body.toLowerCase().includes(theirs) && !out.some((c) => c.address === theirs));
  if (name && !leftOut && mail.body.toLowerCase().includes(named.name.trim().toLowerCase()) && !isWriter(mail.from.name ?? nameFromEmail(mail.from.email) ?? "", { name })) {
    const at = out.find((c) => c.address === theirs) ?? out.find((c) => fits(name, c));
    if (at) at.name ??= name;
    else out.push({ how: "named", name });
  }
  return out.slice(0, KEPT);
}
