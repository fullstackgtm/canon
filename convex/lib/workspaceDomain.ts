import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { FREE_EMAIL_DOMAINS, MAILBOX_ONLY_DOMAINS } from "../../engine/src/freeEmailDomains.ts";
import { normalizeDomain } from "./publicDomain.ts";

/**
 * The workspace's own company domain: what suggested ICPs and audiences start
 * from. A stored value (typed in Settings, or saved from signup research) wins;
 * otherwise the claimed signup research, then the signed-in user's work email.
 */
export type DomainSource = "manual" | "research" | "email";
export type WorkspaceDomain = { domain: string; source: DomainSource; stored: boolean };

export { SHARED_SITES } from "./objects/sharedSites.ts";

function publicHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    // normalizeDomain strips one "www.": strip them all, then check again, so a saved value reads back the same.
    return normalizeDomain(normalizeDomain(raw).replace(/^(www\.)+/, ""));
  } catch {
    return null;
  }
}

/** A public company domain, or null for anything normalizeDomain refuses or a personal mail provider's. */
export function companyDomain(raw: string | null | undefined): string | null {
  const host = publicHost(raw);
  return host && !FREE_EMAIL_DOMAINS.has(host) ? host : null;
}

/**
 * The website a person gives as their company's. Unlike one read from an address it may be a provider's, as for someone
 * who works at GMX; an email address typed in its place, or a plain mailbox like gmail.com, is no website.
 */
export function typedWebsite(raw: string): string | null {
  if (raw.includes("@")) return companyDomain(raw);
  const host = publicHost(raw);
  return host && !MAILBOX_ONLY_DOMAINS.has(host) ? host : null;
}

/** The domain of a work email (null for personal mail or a malformed address). */
export function emailDomain(email: string | null | undefined): string | null {
  const at = email?.lastIndexOf("@") ?? -1;
  return at > 0 ? companyDomain(email!.slice(at + 1)) : null;
}

/** A mail provider's domain saved as a guess, before Canon knew that provider, counts as none: the website is asked for. */
export function resolveWorkspaceDomain(input: {
  stored?: { domain?: string; domainSource?: DomainSource };
  researchDomain?: string | null;
  email?: string | null;
}): WorkspaceDomain | null {
  const { domain, domainSource: source = "manual" } = input.stored ?? {};
  const stored = domain ? (source === "manual" ? typedWebsite(domain) : companyDomain(domain)) : null;
  if (stored) return { domain: stored, source, stored: true };
  const research = companyDomain(input.researchDomain);
  if (research) return { domain: research, source: "research", stored: false };
  const mail = emailDomain(input.email);
  return mail ? { domain: mail, source: "email", stored: false } : null;
}

/** The workspace's domain as this person would start from it; the signup research is read only when none is saved. */
export async function workspaceDomainOf(ctx: QueryCtx, orgId: Id<"organizations">, org: Doc<"organizations"> | null, email: string | undefined): Promise<WorkspaceDomain | null> {
  const stored = resolveWorkspaceDomain({ stored: org ?? undefined });
  if (stored) return stored;
  const session = await ctx.db.query("researchSessions").withIndex("by_claimedByOrgId", (q) => q.eq("claimedByOrgId", orgId)).order("desc").first();
  return resolveWorkspaceDomain({ researchDomain: session?.domain, email });
}

/** Whether the signup research is not about this workspace: someone gave another website since, or it read a mail provider's nobody confirmed. */
export const researchIsOff = (own: WorkspaceDomain | null, researched: string): boolean =>
  own?.source === "manual" ? own.domain !== publicHost(researched) : !companyDomain(researched);
