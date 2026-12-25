/** Who a recorded call was with, among the records Canon has: by address for every call, and by name for a transcript, whose speakers have no address. */
import type { Id } from "../../_generated/dataModel";
import type { RegisterListRow } from "../objects/listSpec";
import type { RecordClient } from "../recordClient";
import { foldText } from "../../../modules/kernel/evidence.ts";
import { FREE_EMAIL_DOMAINS } from "../../../engine/src/freeEmailDomains.ts";
import { domainOfEmail } from "./granola.ts";
import { namesNobody, type PastedSpeaker } from "./pastedCall.ts";
import { isOurSide, type Team } from "./suggestions.ts";

/** People and companies a call is matched against, at most. */
const MATCH_MAX = 50;
type Company = { id: string; domain?: string };

/** The people with these addresses and the companies with these domains (or theirs), as `client` sees them. */
export async function recordsByAddress(client: RecordClient, orgId: Id<"organizations">, emails: readonly string[], domains: readonly string[]): Promise<{ contacts: RegisterListRow[]; companies: Company[] }> {
  const [contacts, companies] = await Promise.all([
    emails.length ? client.listRegister(orgId, "contact", { filter: [{ field: "email", op: "in", value: emails.slice(0, MATCH_MAX) }], limit: MATCH_MAX }) : null,
    domains.length ? client.listRegister(orgId, "account", { filter: [{ field: "domain", op: "in", value: domains.slice(0, MATCH_MAX) }], limit: MATCH_MAX }) : null,
  ]);
  const byId = new Map<string, Company>();
  for (const r of companies?.rows ?? []) byId.set(r.id, { id: r.id, ...(typeof r.values.domain === "string" && r.values.domain ? { domain: r.values.domain } : {}) });
  for (const r of contacts?.rows ?? []) if (r.accountId && !byId.has(r.accountId)) byId.set(r.accountId, { id: r.accountId });
  return { contacts: contacts?.rows ?? [], companies: [...byId.values()] };
}

/** A person on record a name or address in the text may be. */
export type OnRecord = { id: string; name: string; title: string | null; email: string | null; accountId: string | null };
/** Someone on the call. `choices`: people on record with that very name, when more than one has it. */
export type Placed = { name: string | null; email: string | null; ours: boolean; contact: OnRecord | null; choices: OnRecord[] };

const words = (name: string) => foldText(name).split(" ").filter(Boolean);
/** "Dana" for Dana Reyes: a first name alone, or the same name whole. */
const sameName = (said: string, name: string) => foldText(said) === foldText(name);
const shortFor = (said: string, name: string) => words(said).length === 1 && words(name)[0] === words(said)[0];

/**
 * Place everyone the text names or addresses: our side by the workspace's members and team, the rest by address, by a
 * whole name only one visible person has, or by a first name among `near`, the people of the record the call was brought
 * in from. A name several people have is asked about, never guessed.
 */
export function placePeople(a: {
  speakers: readonly PastedSpeaker[]; emails: readonly string[];
  me: { name: string; email: string }; members: ReadonlyArray<{ name: string; email: string }>; team: Team;
  known: readonly OnRecord[]; near: readonly OnRecord[];
}): Placed[] {
  const all = [...new Map([...a.near, ...a.known].map((p) => [p.id, p])).values()];
  const people: PastedSpeaker[] = [...a.speakers.filter((s) => !namesNobody(s.name))];
  const place = (name: string | null, email: string | null): Placed => {
    const contact = email ? all.find((p) => p.email?.toLowerCase() === email.toLowerCase()) ?? null : null;
    if (contact) return { name: name ?? contact.name, email, ours: false, contact, choices: [] };
    const member = (email ? isOurSide(a.team, email) : false)
      || (name !== null && (a.members.some((m) => sameName(name, m.name)) || sameName(name, a.me.name)));
    if (member) return { name, email, ours: true, contact: null, choices: [] };
    const named = name === null || email ? [] : all.filter((p) => sameName(name, p.name));
    const short = named.length || name === null || email ? [] : a.near.filter((p) => shortFor(name, p.name));
    const fits = named.length ? named : short;
    if (fits.length === 1) return { name, email: fits[0]!.email, ours: false, contact: fits[0]!, choices: [] };
    // Nobody on record: a first name that is ours alone.
    const ours = !fits.length && name !== null && !email && [a.me, ...a.members].some((m) => shortFor(name, m.name));
    return { name, email, ours, contact: null, choices: fits };
  };
  const placed = [...people.map((p) => place(p.name, p.email)), ...a.emails.map((e) => place(null, e))];
  // An address in the text and a speaker who turn out to be one person are one person.
  const seen = new Set<string>();
  return placed.filter((p) => { const key = p.contact?.id; if (!key) return true; if (seen.has(key)) return false; seen.add(key); return true; });
}

/** The other side's company domains on a call. */
export const domainsOf = (people: readonly Placed[]): string[] =>
  [...new Set(people.filter((p) => !p.ours && p.email).map((p) => domainOfEmail(p.email!)).filter((d) => !FREE_EMAIL_DOMAINS.has(d)))];
