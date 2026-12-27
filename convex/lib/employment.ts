import { parse } from "tldts";
import { v } from "convex/values";
import { FREE_EMAIL_DOMAINS } from "../../engine/src/freeEmailDomains.ts";
import { SHARED_SITES } from "./workspaceDomain.ts";

export const employmentResult = v.union(
  v.object({ kind: v.literal("listed") }),
  v.object({ kind: v.literal("unclear") }),
  v.object({ kind: v.literal("moved"), company: v.string(), domain: v.string(), title: v.union(v.string(), v.null()), month: v.string() }),
);
export type EmploymentResult = typeof employmentResult.type;
export type EmploymentPage = { leads: Record<string, unknown>[]; total?: number };
export const ROW_LIMIT = 50;

const text = (s: unknown) => typeof s === "string" ? s.trim() : "";
export function personProfile(raw: unknown) {
  const slug = text(raw).match(/^(?:https?:\/\/)?(?:(?:www|[a-z]{2})\.)?linkedin\.com\/in\/([\p{L}\p{N}._%-]+)\/?(?:[?#].*)?$/iu)?.[1];
  if (!slug) return null;
  try {
    const id = decodeURIComponent(slug).normalize().toLowerCase();
    return /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(id) ? id : null;
  } catch { return null; }
}

export const domainLabel = (domain: string) => parse(domain).domainWithoutSuffix;
const sharedLabels = new Set([...SHARED_SITES].map(domainLabel));

export function employerDomain(raw: unknown) {
  try {
    const s = text(raw);
    const url = new URL(/^https?:\/\//i.test(s) ? s : "https://" + s);
    if (url.username || url.password) return null;
    const host = parse(url.hostname, { allowPrivateDomains: true });
    if (host.isPrivate || !host.domain || sharedLabels.has(host.domainWithoutSuffix)) return null;
    return host.isIcann && !FREE_EMAIL_DOMAINS.has(host.domain) ? host.domain : null;
  } catch { return null; }
}

/** The address of a website that is a company's own: a path or a subdomain can belong to another company. */
export function sourceDomain(raw: unknown) {
  const address = text(raw).toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
  const domain = employerDomain(address);
  return domain && (address === domain || address === "www." + domain) ? domain : null;
}

const endings = /(?:^|[^\p{L}\p{N}]+)(?:incorporated|limited|inc|llc|ltd|corp|gmbh|corporation|company|co|group|holdings|plc|ag|sa|sas|srl|bv|nv|ab|oy|as|pty|kk|spa|llp|sarl|sl|kg)$/u;
function companyKey(s: string) {
  let key = s.normalize("NFKD").toLowerCase().replace(/[.\/\p{M}]/gu, "").replace(/[^\p{L}\p{N}]+$/u, "");
  while (endings.test(key)) key = key.replace(endings, "");
  return key.replace(/[^\p{L}\p{N}]/gu, "");
}

const cut = (p: EmploymentPage) => p.total !== p.leads.length || p.leads.length > ROW_LIMIT;

function sameName(row: Record<string, unknown>, fullName: string) {
  const name = (s: string) => s.normalize().toLowerCase().trim().replace(/\s+/g, " ");
  return name(text(row.firstname) + " " + text(row.lastname)) === name(fullName);
}

export function needsPast(target: { profile: string; fullName: string }, current: EmploymentPage) {
  const profile = personProfile(target.profile);
  return !!profile && !cut(current) && current.leads.every(r => !sameName(r, target.fullName) && personProfile(r.profileUrl) !== profile);
}

/**
 * Whether a page searched for several people at once says this one is still there. Nothing on it tells whose name or
 * company brought a row in, so the row must have all that this person's own search asks for: name, company website, profile.
 */
export function listedTogether(target: Parameters<typeof readEmployment>[0], page: EmploymentPage) {
  const profile = personProfile(target.profile);
  return readEmployment(target, page).kind === "listed" && page.leads.some(r => personProfile(r.profileUrl) === profile && sameName(r, target.fullName));
}

export function readEmployment(
  target: { profile: string; domain: string; company: string; fullName: string; at: number }, current: EmploymentPage, past?: EmploymentPage,
): EmploymentResult {
  const unclear = { kind: "unclear" } as const;
  const profile = personProfile(target.profile), domain = employerDomain(target.domain);
  if (!profile || !domain || cut(current)) return unclear;
  const matches = (p: EmploymentPage) => p.leads.filter(r => personProfile(r.profileUrl) === profile);
  const here = matches(current);
  if (here.length) return here.length === 1 && sourceDomain(here[0].lastCompanyWebsite) === domain ? { kind: "listed" } : unclear;
  if (!past || cut(past) || !needsPast(target, current)) return unclear;
  const there = matches(past);
  if (there.length !== 1) return unclear;
  const row = there[0], next = sourceDomain(row.lastCompanyWebsite), company = text(row.lastCompanyName);
  if (!sameName(row, target.fullName)) return unclear;
  const month = text(row.lastJobStartDate);
  if (!next || domainLabel(next) === domainLabel(domain) || !companyKey(company) || !companyKey(target.company) || companyKey(company) === companyKey(target.company) ||
      !/^(0[1-9]|1[0-2])-(19|20)\d{2}$/.test(month)) return unclear;
  if (Date.UTC(Number(month.slice(3)), Number(month.slice(0, 2)) - 1) > target.at) return unclear;
  return { kind: "moved", domain: next, company, month, title: text(row.lastJobTitle) || null };
}
