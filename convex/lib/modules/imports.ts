import { ConvexError } from "convex/values";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import type { ModuleManifest } from "../../../modules/kernel/manifest.ts";
import type { ModuleScope } from "./scope.ts";

export { importSetKey } from "./importKeys.ts";
import { eventDefinitionsImport } from "../agents/importDefinitions";

/**
 * A doc an import writes. `held`: it copies a doc of the same workspace that already held its company and person refs,
 * so they pass as an update's held refs do (scope.ts checkData), with no action in front to admit them again.
 */
export type ImportDoc = { collection: string; key: string; parentKey?: string; createdAt?: number; held?: true; data: Record<string, unknown> };
type ImportIdentity = {
  module: string;
  label: string;
};
export type ModuleImport = ImportIdentity & ({
  adopt(ctx: MutationCtx, orgId: Id<"organizations">, cursor: string | null): Promise<{ cursor: string | null; error?: string }>;
} | {
  batch(ctx: QueryCtx, orgId: Id<"organizations">, cursor: string | null, scope: Pick<ModuleScope, "view" | "manifest">): Promise<{ docs: ImportDoc[]; cursor: string | null }>;
});

import { audiencesImport, AUDIENCES_IMPORT } from "./audienceImport.ts";

import { reportsImport } from "./reportsImport.ts";
import { campaignsImport, CAMPAIGNS_IMPORT } from "./campaignsImport.ts";

export const MODULE_IMPORTS: Record<string, ModuleImport> = {
  [AUDIENCES_IMPORT]: audiencesImport,
  "reports.legacy": reportsImport,
  "agents.eventDefinitions": eventDefinitionsImport,
  [CAMPAIGNS_IMPORT]: campaignsImport,
};

export function importsOf(m: ModuleManifest): Array<{ name: string; label: string }> {
  return (m.imports ?? []).map((name) => {
    const entry = Object.hasOwn(MODULE_IMPORTS, name) ? MODULE_IMPORTS[name] : null;
    if (!entry || entry.module !== m.id) throw new ConvexError(`${m.id} cannot take the Canon import ${name}.`);
    return { name, label: entry.label };
  });
}
