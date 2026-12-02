import { v } from "convex/values";

const verdict = v.union(v.literal("confirmed"), v.literal("likely"), v.literal("none"), v.literal("unknown"));
const signal = v.object({
  vendor: v.union(v.literal("salesforce"), v.literal("hubspot")),
  kind: v.union(
    v.literal("salesforce_my_domain"), v.literal("salesforce_spf"), v.literal("salesforce_dkim"), v.literal("pardot_spf"),
    v.literal("marketing_cloud_spf"), v.literal("hubspot_spf"), v.literal("hubspot_dkim"), v.literal("hubspot_site_cname"),
  ),
  source: v.string(),
  quote: v.string(),
  orgId: v.optional(v.string()),
  ssoToOwnDomain: v.optional(v.boolean()),
});

/** A stored engine/src/systemsProbe.ts result for one domain, plus when it was read. */
export const companySystemsFields = {
  domain: v.string(),
  probedAt: v.number(),
  salesforce: v.object({ verdict, orgId: v.optional(v.string()), signals: v.array(signal) }),
  hubspot: v.object({ verdict, portalId: v.optional(v.string()), signals: v.array(signal) }),
  errors: v.array(v.string()),
};

/** A clean read is kept 30 days; one with failed lookups is retried after a day. */
export const SYSTEMS_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
export const SYSTEMS_RETRY_AFTER_ERROR = 24 * 60 * 60 * 1000;
/** Probes per workspace per day: each is about a dozen free DNS lookups and up to four portal requests. */
export const SYSTEMS_PROBES_PER_DAY = 500;

export function systemsStale(row: { probedAt: number; errors: string[] } | null, now: number): boolean {
  if (!row) return true;
  return now - row.probedAt > (row.errors.length ? SYSTEMS_RETRY_AFTER_ERROR : SYSTEMS_MAX_AGE);
}
