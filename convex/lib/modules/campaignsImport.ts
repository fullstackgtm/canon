import type { ModuleImport } from "./imports.ts";
import { moduleDocsPage } from "./scope.ts";
import { ATTRIBUTION_MODULE, CAMPAIGNS_MODULE, attributionBatch } from "./campaignsImportBatch.ts";

export { CAMPAIGNS_IMPORT } from "./campaignsImportBatch.ts";

/** Campaigns' import of a workspace's Attribution docs (campaignsImportBatch.ts), read as Canon through scope.ts. */
export const campaignsImport: ModuleImport = {
  module: CAMPAIGNS_MODULE,
  label: "Your Attribution data: channels, rules, campaigns, members, spend and credit",
  batch: (ctx, orgId, cursor) => attributionBatch((collection, after, n) => moduleDocsPage(ctx, orgId, ATTRIBUTION_MODULE, collection, after, n), cursor),
};
