import { normalizeDomain } from "./researchPipeline.ts";

/**
 * The workspace's own company domain: what suggested ICPs and audiences start
 * from. A stored value (typed in Settings, or saved from signup research) wins;
 * otherwise the claimed signup research, then the signed-in user's work email.
 */
export type DomainSource = "manual" | "research" | "email";
export type WorkspaceDomain = { domain: string; source: DomainSource; stored: boolean };

export const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com",
]);

/** Hosting and directory pages do not identify the employer that owns a website. */
export const SHARED_SITES = new Set([
  "linkedin.com", "facebook.com", "fb.com", "instagram.com", "x.com", "twitter.com", "threads.net",
  "youtube.com", "youtu.be", "tiktok.com", "linktr.ee", "linktree.com", "google.com", "goo.gl", "github.com",
  "medium.com", "notion.so", "notion.site", "crunchbase.com", "wikipedia.org", "glassdoor.com", "indeed.com",
  "greenhouse.io", "lever.co", "ashbyhq.com", "smartrecruiters.com", "workable.com", "wixsite.com",
  "squarespace.com", "wellfound.com", "angel.co", "lnkd.in", "t.co", "tinyurl.com", "about.me", "beehiiv.com",
  "weebly.com", "opencorporates.com",
  "wordpress.com", "blogspot.com", "substack.com", "reddit.com", "pinterest.com", "bit.ly",
]);

/** A public company domain, or null for anything normalizeDomain refuses or a free-mail host. */
export function companyDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    // normalizeDomain strips one "www.": strip them all, then check again, so a saved value reads back the same.
    const host = normalizeDomain(normalizeDomain(raw).replace(/^(www\.)+/, ""));
    return FREE_MAIL.has(host) ? null : host;
  } catch {
    return null;
  }
}

/** The domain of a work email (null for free mail or a malformed address). */
export function emailDomain(email: string | null | undefined): string | null {
  const at = email?.lastIndexOf("@") ?? -1;
  return at > 0 ? companyDomain(email!.slice(at + 1)) : null;
}

export function resolveWorkspaceDomain(input: {
  stored?: { domain?: string; domainSource?: DomainSource };
  researchDomain?: string | null;
  email?: string | null;
}): WorkspaceDomain | null {
  const stored = companyDomain(input.stored?.domain);
  if (stored) return { domain: stored, source: input.stored?.domainSource ?? "manual", stored: true };
  const research = companyDomain(input.researchDomain);
  if (research) return { domain: research, source: "research", stored: false };
  const mail = emailDomain(input.email);
  return mail ? { domain: mail, source: "email", stored: false } : null;
}
