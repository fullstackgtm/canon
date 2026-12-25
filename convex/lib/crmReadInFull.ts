import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";

/**
 * Whether a sync has read every record of this CRM since it was connected. One that ended "partial" has: it read them
 * all and says which few it left out or could not link. Only a CRM fills a workspace: any other connection has no such wait.
 */
export async function crmReadInFull(db: DatabaseReader, connection: Doc<"integrations">): Promise<boolean> {
  const { orgId, provider } = connection;
  if (provider !== "hubspot" && provider !== "salesforce") return true;
  if (connection.syncCursors?.fullSyncAt !== undefined) return true;
  const ended = await Promise.all((["success", "partial"] as const).map((status) =>
    db.query("integrationSyncRuns").withIndex("by_orgId_provider_status_startedAt", (q) =>
      q.eq("orgId", orgId).eq("provider", provider).eq("status", status).gte("startedAt", connection.connectedAt ?? 0)).first()));
  return ended.some((run) => run !== null);
}
