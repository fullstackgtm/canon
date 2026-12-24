/** Whether a workspace has the settings the rest of Canon reads, and what is left to set. */
import type { Doc } from "../_generated/dataModel";

export function organizationReadinessFromRow(org: Doc<"organizations">) {
  const configured = Boolean(org.name && org.fiscalYearStartMonth && org.defaultCurrency && org.timezone);
  return {
    noun: "organization",
    required: true,
    relevant: true,
    configured,
    lifecycle: configured ? "configured" : "needs_settings",
    signals: { hasName: Boolean(org.name), fiscalYearStartMonth: org.fiscalYearStartMonth, defaultCurrency: org.defaultCurrency, timezone: org.timezone, hierarchySource: org.hierarchySource ?? null },
    nextActions: configured ? ["connect integrations", "review users"] : ["set organization.settings", "set organization.hierarchy_source"],
  };
}

export function emptyOrganizationReadiness() {
  return {
    noun: "organization",
    required: true,
    relevant: false,
    configured: false,
    lifecycle: "not_found",
    signals: { hasName: false, fiscalYearStartMonth: null, defaultCurrency: null, timezone: null, hierarchySource: null },
    nextActions: ["Sign in to inspect organization readiness"],
  };
}
