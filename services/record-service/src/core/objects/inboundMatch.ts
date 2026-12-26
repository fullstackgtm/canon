// GENERATED from convex/lib/objects/inboundMatch.ts by scripts/sync-object-core.ts. Edit the source, then rerun the script.
import { companySite } from "./companySite.ts";
import { nameKey } from "./companyName.ts";
import { domainOfEmail } from "./leadConversion.ts";
import { inboundMatchInput, type InboundMatchInput } from "../kernel/inboundMatchInput.ts";

export type MatchCompany = { id: string; name: string; domain?: string | null; ownerId?: string | null };
export type MatchPerson = { id: string; email?: string | null; additionalEmails?: readonly string[] | null; accountId?: string | null; ownerId?: string | null };
export type MatchLead = { id: string; email?: string | null };
export type MatchCandidate = { object: "company" | "person" | "lead"; id: string; reason: "email" | "domain" | "domain_family" | "name"; ownerId?: string };
export type InboundMatch =
  | { by: "none" | "ambiguous"; candidates: MatchCandidate[] }
  | { by: "email"; personId: string; personOwner?: string; companyId?: string; accountOwner?: string; candidates: MatchCandidate[] }
  | { by: "email"; leadId: string; candidates: MatchCandidate[] }
  | { by: "domain" | "domain_family"; companyId: string; accountOwner?: string; candidates: MatchCandidate[] };

export const MATCH_SCAN_MAX = 50_000;
export const MATCH_CANDIDATES_MAX = 50;

/** The duplicate keys decide identity; a company name alone is only a review candidate. */
export function matchInbound(input: InboundMatchInput, companies: readonly MatchCompany[], people: readonly MatchPerson[], leads: readonly MatchLead[]): InboundMatch {
  const { email, companyName } = inboundMatchInput(input);
  if ([companies, people, leads].some((rows) => rows.length > MATCH_SCAN_MAX)) throw new Error("Inbound matching exceeds its record limit.");
  const candidates = (rows: MatchCandidate[]) => {
    if (rows.length > MATCH_CANDIDATES_MAX) throw new Error("Inbound matching has too many candidates to decide safely.");
    return rows.sort((a, b) => a.object.localeCompare(b.object) || a.id.localeCompare(b.id));
  };
  const sameEmail = (raw: string | null | undefined) => raw?.trim().toLowerCase() === email;
  const contacts = people.filter((p) => [p.email, ...(p.additionalEmails ?? [])].some(sameEmail));
  const matchingLeads = leads.filter((l) => sameEmail(l.email));
  const exact = candidates([
    ...contacts.map((p): MatchCandidate => ({ object: "person", id: p.id, reason: "email", ...(p.ownerId ? { ownerId: p.ownerId } : {}) })),
    ...matchingLeads.map((l): MatchCandidate => ({ object: "lead", id: l.id, reason: "email" })),
  ]);
  if (exact.length > 1) return { by: "ambiguous", candidates: exact };
  if (contacts.length === 1) {
    const person = contacts[0];
    const company = companies.find((c) => c.id === person.accountId);
    return { by: "email", personId: person.id, ...(person.ownerId ? { personOwner: person.ownerId } : {}), ...(company ? { companyId: company.id, ...(company.ownerId ? { accountOwner: company.ownerId } : {}) } : {}), candidates: exact };
  }
  if (matchingLeads.length === 1) return { by: "email", leadId: matchingLeads[0].id, candidates: exact };
  const domain = domainOfEmail(email);
  const site = companySite(domain);
  if (site) {
    // Whoever writes from a shop's own address on Shopify is not at Shopify.
    const reasons = site.shared && site.own ? (["domain"] as const) : (["domain", "domain_family"] as const);
    for (const reason of reasons) {
      const matches = companies.filter((c) => {
        const theirs = companySite(c.domain);
        if (reason === "domain") return theirs?.host === site.host;
        // Someone at Google is not at a clinic whose page is on sites.google.com.
        return theirs?.label === site.label && !(theirs.shared && theirs.host !== theirs.root);
      });
      const found = candidates(matches.map((c) => ({ object: "company", id: c.id, reason, ...(c.ownerId ? { ownerId: c.ownerId } : {}) })));
      if (matches.length > 1) return { by: "ambiguous", candidates: found };
      if (matches.length === 1) {
        const company = matches[0];
        return { by: reason, companyId: company.id, ...(company.ownerId ? { accountOwner: company.ownerId } : {}), candidates: found };
      }
    }
  }
  const name = nameKey(companyName);
  return { by: "none", candidates: candidates(name ? companies.filter((c) => nameKey(c.name) === name).map((c) => ({ object: "company", id: c.id, reason: "name", ...(c.ownerId ? { ownerId: c.ownerId } : {}) })) : []) };
}
